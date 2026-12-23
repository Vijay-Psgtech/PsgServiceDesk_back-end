const { paginationQuery } = require("../utils/pagination");
const { getDb, getInstitutionTimeZone } = require("../db");
const { localDateKey } = require("../utils/time-zone");

const agentsQuery = paginationQuery;
const defaultOptions = {
  priorities: ["low", "medium", "high", "critical"],
  statuses: ["open", "in_progress", "waiting", "resolved", "closed"],
};

async function getMeta(_req, res) {
  const db = getDb();
  const [departments, categories, services, priorities] = await Promise.all([
    db.collection("departments").find({}).sort({ name: 1 }).toArray(),
    db.collection("categories").find({}).sort({ name: 1 }).toArray(),
    db.collection("services").find({}).sort({ name: 1 }).toArray(),
    db.collection("ticketOptions").findOne({ _id: "priorities" }),
  ]);
  res.json({
    departments: departments.map(({ _id, name }) => ({ id: _id, name })),
    categories: categories.map(({ _id, name }) => ({ id: _id, name })),
    services: services.map(({ _id, name, categoryId, departmentId }) => ({
      id: _id,
      name,
      categoryId,
      departmentId,
    })),
    priorities: priorities?.values ?? defaultOptions.priorities,
    statuses: defaultOptions.statuses,
  });
}

async function getAgents(req, res) {
  const db = getDb();
  const filter = { role: "agent" };
  if (req.user.role !== "admin") filter.departmentId = req.user.departmentId;
  const { page, limit } = agentsQuery.parse(req.query);
  const [users, total] = await Promise.all([
    db
      .collection("users")
      .find(filter)
      .project({ empId: 1, name: 1, departmentId: 1 })
      .sort({ name: 1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    db.collection("users").countDocuments(filter),
  ]);
  const now = new Date();
  const today = localDateKey(now, getInstitutionTimeZone());
  const leaveRecords = users.length
    ? await db
        .collection("leaves")
        .find({
          agentId: { $in: users.map((user) => user._id) },
          status: { $in: ["scheduled", "active", "ending"] },
          $or: [
            { startAt: { $lte: now }, endAt: { $gt: now } },
            {
              startAt: { $exists: false },
              startDate: { $lte: today },
              endDate: { $gte: today },
            },
          ],
        })
        .toArray()
    : [];
  const onLeaveIds = new Set(leaveRecords.map((leave) => leave.agentId));
  const workloads = users.length
    ? await db
        .collection("tickets")
        .aggregate([
          {
            $match: {
              assignedToId: { $in: users.map((user) => user._id) },
              status: { $nin: ["resolved", "closed"] },
            },
          },
          { $group: { _id: "$assignedToId", activeTicketCount: { $sum: 1 } } },
        ])
        .toArray()
    : [];
  const workloadsByAgent = new Map(
    workloads.map((workload) => [workload._id, workload.activeTicketCount]),
  );
  const agents = users.map((user) => ({
    id: user._id,
    name: user.name,
    empId: user.empId,
    departmentId: user.departmentId ?? null,
    onLeave: onLeaveIds.has(user._id),
    activeTicketCount: workloadsByAgent.get(user._id) ?? 0,
  }));
  res.json({ agents, total, page, limit });
}

module.exports = { agentsQuery, getMeta, getAgents };
