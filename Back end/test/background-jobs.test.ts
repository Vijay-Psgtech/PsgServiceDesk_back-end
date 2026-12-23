import mongoose, { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MongoMemoryReplSet } from "mongodb-memory-server-core";
import {
  AuditEventModel,
  NotificationModel,
  SlaInstanceModel,
  TicketModel,
  UserModel,
  type Ticket,
} from "../src/models/index.js";
import { runSlaSweep } from "../src/services/sla-monitoring.service.js";
import { autoCloseResolvedTickets } from "../src/services/ticket-v1.service.js";
import { applyTicketSlaTransition } from "../src/services/ticket-sla.service.js";
import { runSlaSweepJob } from "../src/jobs/sla-sweep.job.js";
import { startBackgroundJobs } from "../src/jobs/index.js";

const institutionId = "worker-test";
let mongo: MongoMemoryReplSet;
let sequence = 1000;

function metric(
  dueAt: Date,
  targetSeconds = 100,
  state: "pending" | "met" | "breached" = "pending",
) {
  return {
    targetSeconds,
    dueAt,
    state,
    metAt: state === "met" ? dueAt : null,
    breachedAt: state === "breached" ? dueAt : null,
    alertMarkers: [],
    atRiskNotifiedAt: null,
    breachNotifiedAt: null,
  };
}

async function createUser(role: "requester" | "agent" | "admin", fullName: string) {
  return UserModel.create({
    institutionId,
    fullName,
    email: `${fullName.toLowerCase().replace(/\s/g, ".")}@example.test`,
    passwordHash: "x".repeat(60),
    role,
    isActive: true,
  });
}

async function createTicketWithSla(input: {
  now: Date;
  status?: Ticket["status"];
  assigneeId?: Types.ObjectId | null;
  response?: ReturnType<typeof metric>;
  resolution?: ReturnType<typeof metric>;
  pausedAt?: Date | null;
  instanceState?: "active" | "paused" | "completed";
  resolvedAt?: Date | null;
  firstPublicAgentReplyAt?: Date | null;
  autoCloseAt?: Date | null;
}) {
  const requester = await createUser("requester", `Requester ${sequence}`);
  const ticketId = new Types.ObjectId();
  const ticketNumber = `SD-${sequence++}`;
  const ticket = await TicketModel.create({
    _id: ticketId,
    institutionId,
    ticketNumber,
    requesterId: requester._id,
    assigneeId: input.assigneeId ?? null,
    categoryId: new Types.ObjectId(),
    title: "Test ticket",
    description: "Test description",
    priority: "high",
    status: input.status ?? "in_progress",
    waitingOn: input.instanceState === "paused" ? "requester" : null,
    statusHistory: [{ to: input.status ?? "in_progress", actorType: "user", at: input.now }],
    resolvedAt: input.status === "resolved" ? input.now : null,
    closedAt: null,
    autoCloseAt: input.autoCloseAt ?? null,
  });
  const instance = await SlaInstanceModel.create({
    institutionId,
    ticketId,
    policyId: new Types.ObjectId(),
    policyVersion: 1,
    policySnapshot: {
      calculationMode: "wall_clock",
      pauseWhenWaitingOnRequester: true,
      responseTargetSeconds: 100,
      resolutionTargetSeconds: 200,
      timezone: "UTC",
      atRiskThresholdPercent: 80,
    },
    response: input.response ?? metric(new Date(input.now.getTime() + 3600000), 100, "met"),
    resolution: input.resolution ?? metric(new Date(input.now.getTime() + 7200000), 200, "met"),
    state: input.instanceState ?? "active",
    firstPublicAgentReplyAt: input.firstPublicAgentReplyAt ?? null,
    resolvedAt: input.resolvedAt ?? (input.status === "resolved" ? input.now : null),
    pausedAt: input.pausedAt ?? null,
    accumulatedPauseSeconds: 0,
  });
  ticket.slaInstanceId = instance._id;
  await ticket.save();
  return { ticket, instance, requester };
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
  });
  await mongoose.connect(mongo.getUri(), {
    dbName: "service_desk_worker_test",
    autoIndex: true,
  });
  await Promise.all([
    UserModel.init(),
    TicketModel.init(),
    SlaInstanceModel.init(),
    NotificationModel.init(),
    AuditEventModel.init(),
  ]);
}, 180000);

beforeEach(async () => {
  sequence = 1000;
  await Promise.all([
    UserModel.deleteMany({}),
    TicketModel.deleteMany({}),
    SlaInstanceModel.deleteMany({}),
    NotificationModel.deleteMany({}),
    AuditEventModel.deleteMany({}),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
}, 30000);

describe("SLA sweep", () => {
  it("marks an at-risk target once and sends one notification", async () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    const agent = await createUser("agent", "Assigned Agent");
    const { ticket, instance } = await createTicketWithSla({
      now,
      assigneeId: agent._id,
      response: metric(new Date(now.getTime() + 10_000), 100),
    });

    const first = await runSlaSweep({ now, thresholdPercent: 80 });
    const second = await runSlaSweep({ now, thresholdPercent: 80 });

    expect(first.markedAtRisk).toBe(1);
    expect(second.markedAtRisk).toBe(0);
    const refreshed = await SlaInstanceModel.findById(instance._id).lean();
    expect(refreshed?.response.alertMarkers).toEqual([80]);
    expect(
      await NotificationModel.countDocuments({ ticketId: ticket._id, eventType: "sla.at_risk" }),
    ).toBe(1);
    expect(
      await NotificationModel.countDocuments({
        ticketId: ticket._id,
        recipientId: ticket.requesterId,
      }),
    ).toBe(0);
  });

  it("claims a breach and writes one audit event and notification across repeat sweeps", async () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    const agent = await createUser("agent", "Breach Agent");
    const { ticket, instance } = await createTicketWithSla({
      now,
      assigneeId: agent._id,
      response: metric(new Date(now.getTime() - 1), 100),
    });

    const first = await runSlaSweep({ now });
    const second = await runSlaSweep({ now });

    expect(first.breached).toBe(1);
    expect(second.breached).toBe(0);
    expect(
      await NotificationModel.countDocuments({ ticketId: ticket._id, eventType: "sla.breached" }),
    ).toBe(1);
    expect(
      await AuditEventModel.countDocuments({
        entityType: "SlaInstance",
        entityId: instance._id,
        action: "sla.breached",
      }),
    ).toBe(1);
  });

  it("ignores responded response targets and resolved resolution targets", async () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    const { ticket, instance } = await createTicketWithSla({
      now,
      status: "resolved",
      firstPublicAgentReplyAt: now,
      resolvedAt: now,
      response: metric(new Date(now.getTime() - 1000), 100),
      resolution: metric(new Date(now.getTime() - 1000), 200),
    });

    const result = await runSlaSweep({ now });

    expect(result.breached).toBe(0);
    expect((await SlaInstanceModel.findById(instance._id).lean())?.response.state).toBe("pending");
    expect((await SlaInstanceModel.findById(instance._id).lean())?.resolution.state).toBe(
      "pending",
    );
    expect(await NotificationModel.countDocuments({ ticketId: ticket._id })).toBe(0);
  });

  it("skips a paused instance and becomes eligible after the due date is shifted on resume", async () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    const agent = await createUser("agent", "Pause Agent");
    const { ticket, instance } = await createTicketWithSla({
      now,
      status: "waiting",
      instanceState: "paused",
      pausedAt: new Date(now.getTime() - 60_000),
      assigneeId: agent._id,
      resolution: metric(new Date(now.getTime() - 50_000), 100),
    });

    expect((await runSlaSweep({ now })).breached).toBe(0);
    await applyTicketSlaTransition({
      ticket,
      fromStatus: "waiting",
      fromWaitingOn: "requester",
      toStatus: "in_progress",
      toWaitingOn: null,
      now,
    });
    const resumed = await SlaInstanceModel.findById(instance._id).lean();
    expect(resumed?.state).toBe("active");
    expect(resumed?.resolution.dueAt.getTime()).toBe(now.getTime() + 10_000);
    expect((await runSlaSweep({ now })).markedAtRisk).toBe(1);
    expect((await SlaInstanceModel.findById(instance._id).lean())?.resolution.state).toBe(
      "pending",
    );
  });

  it("uses atomic claims when two sweeps run concurrently", async () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    const agent = await createUser("agent", "Concurrent Agent");
    const { ticket } = await createTicketWithSla({
      now,
      assigneeId: agent._id,
      response: metric(new Date(now.getTime() - 1), 100),
    });

    const results = await Promise.all([runSlaSweep({ now }), runSlaSweep({ now })]);

    expect(results.reduce((total, result) => total + result.breached, 0)).toBe(1);
    expect(
      await NotificationModel.countDocuments({ ticketId: ticket._id, eventType: "sla.breached" }),
    ).toBe(1);
    expect(
      await AuditEventModel.countDocuments({
        entityId: ticket.slaInstanceId,
        action: "sla.breached",
      }),
    ).toBe(1);
  });

  it("notifies only the target agent for at-risk alerts and agents/admins for breaches", async () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    await createUser("requester", "Alert Requester");
    const agent = await createUser("agent", "Alert Agent");
    const otherAgent = await createUser("agent", "Other Agent");
    const admin = await createUser("admin", "Alert Admin");
    const assignedRisk = await createTicketWithSla({
      now,
      assigneeId: agent._id,
      response: metric(new Date(now.getTime() + 10_000), 100),
    });
    const unassignedRisk = await createTicketWithSla({
      now,
      response: metric(new Date(now.getTime() + 10_000), 100),
    });
    const assignedBreach = await createTicketWithSla({
      now,
      assigneeId: agent._id,
      response: metric(new Date(now.getTime() - 1), 100),
    });
    const unassignedBreach = await createTicketWithSla({
      now,
      response: metric(new Date(now.getTime() - 1), 100),
    });

    await runSlaSweep({ now });

    const recipients = async (
      ticketId: Types.ObjectId,
      eventType: "sla.at_risk" | "sla.breached",
    ) =>
      (await NotificationModel.find({ ticketId, eventType }).distinct("recipientId")).map(String);
    expect(await recipients(assignedRisk.ticket._id, "sla.at_risk")).toEqual([
      agent._id.toString(),
    ]);
    expect(await recipients(unassignedRisk.ticket._id, "sla.at_risk")).toEqual(
      expect.arrayContaining([agent._id.toString(), otherAgent._id.toString()]),
    );
    expect(await recipients(assignedBreach.ticket._id, "sla.breached")).toEqual(
      expect.arrayContaining([agent._id.toString(), admin._id.toString()]),
    );
    expect(await recipients(unassignedBreach.ticket._id, "sla.breached")).toEqual([
      admin._id.toString(),
    ]);
    const requesterIds = [
      assignedRisk.requester._id,
      unassignedRisk.requester._id,
      assignedBreach.requester._id,
      unassignedBreach.requester._id,
    ];
    const requesterNotifications = await NotificationModel.countDocuments({
      recipientId: { $in: requesterIds },
      eventType: { $in: ["sla.at_risk", "sla.breached"] },
    });
    expect(requesterNotifications).toBe(0);
  });

  it("continues after one invalid ticket in a batch", async () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    await createUser("admin", "Batch Test Admin");
    const { ticket: validTicket } = await createTicketWithSla({
      now,
      response: metric(new Date(now.getTime() - 1), 100),
    });
    await SlaInstanceModel.create({
      institutionId,
      ticketId: new Types.ObjectId(),
      policyId: new Types.ObjectId(),
      policyVersion: 1,
      policySnapshot: {
        calculationMode: "wall_clock",
        pauseWhenWaitingOnRequester: true,
        responseTargetSeconds: 100,
        resolutionTargetSeconds: 200,
        timezone: "UTC",
        atRiskThresholdPercent: 80,
      },
      response: metric(new Date(now.getTime() - 1), 100),
      resolution: metric(new Date(now.getTime() + 3600000), 200, "met"),
      state: "active",
    });

    const result = await runSlaSweep({ now, batchSize: 10 });

    expect(result.errors).toBe(1);
    expect(result.breached).toBe(1);
    expect(
      await NotificationModel.countDocuments({
        ticketId: validTicket._id,
        eventType: "sla.breached",
      }),
    ).toBe(1);
  });

  it("exposes a directly callable job wrapper that logs the sweep result", async () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    const result = await runSlaSweepJob(now);
    expect(result).toMatchObject({ scanned: 0, markedAtRisk: 0, breached: 0, errors: 0 });
  });
});

describe("ticket auto-close job", () => {
  it("closes only due resolved tickets through the system transition with an audit event", async () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    const due = await createTicketWithSla({
      now,
      status: "resolved",
      autoCloseAt: new Date(now.getTime() - 1),
    });
    const future = await createTicketWithSla({
      now,
      status: "resolved",
      autoCloseAt: new Date(now.getTime() + 60000),
    });
    const reopened = await createTicketWithSla({
      now,
      status: "in_progress",
      autoCloseAt: new Date(now.getTime() - 1),
    });

    const result = await autoCloseResolvedTickets({ now });
    const closed = await TicketModel.findById(due.ticket._id).lean();

    expect(result).toMatchObject({ scanned: 1, autoClosed: 1, errors: 0 });
    expect(closed?.status).toBe("closed");
    expect(closed?.statusHistory.at(-1)).toMatchObject({
      actorType: "system",
      actorId: null,
      reason: "auto-closed after resolution window",
    });
    expect(
      await AuditEventModel.countDocuments({
        entityType: "Ticket",
        entityId: due.ticket._id,
        reason: "auto-closed after resolution window",
        actorId: null,
        actorRole: null,
      }),
    ).toBe(1);
    expect((await TicketModel.findById(future.ticket._id).lean())?.status).toBe("resolved");
    expect((await TicketModel.findById(reopened.ticket._id).lean())?.status).toBe("in_progress");
  });
});

describe("persistent Agenda schedules", () => {
  it("reuses recurring schedules after a worker restarts", async () => {
    const firstWorker = await startBackgroundJobs();
    await firstWorker.stop();
    const secondWorker = await startBackgroundJobs();

    try {
      const jobs = await mongoose.connection
        .db!.collection("agendaJobs")
        .find({
          name: {
            $in: ["service-desk.sla-sweep", "service-desk.ticket-auto-close"],
          },
        })
        .toArray();
      expect(jobs.filter((job) => job.name === "service-desk.sla-sweep")).toHaveLength(1);
      expect(jobs.filter((job) => job.name === "service-desk.ticket-auto-close")).toHaveLength(1);
    } finally {
      await secondWorker.stop();
    }
  });
});
