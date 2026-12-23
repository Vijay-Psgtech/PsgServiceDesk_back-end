const { z } = require("zod");
const { getDb, getInstitutionTimeZone } = require("../db");
const { addCalendarDays, startOfLocalDate } = require("../utils/time-zone");
const { priorityWeight } = require("../utils/priority-weight");

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Expected a valid calendar date");
const datasetParam = z.object({
  dataset: z.enum(["tickets-sla", "leave-coverage", "staffing", "work-sessions", "audit"]),
});
const reportQuery = z
  .object({
    from: dateString,
    to: dateString,
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(500).default(250),
  })
  .refine((value) => value.from <= value.to, {
    message: "Report end date must be on or after the start date",
    path: ["to"],
  });

const iso = (value) => (value ? new Date(value).toISOString() : null);

function rangeFilter(from, to) {
  const zone = getInstitutionTimeZone();
  return {
    start: startOfLocalDate(from, zone),
    end: startOfLocalDate(addCalendarDays(to, 1), zone),
  };
}

async function pageCollection(collection, filter, sort, page, limit) {
  const [rows, total] = await Promise.all([
    collection
      .find(filter)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  return { rows, total };
}

async function ticketSlaReport(db, range, page, limit) {
  const { rows, total } = await pageCollection(
    db.collection("tickets"),
    { createdAt: { $gte: range.start, $lt: range.end } },
    { createdAt: -1, _id: -1 },
    page,
    limit,
  );
  return {
    total,
    rows: rows.map((ticket) => ({
      ticketId: ticket._id,
      ticketCode: ticket.code,
      department: ticket.departmentName,
      category: ticket.categoryName,
      service: ticket.serviceName,
      asset: ticket.asset,
      description: ticket.description ?? "",
      priority: ticket.priority,
      status: ticket.status,
      requester: ticket.createdBy?.name ?? "",
      assignee: ticket.assignedTo?.name ?? "",
      resolutionDueAt: iso(ticket.resolutionDueAt),
      resolutionBreachedAt: iso(ticket.resolutionBreachedAt),
      createdAt: iso(ticket.createdAt),
      resolvedAt: iso(ticket.resolvedAt),
      block: ticket.block ?? "",
      floor: ticket.floor ?? "",
      room: ticket.room ?? "",
    })),
  };
}

async function leaveCoverageReport(db, from, to, page, limit) {
  const result = await pageCollection(
    db.collection("leaves"),
    { startDate: { $lte: to }, endDate: { $gte: from } },
    { startDate: -1, _id: -1 },
    page,
    limit,
  );
  const ids = result.rows.map((leave) => leave._id);
  const coverage = ids.length
    ? await db
        .collection("activities")
        .aggregate([
          { $match: { leaveId: { $in: ids } } },
          {
            $group: {
              _id: "$leaveId",
              ticketIds: { $addToSet: "$ticketId" },
            },
          },
        ])
        .toArray()
    : [];
  const coverageByLeaveId = new Map(coverage.map((item) => [item._id, item.ticketIds.length]));
  return {
    total: result.total,
    rows: result.rows.map((leave) => ({
      leaveId: leave._id,
      resolver: leave.agent?.name ?? "",
      employeeId: leave.agent?.empId ?? "",
      departmentId: leave.departmentId,
      startDate: leave.startDate,
      startTime: leave.startTime ?? "",
      endDate: leave.endDate,
      endTime: leave.endTime ?? "",
      status: leave.status,
      coveredTicketCount: coverageByLeaveId.get(leave._id) ?? 0,
      reviewedAt: iso(leave.reviewedAt),
    })),
  };
}

async function staffingReport(db, range, page, limit) {
  const agentFilter = { role: "agent" };
  const [result, workloadRows, departments] = await Promise.all([
    pageCollection(db.collection("users"), agentFilter, { name: 1, _id: 1 }, page, limit),
    db
      .collection("tickets")
      .aggregate([
        {
          $match: {
            assignedToId: { $ne: null },
            status: { $nin: ["resolved", "closed"] },
            createdAt: { $gte: range.start, $lt: range.end },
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
      ])
      .toArray(),
    db.collection("departments").find({}).toArray(),
  ]);
  const workload = new Map();
  for (const item of workloadRows) {
    const assignedToId = typeof item._id === "object" ? item._id.assignedToId : item._id;
    const priority = typeof item._id === "object" ? item._id.priority : null;
    const current = workload.get(assignedToId) ?? { tickets: 0, points: 0 };
    current.tickets += item.count;
    current.points += priorityWeight(priority) * item.count;
    workload.set(assignedToId, current);
  }
  const departmentNames = new Map(
    departments.map((department) => [department._id, department.name]),
  );
  return {
    total: result.total,
    rows: result.rows.map((agent) => ({
      agentId: agent._id,
      employeeId: agent.empId,
      agent: agent.name,
      department: departmentNames.get(agent.departmentId) ?? "",
      activeTicketCount: workload.get(agent._id)?.tickets ?? 0,
      priorityWeightedWorkload: workload.get(agent._id)?.points ?? 0,
    })),
  };
}

async function workSessionReport(db, range, page, limit) {
  const result = await pageCollection(
    db.collection("workSessions"),
    { startedAt: { $gte: range.start, $lt: range.end } },
    { startedAt: -1, _id: -1 },
    page,
    limit,
  );
  const userIds = [...new Set(result.rows.map((session) => session.userId))];
  const users = userIds.length
    ? await db
        .collection("users")
        .find({ _id: { $in: userIds } })
        .toArray()
    : [];
  const usersById = new Map(users.map((user) => [user._id, user]));
  return {
    total: result.total,
    rows: result.rows.map((session) => ({
      sessionId: session._id,
      employeeId: usersById.get(session.userId)?.empId ?? "",
      employee: usersById.get(session.userId)?.name ?? "",
      ticketCode: session.ticketCode ?? "",
      startedAt: iso(session.startedAt),
      stoppedAt: iso(session.stoppedAt),
      durationSeconds:
        session.correctedDurationSeconds ??
        Math.max(
          0,
          Math.floor(
            ((session.stoppedAt ?? new Date()).getTime() - new Date(session.startedAt).getTime()) /
              1000,
          ),
        ),
      status: session.status,
      reviewStatus: session.reviewStatus ?? "pending",
      autoStoppedAt: iso(session.autoStoppedAt),
    })),
  };
}

async function auditReport(db, range, page, limit) {
  const filter = { createdAt: { $gte: range.start, $lt: range.end } };
  const [result] = await db
    .collection("activities")
    .aggregate([
      { $match: filter },
      {
        $project: {
          _id: 1,
          actor: "$actor.name",
          actorUserId: "$userId",
          action: 1,
          entityType: { $literal: "ticket" },
          entityId: "$ticketId",
          details: {
            ticketCode: "$ticketCode",
            status: "$ticketStatus",
            detail: "$detail",
          },
          createdAt: 1,
        },
      },
      {
        $unionWith: {
          coll: "auditLogs",
          pipeline: [
            { $match: filter },
            {
              $project: {
                _id: 1,
                actor: "$actorName",
                actorUserId: 1,
                action: 1,
                entityType: 1,
                entityId: 1,
                details: 1,
                createdAt: 1,
              },
            },
          ],
        },
      },
      { $sort: { createdAt: -1, _id: -1 } },
      {
        $facet: {
          rows: [{ $skip: (page - 1) * limit }, { $limit: limit }],
          total: [{ $count: "count" }],
        },
      },
    ])
    .toArray();
  const rows = result?.rows ?? [];
  const total = result?.total?.[0]?.count ?? 0;
  return {
    total,
    rows: rows.map((entry) => ({
      auditId: entry._id,
      actor: entry.actor ?? "",
      actorUserId: entry.actorUserId ?? "",
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      details: JSON.stringify(entry.details ?? {}),
      createdAt: iso(entry.createdAt),
    })),
  };
}

async function list(req, res) {
  const { dataset } = req.params;
  const { from, to, page, limit } = req.query;
  const db = getDb();
  const range = rangeFilter(from, to);
  let result;
  switch (dataset) {
    case "tickets-sla":
      result = await ticketSlaReport(db, range, page, limit);
      break;
    case "leave-coverage":
      result = await leaveCoverageReport(db, from, to, page, limit);
      break;
    case "staffing":
      result = await staffingReport(db, range, page, limit);
      break;
    case "work-sessions":
      result = await workSessionReport(db, range, page, limit);
      break;
    case "audit":
      result = await auditReport(db, range, page, limit);
      break;
    default:
      throw new Error(`Unknown report dataset: ${dataset}`);
  }
  res.json({
    dataset,
    from,
    to,
    page,
    limit,
    total: result.total,
    rows: result.rows,
  });
}

module.exports = { datasetParam, reportQuery, list };
