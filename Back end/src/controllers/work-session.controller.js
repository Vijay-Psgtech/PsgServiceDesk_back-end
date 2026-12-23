const { z } = require("zod");
const { getDb, getInstitutionTimeZone, nextId, runTransaction } = require("../db");
const { AppError, badRequest, conflict, notFound } = require("../utils/errors");
const { localDayRange } = require("../utils/time-zone");
const { paginationQuery } = require("../utils/pagination");
const ticketService = require("../services/ticket.service");

const maximumSessionSeconds = 12 * 60 * 60;
const startBody = z.object({
  ticketId: z.coerce.number().int().positive().optional(),
});
const correctionBody = z.object({
  durationSeconds: z.number().int().min(60).max(maximumSessionSeconds),
  reason: z.string().trim().min(3).max(500),
});
const reviewBody = z.object({
  decision: z.enum(["approve", "reject"]),
  durationSeconds: z.number().int().min(60).max(maximumSessionSeconds).optional(),
  note: z.string().trim().max(500).optional(),
});
const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  reviewStatus: z.enum(["pending", "approved", "rejected"]).optional(),
});
const sessionListQuery = paginationQuery;

function toSession(session, now = new Date()) {
  const startedAt = new Date(session.startedAt);
  const stoppedAt = session.stoppedAt ? new Date(session.stoppedAt) : null;
  const durationSeconds =
    session.correctedDurationSeconds ??
    Math.max(0, Math.floor(((stoppedAt ?? now).getTime() - startedAt.getTime()) / 1000));
  return {
    id: session._id,
    userId: session.userId,
    ticketId: session.ticketId ?? null,
    ticketCode: session.ticketCode ?? null,
    startedAt: startedAt.toISOString(),
    stoppedAt: stoppedAt?.toISOString() ?? null,
    status: session.status,
    reviewStatus: session.reviewStatus ?? null,
    durationSeconds,
    autoStoppedAt: session.autoStoppedAt ? new Date(session.autoStoppedAt).toISOString() : null,
    correctionRequest: session.correctionRequest
      ? {
          requestedDurationSeconds: session.correctionRequest.requestedDurationSeconds,
          reason: session.correctionRequest.reason,
          status: session.correctionRequest.status,
          requestedAt: new Date(session.correctionRequest.requestedAt).toISOString(),
        }
      : null,
  };
}

async function writeAudit(db, actorUserId, actorName, action, sessionId, details, now) {
  await db.collection("auditLogs").insertOne({
    _id: await nextId("auditLogs"),
    actorUserId,
    actorName,
    action,
    entityType: "work_session",
    entityId: sessionId,
    details,
    createdAt: now,
  });
}

async function stopExpiredWorkSessions(now = new Date()) {
  const cutoff = new Date(now.getTime() - maximumSessionSeconds * 1000);
  const db = getDb();
  const expired = await db
    .collection("workSessions")
    .find({ status: "active", startedAt: { $lte: cutoff } })
    .sort({ startedAt: 1, _id: 1 })
    .limit(100)
    .toArray();
  let modifiedCount = 0;
  for (const session of expired) {
    const stoppedAt = new Date(
      new Date(session.startedAt).getTime() + maximumSessionSeconds * 1000,
    );
    const update = await db.collection("workSessions").findOneAndUpdate(
      { _id: session._id, status: "active" },
      {
        $set: {
          status: "completed",
          stoppedAt,
          autoStoppedAt: now,
          reviewStatus: "pending",
        },
      },
      { returnDocument: "after" },
    );
    const stopped = update?.value ?? update;
    if (!stopped) continue;
    modifiedCount += 1;
    await writeAudit(
      db,
      null,
      "Service Desk",
      "work_session.auto_stopped",
      session._id,
      { userId: session.userId, stoppedAt: stoppedAt.toISOString() },
      now,
    );
  }
  return { modifiedCount };
}

async function list(req, res) {
  const db = getDb();
  const now = new Date();
  await stopExpiredWorkSessions(now);
  const { start: today, end: tomorrow } = localDayRange(now, getInstitutionTimeZone());
  const { page, limit } = sessionListQuery.parse(req.query);
  const effectiveEnd = {
    $cond: [
      { $ne: ["$correctedDurationSeconds", null] },
      {
        $add: ["$startedAt", { $multiply: ["$correctedDurationSeconds", 1000] }],
      },
      { $ifNull: ["$stoppedAt", now] },
    ],
  };

  const collection = db.collection("workSessions");
  const filter = { userId: req.user._id };
  const [sessions, activeSession, totals, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ startedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    collection.findOne({ userId: req.user._id, status: "active" }),
    collection
      .aggregate([
        {
          $match: {
            userId: req.user._id,
            startedAt: { $lt: tomorrow },
            $or: [
              { stoppedAt: { $gte: today } },
              { stoppedAt: null },
              { correctedDurationSeconds: { $exists: true } },
            ],
          },
        },
        {
          $project: {
            started: { $max: ["$startedAt", today] },
            stopped: { $min: [effectiveEnd, tomorrow] },
          },
        },
        {
          $group: {
            _id: null,
            trackedSeconds: {
              $sum: {
                $max: [0, { $divide: [{ $subtract: ["$stopped", "$started"] }, 1000] }],
              },
            },
          },
        },
      ])
      .toArray(),
    collection.countDocuments(filter),
  ]);

  res.json({
    sessions: sessions.map((session) => toSession(session, now)),
    activeSession: activeSession ? toSession(activeSession, now) : null,
    trackedSecondsToday: Math.floor(totals[0]?.trackedSeconds ?? 0),
    sessionsToday: await collection.countDocuments({
      userId: req.user._id,
      startedAt: { $lt: tomorrow },
      $expr: { $gt: [effectiveEnd, today] },
    }),
    total,
    page,
    limit,
  });
}

async function start(req, res) {
  const now = new Date();
  await stopExpiredWorkSessions(now);
  const ticketId = req.body?.ticketId;
  const ticket = ticketId ? await ticketService.getById(req.user, ticketId) : null;
  const session = {
    _id: await nextId("workSessions"),
    userId: req.user._id,
    ...(ticket ? { ticketId: ticket.id, ticketCode: ticket.code } : {}),
    startedAt: now,
    stoppedAt: null,
    status: "active",
  };

  try {
    await getDb().collection("workSessions").insertOne(session);
  } catch (error) {
    if (error.code === 11000) {
      throw new AppError(409, "You already have an active work session", "SESSION_ACTIVE");
    }
    throw error;
  }
  await writeAudit(
    getDb(),
    req.user._id,
    req.user.name,
    "work_session.started",
    session._id,
    { ticketId: session.ticketId ?? null, ticketCode: session.ticketCode ?? null },
    now,
  );

  res.status(201).json({ session: toSession(session, now) });
}

async function stop(req, res) {
  const now = new Date();
  await stopExpiredWorkSessions(now);
  const result = await getDb()
    .collection("workSessions")
    .findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id, status: "active" },
      {
        $set: {
          status: "completed",
          stoppedAt: now,
          reviewStatus: "pending",
        },
      },
      { returnDocument: "after" },
    );
  const session = result?.value ?? result;
  if (!session) throw notFound("Active work session not found");
  await writeAudit(
    getDb(),
    req.user._id,
    req.user.name,
    "work_session.stopped",
    session._id,
    { stoppedAt: session.stoppedAt.toISOString() },
    now,
  );
  res.json({ session: toSession(session, now) });
}

async function requestCorrection(req, res) {
  const now = new Date();
  const session = await getDb()
    .collection("workSessions")
    .findOne({ _id: req.params.id, userId: req.user._id });
  if (!session || session.status !== "completed") {
    throw notFound("Completed work session not found");
  }
  if (session.correctionRequest?.status === "pending") {
    throw badRequest("A correction request is already waiting for review");
  }
  const correctionRequest = {
    requestedDurationSeconds: req.body.durationSeconds,
    reason: req.body.reason,
    status: "pending",
    requestedAt: now,
  };
  const result = await getDb()
    .collection("workSessions")
    .updateOne(
      {
        _id: session._id,
        userId: req.user._id,
        status: "completed",
        "correctionRequest.status": { $ne: "pending" },
      },
      { $set: { correctionRequest, reviewStatus: "pending" } },
    );
  if (result.matchedCount === 0) {
    throw conflict("The work session changed while your correction was being submitted");
  }
  await writeAudit(
    getDb(),
    req.user._id,
    req.user.name,
    "work_session.correction_requested",
    session._id,
    correctionRequest,
    now,
  );
  const updated = await getDb()
    .collection("workSessions")
    .findOne({ _id: session._id, userId: req.user._id });
  res.status(202).json({ session: toSession(updated, now) });
}

async function adminList(req, res) {
  const { page, limit, reviewStatus } = req.query;
  const filter =
    reviewStatus === "pending"
      ? {
          $or: [
            { reviewStatus: "pending" },
            { reviewStatus: { $exists: false }, status: "completed" },
          ],
        }
      : reviewStatus
        ? { reviewStatus }
        : {};
  const db = getDb();
  const [sessions, total] = await Promise.all([
    db
      .collection("workSessions")
      .find(filter)
      .sort({ startedAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    db.collection("workSessions").countDocuments(filter),
  ]);
  const users = await db
    .collection("users")
    .find({ _id: { $in: [...new Set(sessions.map(({ userId }) => userId))] } })
    .toArray();
  const usersById = new Map(users.map((user) => [user._id, user]));
  res.json({
    sessions: sessions.map((session) => ({
      ...toSession(session),
      user: usersById.has(session.userId)
        ? {
            id: session.userId,
            name: usersById.get(session.userId).name,
            empId: usersById.get(session.userId).empId,
          }
        : null,
    })),
    total,
    page,
    limit,
  });
}

async function review(req, res) {
  const now = new Date();
  const result = await runTransaction(async (transaction, db) => {
    const session = await db
      .collection("workSessions")
      .findOne({ _id: req.params.id, status: "completed" }, { session: transaction });
    if (!session) throw notFound("Completed work session not found");
    const hasPendingReview =
      session.reviewStatus === "pending" ||
      session.reviewStatus == null ||
      session.correctionRequest?.status === "pending";
    if (!hasPendingReview) {
      throw badRequest("This work session has already been reviewed");
    }

    const correctionRequest = session.correctionRequest
      ? {
          ...session.correctionRequest,
          status:
            session.correctionRequest.status === "pending"
              ? req.body.decision === "approve"
                ? "approved"
                : "rejected"
              : session.correctionRequest.status,
          reviewedAt: now,
          reviewedById: req.user._id,
          reviewNote: req.body.note ?? null,
        }
      : null;
    const correctedDurationSeconds =
      req.body.decision === "approve"
        ? (req.body.durationSeconds ??
          (session.correctionRequest?.status === "pending"
            ? session.correctionRequest.requestedDurationSeconds
            : null) ??
          session.correctedDurationSeconds)
        : session.correctedDurationSeconds;
    const update = {
      reviewStatus: req.body.decision === "approve" ? "approved" : "rejected",
      reviewedAt: now,
      reviewedById: req.user._id,
      ...(correctionRequest ? { correctionRequest } : {}),
      ...(correctedDurationSeconds ? { correctedDurationSeconds } : {}),
    };
    const updated = await db.collection("workSessions").findOneAndUpdate(
      {
        _id: session._id,
        status: "completed",
        reviewStatus: session.reviewStatus ?? null,
      },
      { $set: update },
      { returnDocument: "after", session: transaction },
    );
    const reviewed = updated?.value ?? updated;
    if (!reviewed) throw badRequest("This work session was reviewed elsewhere");

    await db.collection("auditLogs").insertOne(
      {
        _id: await nextId("auditLogs", transaction),
        actorUserId: req.user._id,
        action: `work_session.${req.body.decision === "approve" ? "approved" : "rejected"}`,
        entityType: "work_session",
        entityId: session._id,
        details: {
          userId: session.userId,
          durationSeconds: correctedDurationSeconds ?? toSession(session).durationSeconds,
          note: req.body.note ?? null,
        },
        createdAt: now,
      },
      { session: transaction },
    );
    return reviewed;
  });
  res.json({ session: toSession(result, now) });
}

module.exports = {
  startBody,
  correctionBody,
  reviewBody,
  listQuery,
  sessionListQuery,
  maximumSessionSeconds,
  stopExpiredWorkSessions,
  list,
  start,
  stop,
  requestCorrection,
  adminList,
  review,
};
