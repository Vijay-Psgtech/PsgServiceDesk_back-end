const { randomUUID } = require("node:crypto");
const { getDb, getInstitutionTimeZone, nextId, runTransaction } = require("../db");
const { AppError, forbidden, notFound, badRequest } = require("../utils/errors");
const { createNotification } = require("./notification.service");
const { localDateKey } = require("../utils/time-zone");
const { priorityWeight } = require("../utils/priority-weight");
const attachmentStorage = require("./attachment-storage.service");
const env = require("../config/env");

const dateValue = (value) => (value ? new Date(value).toISOString() : null);
const resolutionDueAt = (createdAt, days) =>
  days ? new Date(new Date(createdAt).getTime() + days * 24 * 60 * 60 * 1000) : null;
const regexText = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const optionDefaults = {
  priorities: ["low", "medium", "high", "critical"],
  statuses: ["open", "in_progress", "waiting", "resolved", "closed"],
};

async function configuredOptions(db, kind, session) {
  if (kind === "statuses") return optionDefaults.statuses;
  const options = await db.collection("ticketOptions").findOne({ _id: kind }, { session });
  return options?.values ?? optionDefaults[kind];
}

function ticketSlaPolicy(priority, categoryId, serviceId) {
  return (
    env.ticketSlaPolicies[`${priority}:service:${serviceId}`] ??
    env.ticketSlaPolicies[`${priority}:category:${categoryId}`] ??
    env.ticketSlaPolicies[priority] ??
    {}
  );
}

async function assertAgentIsWorking(user, db, session) {
  if (user.role !== "agent") return;
  const now = new Date();
  const today = localDateKey(now, getInstitutionTimeZone());
  const leave = await db.collection("leaves").findOne(
    {
      agentId: user._id,
      status: { $in: ["scheduled", "active", "ending"] },
      $or: [
        { startAt: { $lte: now }, endAt: { $gt: now } },
        { startAt: { $exists: false }, startDate: { $lte: today }, endDate: { $gte: today } },
      ],
    },
    { session },
  );
  if (leave) throw forbidden("You cannot change ticket assignments or create linked work while your leave is active");
}

function allowedStatusTransitions(status, role) {
  if (status === "open") return ["in_progress", "waiting"];
  if (status === "in_progress") return ["waiting", "resolved"];
  if (status === "waiting") return ["in_progress", "resolved"];
  if (status === "resolved") {
    return role === "admin" || role === "agent" ? ["closed"] : [];
  }
  if (status === "closed") return role === "admin" ? ["open"] : [];
  return ["in_progress", "waiting"];
}

async function withDepartmentAssignmentLock(departmentId, operation) {
  const collection = getDb().collection("assignmentLocks");
  const lockId = `department:${departmentId}`;
  const owner = randomUUID();
  const deadline = Date.now() + 10_000;
  let acquired = false;

  while (!acquired && Date.now() < deadline) {
    try {
      const lock = await collection.findOneAndUpdate(
        {
          _id: lockId,
          $or: [{ expiresAt: { $lte: new Date() } }, { expiresAt: { $exists: false } }],
        },
        { $set: { owner, expiresAt: new Date(Date.now() + 120_000) } },
        { upsert: true, returnDocument: "after" },
      );
      acquired = lock?.owner === owner;
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    if (!acquired) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  if (!acquired) {
    throw new AppError(503, "Ticket assignment is busy. Please retry shortly.", "ASSIGNMENT_BUSY");
  }

  try {
    return await operation();
  } finally {
    await collection.deleteOne({ _id: lockId, owner });
  }
}

function mapTicket(ticket) {
  return {
    id: ticket._id,
    code: ticket.code,
    category: ticket.categoryName,
    categoryId: ticket.categoryId,
    service: ticket.serviceName,
    serviceId: ticket.serviceId,
    department: ticket.departmentName,
    departmentId: ticket.departmentId,
    asset: ticket.asset,
    description: ticket.description ?? null,
    priority: ticket.priority,
    expectedClosingDays:
      ticket.expectedClosingDays ??
      (ticket.resolutionTargetSeconds
        ? Math.round((ticket.resolutionTargetSeconds / (24 * 60 * 60)) * 100) / 100
        : null),
    resolutionDueAt: dateValue(
      ticket.resolutionDueAt ?? resolutionDueAt(ticket.createdAt, ticket.expectedClosingDays),
    ),
    resolutionBreachedAt: dateValue(ticket.resolutionBreachedAt),
    responseDueAt: dateValue(ticket.responseDueAt),
    responseMetAt: dateValue(ticket.responseMetAt),
    responseBreachedAt: dateValue(ticket.responseBreachedAt),
    responseAtRiskAt: dateValue(ticket.responseAtRiskAt),
    resolutionAtRiskAt: dateValue(ticket.resolutionAtRiskAt),
    waitingOn: ticket.waitingOn ?? null,
    location: {
      block: ticket.block ?? null,
      floor: ticket.floor ?? null,
      room: ticket.room ?? null,
    },
    status: ticket.status,
    createdBy: ticket.createdBy,
    assignedTo: ticket.assignedTo ?? null,
    resolverOnLeave: ticket.resolverOnLeave ?? null,
    parentTicket: ticket.parentTicket ?? null,
    createdAt: dateValue(ticket.createdAt),
    updatedAt: dateValue(ticket.updatedAt),
    resolvedAt: dateValue(ticket.resolvedAt),
    resolutionConfirmedAt: dateValue(ticket.resolutionConfirmedAt),
  };
}

function canView(user, ticket) {
  if (user.role === "admin") return true;
  if (
    ticket.createdById === user._id ||
    ticket.assignedToId === user._id ||
    ticket.participantIds?.includes(user._id)
  )
    return true;
  return user.role === "agent" && user.departmentId === ticket.departmentId;
}

function scopeFilter(user, scope, includeParticipants = true) {
  if (scope === "assigned") {
    return includeParticipants
      ? {
          $or: [{ assignedToId: user._id }, { participantIds: user._id }],
        }
      : { assignedToId: user._id };
  }
  if (scope === "all" && user.role === "admin") return {};
  if (scope === "department" && user.role === "agent" && user.departmentId) {
    return {
      $or: [{ departmentId: user.departmentId }, { participantIds: user._id }],
    };
  }
  return includeParticipants
    ? { $or: [{ createdById: user._id }, { participantIds: user._id }] }
    : { createdById: user._id };
}

function addSearch(filter, search, fields, includeTicketId = false) {
  if (!search) return;
  const expression = new RegExp(regexText(search), "i");
  const searchFields = fields.map((field) => ({ [field]: expression }));
  if (includeTicketId && /^\d+$/.test(search)) {
    searchFields.push({ _id: Number(search) });
  }
  const searchConditions = { $or: searchFields };
  if (filter.$or) {
    filter.$and = [...(filter.$and ?? []), { $or: filter.$or }, searchConditions];
    delete filter.$or;
  } else {
    filter.$or = searchConditions.$or;
  }
}

async function list(user, query) {
  const db = getDb();
  const baseFilter = scopeFilter(user, query.scope);
  if (query.linkedOnly) baseFilter.parentTicket = { $exists: true };
  if (query.department) baseFilter.departmentId = query.department;
  if (query.priority) baseFilter.priority = query.priority;
  addSearch(
    baseFilter,
    query.search,
    [
      "code",
      "asset",
      "description",
      "serviceName",
      "categoryName",
      "departmentName",
      "block",
      "floor",
      "room",
    ],
    true,
  );

  const groupedCounts = await db
    .collection("tickets")
    .aggregate([{ $match: baseFilter }, { $group: { _id: "$status", count: { $sum: 1 } } }])
    .toArray();
  const counts = Object.fromEntries(groupedCounts.map(({ _id, count }) => [_id, count]));

  let rowsFilter = baseFilter;
  if (query.status) {
    rowsFilter = { ...baseFilter, status: query.status };
  } else if (query.statusGroup === "resolved") {
    rowsFilter = { ...baseFilter, status: "resolved" };
  } else if (query.statusGroup === "open") {
    rowsFilter = {
      ...baseFilter,
      status: { $nin: ["resolved", "closed"] },
    };
  }
  const [total, rows] = await Promise.all([
    db.collection("tickets").countDocuments(rowsFilter),
    db
      .collection("tickets")
      .find(rowsFilter)
      .sort(query.sort === "updated" ? { updatedAt: -1, _id: -1 } : { createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
  ]);

  return {
    data: rows.map(mapTicket),
    total,
    page: query.page,
    limit: query.limit,
    counts,
  };
}

async function getById(user, id) {
  const db = getDb();
  const ticket = await db.collection("tickets").findOne({ _id: id });
  if (!ticket) throw notFound("Ticket not found");
  if (!canView(user, ticket)) throw forbidden();

  const [comments, activities, links] = await Promise.all([
    db.collection("comments").find({ ticketId: id }).sort({ createdAt: 1, _id: 1 }).toArray(),
    db.collection("activities").find({ ticketId: id }).sort({ createdAt: 1, _id: 1 }).toArray(),
    db
      .collection("ticketLinks")
      .find({ $or: [{ sourceTicketId: id }, { linkedTicketId: id }] })
      .sort({ createdAt: 1, _id: 1 })
      .toArray(),
  ]);
  const relatedTicketIds = [
    ...new Set(
      links.map((link) => (link.sourceTicketId === id ? link.linkedTicketId : link.sourceTicketId)),
    ),
  ];
  const relatedTickets = relatedTicketIds.length
    ? await db
        .collection("tickets")
        .find(
          { _id: { $in: relatedTicketIds } },
          {
            projection: {
              _id: 1,
              code: 1,
              departmentName: 1,
              status: 1,
              parentTicket: 1,
            },
          },
        )
        .toArray()
    : [];
  const relatedById = new Map(relatedTickets.map((item) => [item._id, item]));

  return {
    ...mapTicket(ticket),
    requesterCanReopen:
      user.role === "user" &&
      ticket.createdById === user._id &&
      ticket.status === "resolved" &&
      Date.now() <=
        new Date(ticket.resolvedAt ?? ticket.updatedAt ?? 0).getTime() +
          env.REQUESTER_REOPEN_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    linkedTickets: links.map((link) => {
      const relatedId = link.sourceTicketId === id ? link.linkedTicketId : link.sourceTicketId;
      const related = relatedById.get(relatedId);
      return {
        id: relatedId,
        code: related?.code ?? link.linkedTicketCode,
        department:
          related?.departmentName ??
          (link.sourceTicketId === id ? link.targetDepartmentName : link.sourceDepartmentName),
        status: related?.status ?? "unknown",
        note: link.note,
        createdAt: dateValue(link.createdAt),
        createdBy: link.createdBy,
      };
    }),
    attachments: (ticket.attachments ?? []).map((attachment) => ({
      id: attachment._id,
      name: attachment.original ?? attachment.filename ?? "Attachment",
      mimetype: attachment.mimetype,
      url: `/tickets/${id}/attachments/${attachment._id}`,
    })),
    comments: comments.map((comment) => ({
      id: comment._id,
      body: comment.body,
      createdAt: dateValue(comment.createdAt),
      author: comment.author,
    })),
    timeline: activities.map((activity) => ({
      id: activity._id,
      action: activity.action,
      detail: activity.detail ?? null,
      createdAt: dateValue(activity.createdAt),
      actor: activity.actor,
    })),
  };
}

async function log(ticket, user, action, detail = null, session) {
  const actor = { name: user.name, empId: user.empId };
  await getDb()
    .collection("activities")
    .insertOne(
      {
        _id: await nextId("activities", session),
        ticketId: ticket._id,
        ticketCode: ticket.code,
        ticketStatus: ticket.status,
        createdById: ticket.createdById,
        assignedToId: ticket.assignedToId,
        departmentId: ticket.departmentId,
        participantIds: [...new Set([...(ticket.participantIds ?? []), user._id])],
        userId: user._id,
        actor,
        action,
        detail,
        createdAt: new Date(),
      },
      { session },
    );
}

async function notifyAssignment(userId, ticket, session) {
  return notifyUser(
    userId,
    ticket,
    "Ticket assigned to you",
    `${ticket.code} — ${ticket.asset}`,
    session,
  );
}

async function notifyUser(userId, ticket, title, body, session) {
  await createNotification(
    {
      _id: await nextId("notifications", session),
      userId,
      ticketId: ticket._id,
      ticketCode: ticket.code,
      title,
      body,
      createdAt: new Date(),
      readAt: null,
    },
    session,
  );
}

async function notifyLinkedStakeholders(user, ticket, detail, session) {
  if (!ticket.parentTicket) return;
  const [source, admins] = await Promise.all([
    getDb().collection("tickets").findOne({ _id: ticket.parentTicket.id }, { session }),
    getDb().collection("users").find({ role: "admin" }, { session }).toArray(),
  ]);
  const recipients = new Set(
    [source?.createdById, source?.assignedToId, ...admins.map((admin) => admin._id)].filter(
      (userId) => userId !== undefined && userId !== null && userId !== user._id,
    ),
  );
  for (const recipientId of recipients) {
    await notifyUser(
      recipientId,
      ticket,
      "Linked ticket updated",
      `${ticket.code}: ${detail}`,
      session,
    );
  }
}

async function pickAssignee(departmentId, session) {
  const db = getDb();
  const now = new Date();
  const today = localDateKey(now, getInstitutionTimeZone());
  const leaves = await db
    .collection("leaves")
    .find(
      {
        status: { $in: ["scheduled", "active", "ending"] },
        $or: [
          { startAt: { $lte: now }, endAt: { $gt: now } },
          {
            startAt: { $exists: false },
            startDate: { $lte: today },
            endDate: { $gte: today },
          },
        ],
      },
      { session },
    )
    .toArray();
  const unavailableIds = new Set(leaves.map((leave) => leave.agentId));
  const agents = await db
    .collection("users")
    .find({ role: "agent", departmentId }, { session })
    .sort({ _id: 1 })
    .toArray();
  const availableAgents = agents.filter((agent) => !unavailableIds.has(agent._id));
  if (!availableAgents.length) return null;

  const load = await db
    .collection("tickets")
    .aggregate(
      [
        {
          $match: {
            assignedToId: { $in: availableAgents.map((agent) => agent._id) },
            status: { $nin: ["resolved", "closed"] },
          },
        },
        {
          $group: {
            _id: {
              assignedToId: "$assignedToId",
              priority: "$priority",
            },
            count: { $sum: 1 },
          },
        },
      ],
      { session },
    )
    .toArray();
  const workload = new Map();
  for (const item of load) {
    const current = workload.get(item._id.assignedToId) ?? {
      points: 0,
      tickets: 0,
    };
    current.points += priorityWeight(item._id.priority) * item.count;
    current.tickets += item.count;
    workload.set(item._id.assignedToId, current);
  }
  availableAgents.sort(
    (left, right) =>
      (workload.get(left._id)?.points ?? 0) - (workload.get(right._id)?.points ?? 0) ||
      (workload.get(left._id)?.tickets ?? 0) - (workload.get(right._id)?.tickets ?? 0) ||
      left._id - right._id,
  );
  return availableAgents[0];
}

async function create(user, input, files, institutionId) {
  const uploadedKeys = [];
  const attachments = [];
  try {
    for (const file of files || []) {
      if (!institutionId) throw badRequest("Institution context is required for attachments");
      const attachmentId = await nextId("attachments");
      const storageKey = attachmentStorage.createKey(institutionId, attachmentId);
      await attachmentStorage.putFile({
        institutionId,
        key: storageKey,
        path: file.path,
        size: file.size,
        mimetype: file.mimetype,
      });
      uploadedKeys.push(storageKey);
      attachments.push({
        _id: attachmentId,
        original: file.originalname,
        mimetype: file.mimetype,
        storageKey,
      });
    }

    return await withDepartmentAssignmentLock(input.departmentId, () =>
      runTransaction(async (session, db) => {
        const priorities = await configuredOptions(db, "priorities", session);
        if (!priorities.includes(input.priority)) throw badRequest("priority: unknown priority");
        const service = await db
          .collection("services")
          .findOne({ _id: input.serviceId }, { session });
        const category = await db
          .collection("categories")
          .findOne({ _id: input.categoryId }, { session });
        const department = await db
          .collection("departments")
          .findOne({ _id: input.departmentId }, { session });
        if (!service) throw badRequest("serviceId: unknown service");
        if (service.categoryId !== input.categoryId) {
          throw badRequest("serviceId: service does not belong to this category");
        }
        if (service.departmentId !== input.departmentId) {
          throw badRequest("departmentId: service does not belong to this department");
        }
        if (!category) throw badRequest("categoryId: unknown category");
        if (!department) throw badRequest("departmentId: unknown department");

        let parentTicket = null;
        let parentTicketSource = null;
        if (input.parentTicketId !== undefined) {
          if (user.role !== "user") {
            throw forbidden("Only requesters can create a requester follow-up ticket");
          }
          const source = await db.collection("tickets").findOne(
            { _id: input.parentTicketId, createdById: user._id },
            { session },
          );
          if (!source) throw notFound("Original ticket not found");
          parentTicket = { id: source._id, code: source.code };
          parentTicketSource = source;
        }

        const id = await nextId("tickets", session);
        const createdAt = new Date();
        const slaPolicy = ticketSlaPolicy(input.priority, category._id, service._id);
        const policyResolutionDueAt = slaPolicy.resolutionTargetHours
          ? new Date(createdAt.getTime() + slaPolicy.resolutionTargetHours * 60 * 60 * 1000)
          : null;
        const responseDueAt = slaPolicy.responseTargetHours
          ? new Date(createdAt.getTime() + slaPolicy.responseTargetHours * 60 * 60 * 1000)
          : null;
        const assignee = await pickAssignee(input.departmentId, session);

        const ticket = {
          _id: id,
          code: `TKT-${createdAt.getFullYear()}-${String(id).padStart(4, "0")}`,
          categoryId: input.categoryId,
          categoryName: category.name,
          serviceId: service._id,
          serviceName: service.name,
          departmentId: department._id,
          departmentName: department.name,
          asset: input.asset,
          description: input.description || null,
          priority: input.priority,
          expectedClosingDays: input.expectedClosingDays ?? null,
          resolutionDueAt:
            policyResolutionDueAt ?? resolutionDueAt(createdAt, input.expectedClosingDays),
          resolutionTargetSeconds: slaPolicy.resolutionTargetHours
            ? slaPolicy.resolutionTargetHours * 3600
            : input.expectedClosingDays
              ? input.expectedClosingDays * 24 * 3600
              : null,
          resolutionBreachedAt: null,
          responseDueAt,
          responseTargetSeconds: slaPolicy.responseTargetHours
            ? slaPolicy.responseTargetHours * 3600
            : null,
          responseMetAt: null,
          responseBreachedAt: null,
          responseAtRiskAt: null,
          resolutionAtRiskAt: null,
          block: input.block || null,
          floor: input.floor || null,
          room: input.room || null,
          status: "open",
          parentTicket,
          createdById: user._id,
          createdBy: { id: user._id, name: user.name, empId: user.empId },
          assignedToId: assignee?._id ?? null,
          assignedTo: assignee
            ? { id: assignee._id, name: assignee.name, empId: assignee.empId }
            : null,
          createdAt,
          updatedAt: createdAt,
          resolvedAt: null,
          attachments,
        };

        await db.collection("tickets").insertOne(ticket, { session });
        if (parentTicket) {
          await db.collection("ticketLinks").insertOne(
            {
              _id: await nextId("ticketLinks", session),
              sourceTicketId: parentTicket.id,
              sourceTicketCode: parentTicket.code,
              linkedTicketId: ticket._id,
              linkedTicketCode: ticket.code,
              sourceDepartmentId: parentTicketSource.departmentId,
              sourceDepartmentName: parentTicketSource.departmentName,
              targetDepartmentId: ticket.departmentId,
              targetDepartmentName: ticket.departmentName,
              createdBy: { id: user._id, name: user.name, empId: user.empId },
              note: "Requester follow-up created after the reopen window.",
              createdAt,
            },
            { session },
          );
          await notifyLinkedStakeholders(user, ticket, "a requester follow-up ticket was created", session);
        }
        await log(ticket, user, "created", `Ticket ${ticket.code} raised`, session);
        if (assignee) {
          await log(
            ticket,
            user,
            "assigned",
            "Auto-assigned using priority-weighted active workload",
            session,
          );
          await notifyAssignment(assignee._id, ticket, session);
        } else {
          const admins = await db
            .collection("users")
            .find({ role: "admin" }, { session })
            .toArray();
          for (const admin of admins) {
            await notifyUser(
              admin._id,
              ticket,
              "Ticket needs assignment",
              `${ticket.code} has no eligible agent and remains in the unassigned queue.`,
              session,
            );
          }
        }
        return ticket._id;
      }),
    );
  } catch (error) {
    const cleanupResults = await Promise.allSettled(
      uploadedKeys.map((key) => attachmentStorage.deleteFile(institutionId, key)),
    );
    for (const result of cleanupResults) {
      if (result.status === "rejected") {
        console.error("Could not remove an orphaned attachment object:", result.reason);
      }
    }
    throw error;
  }
}

async function updateStatus(user, id, status, requestedWaitingOn = "internal") {
  await runTransaction(async (session, db) => {
    const statuses = await configuredOptions(db, "statuses", session);
    if (!statuses.includes(status)) throw badRequest("status: unknown status");
    const ticket = await db.collection("tickets").findOne({ _id: id }, { session });
    if (!ticket) throw notFound("Ticket not found");
    const requesterOwnsResolvedTicket =
      user.role === "user" &&
      ticket.createdById === user._id &&
      ticket.status === "resolved" &&
      status === "open";
    const reopenAnchor = ticket.resolvedAt ?? ticket.updatedAt;
    const reopenDeadline = reopenAnchor
      ? new Date(reopenAnchor).getTime() + env.REQUESTER_REOPEN_WINDOW_DAYS * 24 * 60 * 60 * 1000
      : 0;
    const requesterReopen = requesterOwnsResolvedTicket && Date.now() <= reopenDeadline;
    if (requesterOwnsResolvedTicket && !requesterReopen) {
      throw badRequest(
        `The requester reopen window has expired after ${env.REQUESTER_REOPEN_WINDOW_DAYS} days. Create a new ticket for further work.`,
      );
    }
    if (
      !requesterReopen &&
      !(user.role === "admin" || (user.role === "agent" && ticket.assignedToId === user._id))
    ) {
      throw forbidden(
        "Only the assigned agent or an admin can change the status; requesters may reopen their resolved tickets",
      );
    }
    const waitingOn = status === "waiting" ? requestedWaitingOn : null;
    const sameStatusWaitingChange =
      ticket.status === "waiting" && status === "waiting" && ticket.waitingOn !== waitingOn;
    if (ticket.status === status && !sameStatusWaitingChange) return;
    if (
      ticket.status !== status &&
      !requesterReopen &&
      !allowedStatusTransitions(ticket.status, user.role).includes(status)
    ) {
      throw badRequest(`Cannot change a ${ticket.status} ticket to ${status}`);
    }

    const now = new Date();
    const wasWaitingOnRequester = ticket.status === "waiting" && ticket.waitingOn === "requester";
    const willWaitOnRequester = status === "waiting" && waitingOn === "requester";
    let responseDueAt = ticket.responseDueAt ?? null;
    let resolutionDueAt = ticket.resolutionDueAt ?? null;
    let responseRemainingMs = ticket.responseRemainingMs;
    let resolutionRemainingMs = ticket.resolutionRemainingMs;
    let slaPausedAt = ticket.slaPausedAt ?? null;
    if (!wasWaitingOnRequester && willWaitOnRequester) {
      slaPausedAt = now;
      responseRemainingMs = !ticket.responseMetAt && responseDueAt
        ? Math.max(0, new Date(responseDueAt).getTime() - now.getTime())
        : null;
      resolutionRemainingMs = !["resolved", "closed"].includes(ticket.status) && resolutionDueAt
        ? Math.max(0, new Date(resolutionDueAt).getTime() - now.getTime())
        : null;
    } else if (wasWaitingOnRequester && !willWaitOnRequester) {
      if (responseRemainingMs !== null && responseRemainingMs !== undefined && !ticket.responseMetAt) {
        responseDueAt = new Date(now.getTime() + responseRemainingMs);
      }
      if (resolutionRemainingMs !== null && resolutionRemainingMs !== undefined && !["resolved", "closed"].includes(status)) {
        resolutionDueAt = new Date(now.getTime() + resolutionRemainingMs);
      }
      slaPausedAt = null;
      responseRemainingMs = null;
      resolutionRemainingMs = null;
    }
    const reopening = status === "open" && ["resolved", "closed"].includes(ticket.status);
    const updatedTicket = {
      ...ticket,
      status,
      updatedAt: now,
      resolvedAt:
        status === "resolved" ? now : status === "closed" ? (ticket.resolvedAt ?? null) : null,
      resolutionConfirmedAt: reopening ? null : (ticket.resolutionConfirmedAt ?? null),
    };
    await db.collection("tickets").updateOne(
      { _id: id },
      {
        $set: {
          status,
          updatedAt: now,
          resolvedAt: updatedTicket.resolvedAt,
          resolutionConfirmedAt: updatedTicket.resolutionConfirmedAt,
          waitingOn,
          responseDueAt,
          resolutionDueAt,
          slaPausedAt,
          responseRemainingMs,
          resolutionRemainingMs,
        },
      },
      { session },
    );
    await log(
      { ...updatedTicket, status },
      user,
      "status",
      `Status changed from ${ticket.status} to ${status}`,
      session,
    );
    if (requesterReopen && !ticket.parentTicket && ticket.assignedToId) {
      await notifyUser(
        ticket.assignedToId,
        { ...ticket, status },
        "Ticket reopened by requester",
        `${ticket.code} — ${ticket.asset}`,
        session,
      );
    }
    await notifyLinkedStakeholders(
      user,
      { ...ticket, status },
      `status changed to ${status}`,
      session,
    );
  });
}

async function confirmResolution(user, id) {
  await runTransaction(async (session, db) => {
    const ticket = await db.collection("tickets").findOne({ _id: id }, { session });
    if (!ticket) throw notFound("Ticket not found");
    if (user.role !== "user" || ticket.createdById !== user._id) {
      throw forbidden("Only the requester can confirm this ticket's resolution");
    }
    if (ticket.status !== "resolved") {
      throw badRequest("Only resolved tickets can be confirmed");
    }
    if (ticket.resolutionConfirmedAt) return;

    const confirmedAt = new Date();
    await db.collection("tickets").updateOne(
      { _id: id },
      {
        $set: {
          resolutionConfirmedAt: confirmedAt,
          updatedAt: confirmedAt,
        },
      },
      { session },
    );
    await log(
      { ...ticket, updatedAt: confirmedAt, resolutionConfirmedAt: confirmedAt },
      user,
      "resolution_confirmed",
      "Requester confirmed the resolution",
      session,
    );
    if (ticket.assignedToId) {
      await notifyUser(
        ticket.assignedToId,
        ticket,
        "Requester confirmed resolution",
        `${ticket.code} — ${ticket.asset}`,
        session,
      );
    }
  });
}

async function assign(user, id, assigneeId, note) {
  await runTransaction(async (session, db) => {
    await assertAgentIsWorking(user, db, session);
    const ticket = await db.collection("tickets").findOne({ _id: id }, { session });
    if (!ticket) throw notFound("Ticket not found");
    if (!(
      user.role === "admin" ||
      (user.role === "agent" && user.departmentId === ticket.departmentId)
    )) {
      throw forbidden("Only an admin or an agent in this department can assign the ticket");
    }
    const targetFilter = {
      _id: assigneeId,
      role: "agent",
      ...(user.role === "admin" ? {} : { departmentId: ticket.departmentId }),
    };
    const target = await db.collection("users").findOne(targetFilter, { session });
    if (!target)
      throw badRequest(
        user.role === "admin"
          ? "assigneeId: must be a valid agent"
          : "assigneeId: must be an agent in the ticket department",
      );
    const now = new Date();
    const today = localDateKey(now, getInstitutionTimeZone());
    const targetLeave = await db.collection("leaves").findOne(
      {
        agentId: assigneeId,
        status: { $in: ["scheduled", "active", "ending"] },
        $or: [
          { startAt: { $lte: now }, endAt: { $gt: now } },
          {
            startAt: { $exists: false },
            startDate: { $lte: today },
            endDate: { $gte: today },
          },
        ],
      },
      { session },
    );
    if (targetLeave) {
      throw badRequest("assigneeId: cannot assign a ticket to a resolver on leave");
    }
    if (ticket.assignedToId === assigneeId) return;
    const previousAssigneeId = ticket.assignedToId;
    const previousAssignee = ticket.assignedTo ?? null;
    if (previousAssigneeId && !note) {
      throw badRequest("note: add a note explaining why the ticket is being reassigned");
    }

    const updatedTicket = {
      ...ticket,
      assignedToId: assigneeId,
      assignedTo: { id: target._id, name: target.name, empId: target.empId },
      updatedAt: new Date(),
    };
    delete updatedTicket.leaveAssignment;
    delete updatedTicket.resolverOnLeave;
    await db.collection("tickets").updateOne(
      { _id: id },
      {
        $set: {
          assignedToId: assigneeId,
          assignedTo: updatedTicket.assignedTo,
          updatedAt: updatedTicket.updatedAt,
        },
        $unset: { leaveAssignment: "", resolverOnLeave: "" },
      },
      { session },
    );
    await log(
      updatedTicket,
      user,
      "assigned",
      previousAssignee
        ? `Reassigned from ${previousAssignee.name} to ${target.name}. Note: ${note}`
        : `Assigned to ${target.name}${note ? `. Note: ${note}` : ""}`,
      session,
    );
    await notifyAssignment(assigneeId, updatedTicket, session);
    if (previousAssigneeId) {
      await notifyUser(
        previousAssigneeId,
        updatedTicket,
        "Ticket reassigned",
        `${ticket.code} was reassigned to ${target.name}. Note: ${note}`,
        session,
      );
    }
    await notifyLinkedStakeholders(
      user,
      updatedTicket,
      previousAssignee
        ? `reassigned to ${target.name}. Note: ${note}`
        : `assigned to ${target.name}`,
      session,
    );
  });
}

async function createLinkedTicket(user, id, input) {
  await assertAgentIsWorking(user, getDb());
  return withDepartmentAssignmentLock(input.departmentId, () =>
    runTransaction(async (session, db) => {
      await assertAgentIsWorking(user, db, session);
      const source = await db.collection("tickets").findOne({ _id: id }, { session });
      if (!source) throw notFound("Ticket not found");
      if (!canView(user, source)) throw forbidden();
      if (user.role !== "admin" && user.role !== "agent") {
        throw forbidden("Only resolvers can create cross-department tickets");
      }
      if (user.role === "agent" && user.departmentId !== source.departmentId) {
        throw forbidden("Agents can create linked work only from tickets in their department");
      }
      if (input.departmentId === source.departmentId) {
        throw badRequest("departmentId: choose a different department");
      }

      const [service, category, department] = await Promise.all([
        db.collection("services").findOne({ _id: input.serviceId }, { session }),
        db.collection("categories").findOne({ _id: input.categoryId }, { session }),
        db.collection("departments").findOne({ _id: input.departmentId }, { session }),
      ]);
      if (!service) throw badRequest("serviceId: unknown service");
      if (!category) throw badRequest("categoryId: unknown category");
      if (!department) throw badRequest("departmentId: unknown department");
      if (service.categoryId !== input.categoryId) {
        throw badRequest("serviceId: service does not belong to this category");
      }
      if (service.departmentId !== input.departmentId) {
        throw badRequest("departmentId: service does not belong to this department");
      }

      const now = new Date();
      const ticketId = await nextId("tickets", session);
      const linkedPriority = input.priority ?? source.priority;
      const slaPolicy = ticketSlaPolicy(linkedPriority, category._id, service._id);
      const assignee = await pickAssignee(input.departmentId, session);
      const participantIds = [
        ...new Set(
          [source.createdById, source.assignedToId, user._id, assignee?._id].filter(
            (participantId) => participantId !== null && participantId !== undefined,
          ),
        ),
      ];
      const linkedTicket = {
        _id: ticketId,
        code: `TKT-${now.getFullYear()}-${String(ticketId).padStart(4, "0")}`,
        categoryId: category._id,
        categoryName: category.name,
        serviceId: service._id,
        serviceName: service.name,
        departmentId: department._id,
        departmentName: department.name,
        asset: input.asset,
        description: input.description || null,
        priority: input.priority ?? source.priority,
        expectedClosingDays: null,
        resolutionDueAt: slaPolicy.resolutionTargetHours
          ? new Date(now.getTime() + slaPolicy.resolutionTargetHours * 60 * 60 * 1000)
          : null,
        resolutionTargetSeconds: slaPolicy.resolutionTargetHours
          ? slaPolicy.resolutionTargetHours * 3600
          : null,
        resolutionBreachedAt: null,
        responseDueAt: slaPolicy.responseTargetHours
          ? new Date(now.getTime() + slaPolicy.responseTargetHours * 60 * 60 * 1000)
          : null,
        responseTargetSeconds: slaPolicy.responseTargetHours
          ? slaPolicy.responseTargetHours * 3600
          : null,
        responseMetAt: null,
        responseBreachedAt: null,
        responseAtRiskAt: null,
        resolutionAtRiskAt: null,
        block: source.block ?? null,
        floor: source.floor ?? null,
        room: source.room ?? null,
        status: "open",
        createdById: source.createdById,
        createdBy: source.createdBy,
        assignedToId: assignee?._id ?? null,
        assignedTo: assignee
          ? { id: assignee._id, name: assignee.name, empId: assignee.empId }
          : null,
        participantIds,
        parentTicket: { id: source._id, code: source.code },
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
        attachments: [],
      };
      await db.collection("tickets").insertOne(linkedTicket, { session });

      const link = {
        _id: await nextId("ticketLinks", session),
        sourceTicketId: source._id,
        sourceTicketCode: source.code,
        linkedTicketId: linkedTicket._id,
        linkedTicketCode: linkedTicket.code,
        sourceDepartmentId: source.departmentId,
        sourceDepartmentName: source.departmentName,
        targetDepartmentId: department._id,
        targetDepartmentName: department.name,
        createdBy: { id: user._id, name: user.name, empId: user.empId },
        note: input.note,
        createdAt: now,
      };
      await db.collection("ticketLinks").insertOne(link, { session });
      await db.collection("tickets").updateOne(
        { _id: source._id },
        {
          $set: { updatedAt: now },
          $addToSet: {
            participantIds: {
              $each: [user._id, ...(assignee ? [assignee._id] : [])],
            },
          },
        },
        { session },
      );
      await log(
        {
          ...source,
          updatedAt: now,
          participantIds: [
            ...new Set([
              ...(source.participantIds ?? []),
              user._id,
              ...(assignee ? [assignee._id] : []),
            ]),
          ],
        },
        user,
        "linked",
        `Linked ${linkedTicket.code} to ${department.name}. Note: ${input.note}`,
        session,
      );
      await log(
        linkedTicket,
        user,
        "created",
        `Created for ${department.name} from ${source.code}. Note: ${input.note}`,
        session,
      );
      if (assignee) {
        await log(
          linkedTicket,
          user,
          "assigned",
          "Auto-assigned using priority-weighted active workload",
          session,
        );
        await notifyUser(
          assignee._id,
          linkedTicket,
          "Cross-department ticket assigned",
          `${linkedTicket.code} was linked from ${source.code}: ${input.asset}`,
          session,
        );
      }

      const admins = await db.collection("users").find({ role: "admin" }, { session }).toArray();
      const notifiedUsers = new Set(
        [source.createdById, source.assignedToId, user._id].filter(
          (recipientId) =>
            recipientId !== null &&
            recipientId !== undefined &&
            recipientId !== user._id &&
            recipientId !== assignee?._id,
        ),
      );
      for (const admin of admins) {
        if (admin._id !== user._id && admin._id !== assignee?._id) {
          notifiedUsers.add(admin._id);
        }
      }
      for (const recipientId of notifiedUsers) {
        await notifyUser(
          recipientId,
          linkedTicket,
          "A cross-department ticket was linked",
          `${linkedTicket.code} was created for ${department.name} from ${source.code}`,
          session,
        );
      }
      return linkedTicket._id;
    }),
  );
}

async function listLinkedTickets(query = {}) {
  const db = getDb();
  const { page = 1, limit = 50 } = query;
  const collection = db.collection("ticketLinks");
  const [links, total] = await Promise.all([
    collection
      .find({})
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    collection.countDocuments({}),
  ]);
  const ticketIds = [
    ...new Set(links.flatMap((link) => [link.sourceTicketId, link.linkedTicketId])),
  ];
  const tickets = ticketIds.length
    ? await db
        .collection("tickets")
        .find(
          { _id: { $in: ticketIds } },
          { projection: { _id: 1, code: 1, status: 1, departmentName: 1 } },
        )
        .toArray()
    : [];
  const ticketsById = new Map(tickets.map((ticket) => [ticket._id, ticket]));
  return {
    links: links.map((link) => ({
      id: link._id,
      sourceTicketId: link.sourceTicketId,
      sourceTicketCode: link.sourceTicketCode,
      linkedTicketId: link.linkedTicketId,
      linkedTicketCode: link.linkedTicketCode,
      sourceDepartment:
        ticketsById.get(link.sourceTicketId)?.departmentName ?? link.sourceDepartmentName,
      targetDepartment:
        ticketsById.get(link.linkedTicketId)?.departmentName ?? link.targetDepartmentName,
      sourceStatus: ticketsById.get(link.sourceTicketId)?.status ?? "unknown",
      linkedStatus: ticketsById.get(link.linkedTicketId)?.status ?? "unknown",
      note: link.note,
      createdBy: link.createdBy,
      createdAt: dateValue(link.createdAt),
    })),
    total,
    page,
    limit,
  };
}

async function getAttachment(user, ticketId, attachmentId, institutionId) {
  const ticket = await getDb().collection("tickets").findOne({ _id: ticketId });
  if (!ticket) throw notFound("Ticket not found");
  if (!canView(user, ticket)) throw forbidden();
  const attachment = (ticket.attachments ?? []).find((item) => item._id === attachmentId);
  if (!attachment) throw notFound("Attachment not found");
  if (attachment.storageKey) {
    return {
      stream: await attachmentStorage.getFileStream(institutionId, attachment.storageKey),
      mimetype: attachment.mimetype,
    };
  }
  const file = await getDb().collection("attachmentFiles").findOne({ _id: attachmentId });
  if (!file) throw notFound("Attachment file not found");
  const data = Buffer.isBuffer(file.data)
    ? file.data
    : typeof file.data?.value === "function"
      ? Buffer.from(file.data.value())
      : Buffer.from(file.data);
  return { data, mimetype: file.mimetype };
}

async function addComment(user, id, body) {
  await runTransaction(async (session, db) => {
    const ticket = await db.collection("tickets").findOne({ _id: id }, { session });
    if (!ticket) throw notFound("Ticket not found");
    if (!canView(user, ticket)) throw forbidden();

    const createdAt = new Date();
    await db.collection("comments").insertOne(
      {
        _id: await nextId("comments", session),
        ticketId: id,
        userId: user._id,
        author: { name: user.name, empId: user.empId, role: user.role },
        body,
        createdAt,
      },
      { session },
    );
    const ticketUpdate = { updatedAt: createdAt };
    if (user.role === "agent" && !ticket.responseMetAt && ticket.responseDueAt) {
      ticketUpdate.responseMetAt = createdAt;
    }
    await db.collection("tickets").updateOne({ _id: id }, { $set: ticketUpdate }, { session });
    await log(
      { ...ticket, updatedAt: createdAt },
      user,
      "comment",
      body.length > 80 ? `${body.slice(0, 80)}…` : body,
      session,
    );
    await notifyLinkedStakeholders(user, ticket, "a new comment was added", session);
  });
}

async function listActivity(user, query) {
  const db = getDb();
  const activityFilter = scopeFilter(user, query.scope);
  if (query.date) {
    const start = new Date(`${query.date}T00:00:00.000Z`);
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 1);
    activityFilter.createdAt = { $gte: start, $lt: end };
  }
  if (query.search) {
    addSearch(activityFilter, query.search, ["ticketCode", "detail", "action"]);
  }
  const rows = await db
    .collection("activities")
    .find(activityFilter)
    .sort({ createdAt: -1, _id: -1 })
    .skip((query.page - 1) * query.limit)
    .limit(query.limit)
    .toArray();
  return rows.map((activity) => ({
    id: activity._id,
    action: activity.action,
    detail: activity.detail ?? null,
    createdAt: dateValue(activity.createdAt),
    ticketId: activity.ticketId,
    ticketCode: activity.ticketCode,
    ticketStatus: activity.ticketStatus,
    actor: activity.actor.name,
  }));
}

async function listNotifications(user, query = {}) {
  const { page = 1, limit = 50 } = query;
  const filter = { userId: user._id };
  const collection = getDb().collection("notifications");
  const [notifications, total, unreadCount] = await Promise.all([
    collection
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    collection.countDocuments(filter),
    collection.countDocuments({ userId: user._id, readAt: null }),
  ]);
  const result = notifications.map((item) => ({
    id: item._id,
    ticketId: item.ticketId ?? null,
    ticketCode: item.ticketCode ?? null,
    title: item.title,
    body: item.body,
    createdAt: dateValue(item.createdAt),
    readAt: dateValue(item.readAt),
  }));
  return {
    notifications: result,
    unreadCount,
    total,
    page,
    limit,
  };
}

async function processResolutionSla(now = new Date()) {
  const db = getDb();
  const resolutionPolicyPriorities = [...new Set(Object.keys(env.ticketSlaPolicies).map((key) => key.split(":")[0]))];
  const legacyTickets = await db
    .collection("tickets")
    .find({
      resolutionDueAt: { $exists: false },
      $or: [
        { expectedClosingDays: { $gt: 0 } },
        ...(resolutionPolicyPriorities.length ? [{ priority: { $in: resolutionPolicyPriorities } }] : []),
      ],
    })
    .sort({ createdAt: 1, _id: 1 })
    .limit(100)
    .toArray();

  for (const ticket of legacyTickets) {
    const policyHours = ticketSlaPolicy(ticket.priority, ticket.categoryId, ticket.serviceId).resolutionTargetHours;
    const targetSeconds = policyHours
      ? policyHours * 3600
      : ticket.expectedClosingDays
        ? ticket.expectedClosingDays * 24 * 3600
        : null;
    if (!targetSeconds) continue;
    await db.collection("tickets").updateOne(
      { _id: ticket._id, resolutionDueAt: { $exists: false } },
      {
        $set: {
          resolutionDueAt: policyHours
            ? new Date(new Date(ticket.createdAt).getTime() + policyHours * 60 * 60 * 1000)
            : resolutionDueAt(ticket.createdAt, ticket.expectedClosingDays),
          resolutionTargetSeconds: targetSeconds,
        },
      },
    );
  }
  const responsePolicyPriorities = [...new Set(Object.keys(env.ticketSlaPolicies).map((key) => key.split(":")[0]))];
  const legacyResponseTickets = responsePolicyPriorities.length
    ? await db.collection("tickets").find({
        responseDueAt: { $exists: false },
        priority: { $in: responsePolicyPriorities },
      }).sort({ createdAt: 1, _id: 1 }).limit(100).toArray()
    : [];
  for (const ticket of legacyResponseTickets) {
    const targetHours = ticketSlaPolicy(ticket.priority, ticket.categoryId, ticket.serviceId).responseTargetHours;
    if (!targetHours) continue;
    const dueAt = new Date(new Date(ticket.createdAt).getTime() + targetHours * 60 * 60 * 1000);
    const firstAgentReply = await db.collection("comments")
      .find({ ticketId: ticket._id, "author.role": "agent" })
      .sort({ createdAt: 1, _id: 1 })
      .limit(1)
      .toArray();
    await db.collection("tickets").updateOne(
      { _id: ticket._id, responseDueAt: { $exists: false } },
      { $set: { responseDueAt: dueAt, responseTargetSeconds: targetHours * 3600, responseMetAt: firstAgentReply[0]?.createdAt ?? null, responseBreachedAt: null, responseAtRiskAt: null } },
    );
  }
  const admins = await db.collection("users").find({ role: "admin" }).toArray();
  const targets = [
    {
      name: "response",
      dueField: "responseDueAt",
      metField: "responseMetAt",
      breachField: "responseBreachedAt",
      riskField: "responseAtRiskAt",
      targetField: "responseTargetSeconds",
      needsOpen: false,
    },
    {
      name: "resolution",
      dueField: "resolutionDueAt",
      metField: "resolvedAt",
      breachField: "resolutionBreachedAt",
      riskField: "resolutionAtRiskAt",
      targetField: "resolutionTargetSeconds",
      needsOpen: true,
    },
  ];
  const counts = { responseBreached: 0, resolutionBreached: 0, atRisk: 0 };
  for (const target of targets) {
    const targetFilter = {
      [target.dueField]: { $lte: now },
      [target.metField]: null,
      [target.breachField]: null,
      slaPausedAt: null,
      ...(target.needsOpen ? { status: { $nin: ["resolved", "closed"] } } : {}),
    };
    const dueTickets = await db.collection("tickets")
      .find(targetFilter)
      .sort({ [target.dueField]: 1, _id: 1 })
      .limit(100)
      .toArray();
    for (const ticket of dueTickets) {
      const claimed = await runTransaction(async (session, transactionDb) => {
        const update = await transactionDb.collection("tickets").updateOne(
          { _id: ticket._id, ...targetFilter },
          { $set: { [target.breachField]: now } },
          { session },
        );
        if (update.matchedCount === 0) return false;
        const recipients = new Set([ticket.assignedToId, ...admins.map((admin) => admin._id)]);
        for (const recipientId of recipients) {
          if (recipientId === undefined || recipientId === null) continue;
          await notifyUser(
            recipientId,
            ticket,
            `Ticket ${target.name} target breached`,
            `${ticket.code} has passed its ${target.name} response target.`,
            session,
          );
        }
        await transactionDb.collection("activities").insertOne({
          _id: await nextId("activities", session),
          ticketId: ticket._id,
          ticketCode: ticket.code,
          ticketStatus: ticket.status,
          createdById: ticket.createdById,
          assignedToId: ticket.assignedToId ?? null,
          departmentId: ticket.departmentId,
          participantIds: ticket.participantIds ?? [],
          userId: null,
          actor: { name: "Service Desk", empId: "SYSTEM" },
          action: `${target.name}_sla_breached`,
          detail: `The ticket ${target.name} target passed.`,
          createdAt: now,
        }, { session });
        return true;
      });
      if (claimed) counts[`${target.name}Breached`] += 1;
    }

    const riskCandidates = await db.collection("tickets").find({
      [target.dueField]: { $gt: now },
      [target.metField]: null,
      [target.breachField]: null,
      [target.riskField]: null,
      [target.targetField]: { $gt: 0 },
      slaPausedAt: null,
      ...(target.needsOpen ? { status: { $nin: ["resolved", "closed"] } } : {}),
    }).sort({ [target.dueField]: 1, _id: 1 }).limit(100).toArray();
    for (const ticket of riskCandidates) {
      const targetMs = ticket[target.targetField] * 1000;
      const riskAt = new Date(new Date(ticket[target.dueField]).getTime() - targetMs * (1 - env.SLA_AT_RISK_THRESHOLD_PERCENT / 100));
      if (now < riskAt) continue;
      const claimed = await runTransaction(async (session, transactionDb) => {
        const result = await transactionDb.collection("tickets").updateOne(
          {
            _id: ticket._id,
            [target.riskField]: null,
            [target.dueField]: { $gt: now },
            [target.metField]: null,
            slaPausedAt: null,
          },
          { $set: { [target.riskField]: now } },
          { session },
        );
        if (!result.matchedCount) return false;
        for (const recipientId of new Set([ticket.assignedToId, ...admins.map((admin) => admin._id)])) {
          if (recipientId == null) continue;
          await notifyUser(recipientId, ticket, `Ticket ${target.name} target at risk`, `${ticket.code} is nearing its ${target.name} target.`, session);
        }
        await transactionDb.collection("activities").insertOne({
          _id: await nextId("activities", session),
          ticketId: ticket._id,
          ticketCode: ticket.code,
          ticketStatus: ticket.status,
          createdById: ticket.createdById,
          assignedToId: ticket.assignedToId ?? null,
          departmentId: ticket.departmentId,
          participantIds: ticket.participantIds ?? [],
          userId: null,
          actor: { name: "Service Desk", empId: "SYSTEM" },
          action: `${target.name}_sla_at_risk`,
          detail: `The ticket is nearing its ${target.name} target.`,
          createdAt: now,
        }, { session });
        return true;
      });
      if (claimed) counts.atRisk += 1;
    }
  }
  return { backfilled: legacyTickets.length + legacyResponseTickets.length, breached: counts.responseBreached + counts.resolutionBreached, ...counts };
}

async function markNotificationRead(user, id) {
  const result = await getDb()
    .collection("notifications")
    .updateOne({ _id: id, userId: user._id, readAt: null }, { $set: { readAt: new Date() } });
  if (result.matchedCount === 0) {
    const notification = await getDb().collection("notifications").findOne({
      _id: id,
      userId: user._id,
    });
    if (!notification) throw notFound("Notification not found");
  }
}

module.exports = {
  list,
  getById,
  create,
  updateStatus,
  confirmResolution,
  assign,
  createLinkedTicket,
  listLinkedTickets,
  listNotifications,
  processResolutionSla,
  markNotificationRead,
  getAttachment,
  addComment,
  listActivity,
};
