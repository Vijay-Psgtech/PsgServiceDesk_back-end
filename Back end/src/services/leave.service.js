const { randomUUID } = require("node:crypto");
const { getDb, getInstitutionTimeZone, nextId, runTransaction } = require("../db");
const {
  addCalendarDays,
  localDateKey,
  localDateTimeToUtc,
  startOfLocalDate,
} = require("../utils/time-zone");
const { badRequest, conflict, forbidden, notFound } = require("../utils/errors");
const { createNotification } = require("./notification.service");
const { priorityWeight } = require("../utils/priority-weight");

const activeStatuses = ["scheduled", "active", "ending"];
const coverageBatchSize = 50;

function todayInInstitution(now = new Date()) {
  return localDateKey(now, getInstitutionTimeZone());
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function leaveStart(leave) {
  return leave.startAt
    ? new Date(leave.startAt)
    : startOfLocalDate(leave.startDate, getInstitutionTimeZone());
}

function leaveEnd(leave) {
  return leave.endAt
    ? new Date(leave.endAt)
    : startOfLocalDate(addCalendarDays(leave.endDate, 1), getInstitutionTimeZone());
}

function leaveRangeLabel(leave) {
  return leave.startTime && leave.endTime
    ? `${leave.startDate} ${leave.startTime} through ${leave.endDate} ${leave.endTime}`
    : `${leave.startDate} through ${leave.endDate}`;
}

function mapLeave(leave) {
  return {
    id: leave._id,
    agentId: leave.agentId,
    agent: leave.agent,
    departmentId: leave.departmentId,
    startDate: leave.startDate,
    endDate: leave.endDate,
    startTime: leave.startTime ?? null,
    endTime: leave.endTime ?? null,
    startAt: leave.startAt ? new Date(leave.startAt).toISOString() : null,
    endAt: leave.endAt ? new Date(leave.endAt).toISOString() : null,
    status: leave.status,
    rejectionReason: leave.rejectionReason ?? null,
    createdAt: leave.createdAt.toISOString(),
  };
}

async function listLeaves(user, query = {}) {
  const filter = user.role === "admin" ? {} : { agentId: user._id };
  const { page = 1, limit = 50 } = query;
  const collection = getDb().collection("leaves");
  const [leaves, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ startDate: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  return { leaves: leaves.map(mapLeave), total, page, limit };
}

async function notifyUser(userId, title, body, session) {
  await createNotification(
    {
      _id: await nextId("notifications", session),
      userId,
      ticketId: null,
      ticketCode: null,
      title,
      body,
      createdAt: new Date(),
      readAt: null,
    },
    session,
  );
}

async function notifyAdmins(title, body, session) {
  const admins = await getDb().collection("users").find({ role: "admin" }, { session }).toArray();
  for (const admin of admins) {
    await notifyUser(admin._id, title, body, session);
  }
}

async function notifyLeaveUser(leave, title, body, session) {
  const user = await getDb().collection("users").findOne({ _id: leave.agentId }, { session });
  if (user) await notifyUser(user._id, title, body, session);
}

async function writeAudit(actorUserId, actorName, action, leave, details, session) {
  await getDb()
    .collection("auditLogs")
    .insertOne(
      {
        _id: await nextId("auditLogs", session),
        actorUserId,
        actorName,
        action,
        entityType: "leave",
        entityId: leave._id,
        details: {
          agentId: leave.agentId,
          startDate: leave.startDate,
          endDate: leave.endDate,
          ...details,
        },
        createdAt: new Date(),
      },
      { session },
    );
}

async function acquireLeaveLock(agentId) {
  const locks = getDb().collection("leaveLocks");
  const now = new Date();
  const token = randomUUID();
  const existing = await locks.findOne({ _id: agentId });

  if (existing && existing.expiresAt > now) {
    throw conflict("Another leave update is in progress. Please try again.");
  }
  if (existing) {
    const result = await locks.updateOne(
      { _id: agentId, token: existing.token, expiresAt: existing.expiresAt },
      { $set: { token, expiresAt: new Date(now.getTime() + 5 * 60_000) } },
    );
    if (result.matchedCount === 0) {
      throw conflict("Another leave update is in progress. Please try again.");
    }
  } else {
    try {
      await locks.insertOne({
        _id: agentId,
        token,
        expiresAt: new Date(now.getTime() + 5 * 60_000),
      });
    } catch (error) {
      if (error.code === 11000) {
        throw conflict("Another leave update is in progress. Please try again.");
      }
      throw error;
    }
  }
  return token;
}

async function createLeave(user, input) {
  if (user.role !== "agent") throw forbidden("Only resolvers can add leave");
  if (!user.departmentId) {
    throw badRequest("Your resolver account must have a department before scheduling leave");
  }
  if (!validDate(input.startDate) || !validDate(input.endDate)) {
    throw badRequest("Leave dates must be valid calendar dates in YYYY-MM-DD format");
  }
  if (input.startDate > input.endDate) {
    throw badRequest("Leave end date must be on or after the start date");
  }
  const hasStartTime = input.startTime !== undefined;
  const hasEndTime = input.endTime !== undefined;
  if (hasStartTime !== hasEndTime) {
    throw badRequest("Provide both a leave start time and end time");
  }
  if ((hasStartTime && !validTime(input.startTime)) || (hasEndTime && !validTime(input.endTime))) {
    throw badRequest("Leave times must use 24-hour HH:mm format");
  }
  const timeZone = getInstitutionTimeZone();
  const startAt = hasStartTime
    ? localDateTimeToUtc(input.startDate, input.startTime, timeZone)
    : startOfLocalDate(input.startDate, timeZone);
  const endAt = hasEndTime
    ? localDateTimeToUtc(input.endDate, input.endTime, timeZone)
    : startOfLocalDate(addCalendarDays(input.endDate, 1), timeZone);
  const now = new Date();
  if (startAt < startOfLocalDate(todayInInstitution(now), timeZone)) {
    throw badRequest("Leave cannot start before today");
  }
  if (hasStartTime && startAt <= now) {
    throw badRequest("Leave must start in the future");
  }
  if (endAt <= startAt) {
    throw badRequest("Leave end time must be after its start time");
  }

  const lockToken = await acquireLeaveLock(user._id);
  try {
    return await runTransaction(async (session, db) => {
      const candidates = await db
        .collection("leaves")
        .find(
          {
            agentId: user._id,
            status: { $in: ["pending", ...activeStatuses] },
            startDate: { $lte: input.endDate },
            endDate: { $gte: input.startDate },
          },
          { session },
        )
        .toArray();
      const overlapping = candidates.some(
        (leave) => startAt < leaveEnd(leave) && endAt > leaveStart(leave),
      );
      if (overlapping) {
        throw badRequest("This leave overlaps another pending, scheduled, or active leave");
      }

      const leave = {
        _id: await nextId("leaves", session),
        agentId: user._id,
        agent: { id: user._id, name: user.name, empId: user.empId },
        departmentId: user.departmentId,
        startDate: input.startDate,
        endDate: input.endDate,
        ...(hasStartTime ? { startTime: input.startTime, endTime: input.endTime } : {}),
        startAt,
        endAt,
        status: "pending",
        createdAt: now,
      };
      await db.collection("leaves").insertOne(leave, { session });
      await writeAudit(user._id, user.name, "leave.requested", leave, {}, session);
      await notifyAdmins(
        "Leave request needs review",
        `${user.name} requested leave from ${leaveRangeLabel(leave)}.`,
        session,
      );
      await notifyUser(
        user._id,
        "Leave request submitted",
        `Your leave request from ${leaveRangeLabel(leave)} is waiting for administrator approval.`,
        session,
      );
      return mapLeave(leave);
    });
  } finally {
    await getDb().collection("leaveLocks").deleteOne({ _id: user._id, token: lockToken });
  }
}

async function approveLeave(user, id) {
  if (user.role !== "admin") throw forbidden();
  return runTransaction(async (session, db) => {
    const leave = await db.collection("leaves").findOne({ _id: id }, { session });
    if (!leave) throw notFound("Leave request not found");
    if (leave.status !== "pending") {
      throw badRequest("Only pending leave requests can be approved");
    }
    if (leaveEnd(leave) <= new Date()) {
      throw badRequest("Past leave dates cannot be approved");
    }
    const now = new Date();
    const result = await db.collection("leaves").updateOne(
      { _id: id, status: "pending" },
      {
        $set: {
          status: "scheduled",
          reviewedAt: now,
          reviewedById: user._id,
        },
      },
      { session },
    );
    if (result.matchedCount === 0) {
      throw badRequest("This leave request has already been reviewed");
    }
    await writeAudit(user._id, user.name, "leave.approved", leave, {}, session);
    await notifyUser(
      leave.agentId,
      "Leave request approved",
      `Your leave from ${leaveRangeLabel(leave)} was approved.`,
      session,
    );
    const approvedLeave = {
      ...leave,
      status: "scheduled",
      reviewedAt: now,
      reviewedById: user._id,
    };
    if (leaveStart(approvedLeave) <= now) {
      const activated = await startLeave(approvedLeave, now, { session, db });
      return mapLeave({
        ...approvedLeave,
        status: activated ? "active" : "scheduled",
      });
    }
    return mapLeave(approvedLeave);
  });
}

async function rejectLeave(user, id, reason) {
  if (user.role !== "admin") throw forbidden();
  return runTransaction(async (session, db) => {
    const leave = await db.collection("leaves").findOne({ _id: id }, { session });
    if (!leave) throw notFound("Leave request not found");
    if (leave.status !== "pending") {
      throw badRequest("Only pending leave requests can be rejected");
    }
    const now = new Date();
    const result = await db.collection("leaves").updateOne(
      { _id: id, status: "pending" },
      {
        $set: {
          status: "rejected",
          reviewedAt: now,
          reviewedById: user._id,
          rejectionReason: reason,
        },
      },
      { session },
    );
    if (result.matchedCount === 0) {
      throw badRequest("This leave request has already been reviewed");
    }
    await writeAudit(user._id, user.name, "leave.rejected", leave, { reason }, session);
    await notifyUser(
      leave.agentId,
      "Leave request declined",
      `Your leave request from ${leaveRangeLabel(leave)} was declined. Reason: ${reason}`,
      session,
    );
    return mapLeave({
      ...leave,
      status: "rejected",
      reviewedAt: now,
      reviewedById: user._id,
      rejectionReason: reason,
    });
  });
}

async function writeTicketActivity(ticket, action, detail, session) {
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
        participantIds: ticket.participantIds ?? [],
        leaveId: ticket.leaveAssignment?.leaveId ?? null,
        userId: null,
        actor: { name: "Service Desk", empId: "SYSTEM" },
        action,
        detail,
        createdAt: new Date(),
      },
      { session },
    );
}

async function pickAvailableResolver(departmentId, excludedIds, session) {
  const db = getDb();
  const now = new Date();
  const today = todayInInstitution();
  const leaves = await db
    .collection("leaves")
    .find(
      {
        status: { $in: activeStatuses },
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
  const unavailable = new Set([...excludedIds, ...leaves.map((leave) => leave.agentId)]);
  const agents = await db
    .collection("users")
    .find({ role: "agent", departmentId }, { session })
    .sort({ _id: 1 })
    .toArray();
  const available = agents.filter((agent) => !unavailable.has(agent._id));
  if (!available.length) return null;

  const loads = await db
    .collection("tickets")
    .aggregate(
      [
        {
          $match: {
            assignedToId: { $in: available.map((agent) => agent._id) },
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
  for (const item of loads) {
    const current = workload.get(item._id.assignedToId) ?? {
      points: 0,
      tickets: 0,
    };
    current.points += priorityWeight(item._id.priority) * item.count;
    current.tickets += item.count;
    workload.set(item._id.assignedToId, current);
  }
  available.sort(
    (left, right) =>
      (workload.get(left._id)?.points ?? 0) - (workload.get(right._id)?.points ?? 0) ||
      (workload.get(left._id)?.tickets ?? 0) - (workload.get(right._id)?.tickets ?? 0) ||
      left._id - right._id,
  );
  return available[0];
}

async function notifyTicketStakeholders(ticket, title, body, session) {
  const [admins, assignedAgent] = await Promise.all([
    getDb().collection("users").find({ role: "admin" }, { session }).toArray(),
    ticket.assignedToId
      ? getDb().collection("users").findOne({ _id: ticket.assignedToId }, { session })
      : null,
  ]);
  const recipientIds = new Set([
    ticket.createdById,
    ticket.leaveAssignment?.originalResolverId,
    ticket.leaveAssignment?.coverResolverId,
    assignedAgent?._id,
    ...admins.map((admin) => admin._id),
  ]);
  for (const recipientId of recipientIds) {
    if (recipientId !== undefined && recipientId !== null) {
      await createNotification(
        {
          _id: await nextId("notifications", session),
          userId: recipientId,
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
  }
}

async function startLeave(leave, now, transactionContext) {
  const activate = async (session, db) => {
    const currentLeave = await db
      .collection("leaves")
      .findOne({ _id: leave._id, status: "scheduled" }, { session });
    if (!currentLeave) return;
    const original = await db
      .collection("users")
      .findOne({ _id: currentLeave.agentId }, { session });
    if (!original) throw notFound("Resolver for scheduled leave no longer exists");
    const tickets = await db
      .collection("tickets")
      .find(
        {
          assignedToId: original._id,
          status: { $nin: ["resolved", "closed"] },
          leaveAssignment: { $exists: false },
        },
        { session },
      )
      .sort({ _id: 1 })
      .limit(coverageBatchSize)
      .toArray();

    for (const ticket of tickets) {
      const cover = await pickAvailableResolver(ticket.departmentId, [original._id], session);
      const resolverOnLeave = {
        id: original._id,
        name: original.name,
        empId: original.empId,
        endDate: currentLeave.endDate,
        endTime: currentLeave.endTime ?? null,
        endAt: leaveEnd(currentLeave).toISOString(),
      };
      const assignment = {
        leaveId: currentLeave._id,
        originalResolverId: original._id,
        originalResolver: resolverOnLeave,
        coverResolverId: cover?._id ?? null,
      };
      const updated = {
        ...ticket,
        ...(cover
          ? {
              assignedToId: cover._id,
              assignedTo: { id: cover._id, name: cover.name, empId: cover.empId },
            }
          : {}),
        leaveAssignment: assignment,
        resolverOnLeave,
        updatedAt: now,
      };
      const updateResult = await db.collection("tickets").updateOne(
        { _id: ticket._id, assignedToId: original._id, leaveAssignment: { $exists: false } },
        {
          $set: {
            assignedToId: updated.assignedToId,
            assignedTo: updated.assignedTo,
            leaveAssignment: assignment,
            resolverOnLeave,
            updatedAt: now,
          },
        },
        { session },
      );
      if (updateResult.matchedCount === 0) continue;
      await writeTicketActivity(
        updated,
        "assigned",
        cover
          ? `Reassigned to ${cover.name} while ${original.name} is on leave`
          : `${original.name} is on leave; no available resolver was found`,
        session,
      );
      await notifyTicketStakeholders(
        updated,
        cover ? "Resolver is on leave" : "Resolver leave needs attention",
        cover
          ? `${original.name} is on leave through ${leaveRangeLabel(currentLeave)}. ${cover.name} is covering ticket ${ticket.code}.`
          : `${original.name} is on leave through ${leaveRangeLabel(currentLeave)}; no available resolver could cover ticket ${ticket.code}.`,
        session,
      );
    }
    const remaining = await db.collection("tickets").findOne(
      {
        assignedToId: original._id,
        status: { $nin: ["resolved", "closed"] },
        leaveAssignment: { $exists: false },
      },
      { session },
    );
    if (remaining) return false;

    const updateResult = await db
      .collection("leaves")
      .updateOne(
        { _id: currentLeave._id, status: "scheduled" },
        { $set: { status: "active", activatedAt: now } },
        { session },
      );
    if (updateResult.matchedCount === 0) return false;
    await writeAudit(null, "Service Desk", "leave.started", currentLeave, {}, session);
    await notifyLeaveUser(
      currentLeave,
      "Leave started",
      `Your leave from ${leaveRangeLabel(currentLeave)} has started.`,
      session,
    );
    await notifyAdmins(
      "Resolver leave started",
      `${currentLeave.agent.name} is now on leave through ${leaveRangeLabel(currentLeave)}.`,
      session,
    );
    return updateResult.matchedCount > 0;
  };
  if (transactionContext) {
    return activate(transactionContext.session, transactionContext.db);
  }
  return runTransaction(activate);
}

async function finishLeave(leave, status, now) {
  return runTransaction(async (session, db) => {
    const currentLeave = await db
      .collection("leaves")
      .findOne({ _id: leave._id, status: { $in: activeStatuses } }, { session });
    if (!currentLeave) return;
    if (currentLeave.status === "active" || currentLeave.status === "ending") {
      const tickets = await db
        .collection("tickets")
        .find(
          {
            "leaveAssignment.leaveId": currentLeave._id,
          },
          { session },
        )
        .sort({ _id: 1 })
        .limit(coverageBatchSize)
        .toArray();
      for (const ticket of tickets) {
        const isOpen = !["resolved", "closed"].includes(ticket.status);
        const original = await db
          .collection("users")
          .findOne({ _id: ticket.leaveAssignment.originalResolverId, role: "agent" }, { session });
        const continuingLeave = original
          ? await db.collection("leaves").findOne(
              {
                agentId: original._id,
                _id: { $ne: currentLeave._id },
                status: { $in: activeStatuses },
                $or: [
                  { startAt: { $lte: now }, endAt: { $gt: now } },
                  {
                    startAt: { $exists: false },
                    startDate: { $lte: todayInInstitution(now) },
                    endDate: { $gte: todayInInstitution(now) },
                  },
                ],
              },
              { session },
            )
          : null;
        const stillCovered =
          ticket.assignedToId === ticket.leaveAssignment.coverResolverId ||
          (ticket.leaveAssignment.coverResolverId === null &&
            ticket.assignedToId === ticket.leaveAssignment.originalResolverId);
        const shouldReturn = original && isOpen && stillCovered && !continuingLeave;
        const continuesCoverage = original && continuingLeave;
        const nextResolverOnLeave = continuesCoverage
          ? {
              id: original._id,
              name: original.name,
              empId: original.empId,
              endDate: continuingLeave.endDate,
              endTime: continuingLeave.endTime ?? null,
              endAt: leaveEnd(continuingLeave).toISOString(),
            }
          : null;
        const nextAssignment = continuesCoverage
          ? { ...ticket.leaveAssignment, leaveId: continuingLeave._id }
          : null;
        const updated = {
          ...ticket,
          ...(shouldReturn
            ? {
                assignedToId: original._id,
                assignedTo: { id: original._id, name: original.name, empId: original.empId },
              }
            : {}),
          ...(continuesCoverage
            ? {
                resolverOnLeave: nextResolverOnLeave,
                leaveAssignment: nextAssignment,
              }
            : {}),
          updatedAt: now,
        };
        const updateResult = await db.collection("tickets").updateOne(
          { _id: ticket._id, "leaveAssignment.leaveId": currentLeave._id },
          {
            $set: {
              assignedToId: updated.assignedToId,
              assignedTo: updated.assignedTo,
              updatedAt: now,
              ...(continuesCoverage
                ? {
                    resolverOnLeave: nextResolverOnLeave,
                    leaveAssignment: nextAssignment,
                  }
                : {}),
            },
            ...(!continuesCoverage ? { $unset: { leaveAssignment: "", resolverOnLeave: "" } } : {}),
          },
          { session },
        );
        if (updateResult.matchedCount === 0) continue;
        await writeTicketActivity(
          updated,
          "assigned",
          shouldReturn
            ? `Returned to ${original.name} after leave`
            : continuesCoverage
              ? `Coverage continues while ${original.name} remains on leave`
              : "Leave coverage ended; current resolver retained",
          session,
        );
        await notifyTicketStakeholders(
          { ...updated, leaveAssignment: ticket.leaveAssignment },
          shouldReturn
            ? "Ticket returned after leave"
            : continuesCoverage
              ? "Leave coverage extended"
              : "Leave coverage ended",
          shouldReturn
            ? `Ticket ${ticket.code} was returned to ${original.name} after leave.`
            : continuesCoverage
              ? `Ticket ${ticket.code} remains with its covering resolver while ${original.name} is on leave through ${continuingLeave.endDate}.`
              : `Leave coverage for ticket ${ticket.code} ended; the current resolver remains assigned.`,
          session,
        );
      }
    }
    const remaining = await db
      .collection("tickets")
      .findOne({ "leaveAssignment.leaveId": currentLeave._id }, { session });
    if (remaining) {
      await db
        .collection("leaves")
        .updateOne(
          { _id: currentLeave._id, status: { $in: activeStatuses } },
          { $set: { status: "ending", endStatus: status } },
          { session },
        );
      return false;
    }

    const updateResult = await db
      .collection("leaves")
      .updateOne(
        { _id: currentLeave._id, status: { $in: activeStatuses } },
        { $set: { status, endedAt: now } },
        { session },
      );
    if (updateResult.matchedCount === 0) return false;
    await writeAudit(null, "Service Desk", `leave.${status}`, currentLeave, {}, session);
    if (status === "cancelled") {
      await notifyLeaveUser(
        currentLeave,
        "Leave cancelled",
        `Your leave from ${leaveRangeLabel(currentLeave)} was cancelled.`,
        session,
      );
      await notifyAdmins(
        "Resolver leave cancelled",
        `${currentLeave.agent.name}’s leave from ${leaveRangeLabel(currentLeave)} was cancelled.`,
        session,
      );
    } else {
      await notifyLeaveUser(currentLeave, "Leave completed", "Your leave has ended.", session);
      await notifyAdmins(
        "Resolver returned from leave",
        `${currentLeave.agent.name} returned from leave. Unresolved covered tickets were returned where possible.`,
        session,
      );
    }
    return updateResult.matchedCount > 0;
  });
}

async function processLeaveSchedules(now = new Date()) {
  const today = todayInInstitution(now);
  const db = getDb();
  const expiredRequests = await db
    .collection("leaves")
    .find({
      status: "pending",
      $or: [{ endAt: { $lt: now } }, { endAt: { $exists: false }, endDate: { $lt: today } }],
    })
    .sort({ endAt: 1, endDate: 1, _id: 1 })
    .limit(100)
    .toArray();
  for (const leave of expiredRequests) {
    await runTransaction(async (session, transactionDb) => {
      const result = await transactionDb
        .collection("leaves")
        .updateOne(
          { _id: leave._id, status: "pending" },
          { $set: { status: "expired", endedAt: now } },
          { session },
        );
      if (result.matchedCount === 0) return;
      await writeAudit(null, "Service Desk", "leave.expired", leave, {}, session);
      await notifyLeaveUser(
        leave,
        "Leave request expired",
        `Your leave request from ${leaveRangeLabel(leave)} expired before it was reviewed.`,
        session,
      );
      await notifyAdmins(
        "Leave request expired",
        `${leave.agent.name}’s leave request from ${leaveRangeLabel(leave)} expired without a decision.`,
        session,
      );
    });
  }

  const starting = await db
    .collection("leaves")
    .find({
      status: "scheduled",
      $or: [
        { startAt: { $lte: now }, endAt: { $gt: now } },
        {
          startAt: { $exists: false },
          startDate: { $lte: today },
          endDate: { $gte: today },
        },
      ],
    })
    .sort({ startAt: 1, startDate: 1, _id: 1 })
    .limit(100)
    .toArray();
  for (const leave of starting) {
    await startLeave(leave, now);
  }

  const expired = await db
    .collection("leaves")
    .find({
      status: { $in: ["active", "ending", "scheduled"] },
      $or: [{ endAt: { $lte: now } }, { endAt: { $exists: false }, endDate: { $lt: today } }],
    })
    .sort({ endAt: 1, endDate: 1, _id: 1 })
    .limit(100)
    .toArray();
  for (const leave of expired) {
    await finishLeave(leave, leave.endStatus ?? "completed", now);
  }
}

async function cancelLeave(user, id) {
  const db = getDb();
  const leave = await db.collection("leaves").findOne({ _id: id });
  if (!leave) throw notFound("Leave record not found");
  const isAdmin = user.role === "admin";
  if (!isAdmin && (user.role !== "agent" || leave.agentId !== user._id)) {
    throw forbidden();
  }
  if (leave.status === "completed" || leave.status === "cancelled") {
    throw badRequest("This leave can no longer be cancelled");
  }
  if (leave.status === "rejected") {
    throw badRequest("A rejected leave request cannot be cancelled");
  }
  if (!isAdmin && leave.status !== "pending" && leave.status !== "scheduled") {
    throw forbidden("Only an administrator can cancel active leave");
  }
  if (leave.status === "pending") {
    return runTransaction(async (session, transactionDb) => {
      const now = new Date();
      const result = await transactionDb
        .collection("leaves")
        .updateOne(
          { _id: id, status: "pending" },
          { $set: { status: "cancelled", endedAt: now } },
          { session },
        );
      if (result.matchedCount === 0) {
        throw badRequest("This leave request has already changed");
      }
      await writeAudit(user._id, user.name, "leave.withdrawn", leave, {}, session);
      await notifyAdmins(
        "Leave request withdrawn",
        `${leave.agent.name} withdrew the leave request from ${leaveRangeLabel(leave)}.`,
        session,
      );
      await notifyLeaveUser(
        leave,
        "Leave request withdrawn",
        "Your pending leave request was withdrawn.",
        session,
      );
      return { ...mapLeave(leave), status: "cancelled" };
    });
  }
  const cancelled = await finishLeave(leave, "cancelled", new Date());
  return mapLeave({
    ...leave,
    status: cancelled ? "cancelled" : "ending",
    endStatus: cancelled ? undefined : "cancelled",
  });
}

module.exports = {
  listLeaves,
  createLeave,
  approveLeave,
  rejectLeave,
  cancelLeave,
  processLeaveSchedules,
};
