import { performance } from "node:perf_hooks";
import { SlaInstanceModel, TicketModel, type SlaInstance, type Ticket } from "../models/index.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/api-config.js";
import { recordSlaBreachAlerts } from "./ticket-sla.service.js";
import { slaAtRisk, type SlaTarget } from "./sla-notification.service.js";

export interface SlaSweepResult {
  scanned: number;
  markedAtRisk: number;
  breached: number;
  errors: number;
  durationMs: number;
}

interface TargetResult {
  markedAtRisk: number;
  breached: number;
}

function isResolutionInactive(instance: SlaInstance, ticket: Ticket): boolean {
  return (
    instance.resolvedAt != null ||
    ticket.status === "resolved" ||
    ticket.status === "closed"
  );
}

function responseCandidates(now: Date, riskWindowEnd: Date) {
  return SlaInstanceModel.find({
    state: { $in: ["active", "completed"] },
    pausedAt: null,
    $or: [
      { state: "active", "response.state": "pending", "response.dueAt": { $lte: now } },
      {
        state: "active",
        "response.state": "pending",
        "response.dueAt": { $gt: now, $lte: riskWindowEnd },
        "response.alertMarkers.0": { $exists: false },
      },
      {
        state: "active",
        "response.state": "pending",
        "response.dueAt": { $gt: now, $lte: riskWindowEnd },
        "response.alertMarkers.0": { $exists: true },
        "response.atRiskNotifiedAt": null,
      },
      {
        "response.state": "breached",
        "response.dueAt": { $lte: now },
        "response.breachNotifiedAt": null,
      },
    ],
  })
    .sort({ "response.dueAt": 1 })
    .lean();
}

function resolutionCandidates(now: Date, riskWindowEnd: Date) {
  return SlaInstanceModel.find({
    state: { $in: ["active", "completed"] },
    pausedAt: null,
    $or: [
      { state: "active", "resolution.state": "pending", "resolution.dueAt": { $lte: now } },
      {
        state: "active",
        "resolution.state": "pending",
        "resolution.dueAt": { $gt: now, $lte: riskWindowEnd },
        "resolution.alertMarkers.0": { $exists: false },
      },
      {
        state: "active",
        "resolution.state": "pending",
        "resolution.dueAt": { $gt: now, $lte: riskWindowEnd },
        "resolution.alertMarkers.0": { $exists: true },
        "resolution.atRiskNotifiedAt": null,
      },
      {
        "resolution.state": "breached",
        "resolution.dueAt": { $lte: now },
        "resolution.breachNotifiedAt": null,
      },
    ],
  })
    .sort({ "resolution.dueAt": 1 })
    .lean();
}

async function loadTicket(instance: SlaInstance): Promise<Ticket | null> {
  return TicketModel.findOne({
    _id: instance.ticketId,
    institutionId: instance.institutionId,
  })
    .select("institutionId ticketNumber priority assigneeId status slaInstanceId")
    .lean()
    .exec();
}

async function processBreach(input: {
  instance: SlaInstance;
  ticket: Ticket;
  target: SlaTarget;
  now: Date;
}): Promise<TargetResult> {
  const { instance, ticket, target, now } = input;
  const claimed =
    target === "response"
      ? await SlaInstanceModel.findOneAndUpdate(
          {
            _id: instance._id,
            state: "active",
            pausedAt: null,
            firstPublicAgentReplyAt: null,
            "response.state": "pending",
            "response.dueAt": { $lte: now },
          },
          {
            $set: {
              "response.state": "breached",
              "response.breachedAt": now,
              "response.breachNotifiedAt": null,
            },
          },
          { returnDocument: "after" },
        )
          .lean()
          .exec()
      : await SlaInstanceModel.findOneAndUpdate(
          {
            _id: instance._id,
            state: "active",
            pausedAt: null,
            resolvedAt: null,
            "resolution.state": "pending",
            "resolution.dueAt": { $lte: now },
          },
          {
            $set: {
              "resolution.state": "breached",
              "resolution.breachedAt": now,
              "resolution.breachNotifiedAt": null,
            },
          },
          { returnDocument: "after" },
        )
          .lean()
          .exec();
  if (!claimed) return { markedAtRisk: 0, breached: 0 };

  await recordSlaBreachAlerts({ ticket, instance: claimed, target, now });
  return { markedAtRisk: 0, breached: 1 };
}

async function markAtRisk(input: {
  instance: SlaInstance;
  ticket: Ticket;
  target: SlaTarget;
  now: Date;
  thresholdPercent: number;
}): Promise<number> {
  const { instance, ticket, target, now, thresholdPercent } = input;
  const metric = instance[target];
  if (metric.state !== "pending" || metric.alertMarkers.length > 0) return 0;
  if (target === "response" && instance.firstPublicAgentReplyAt) return 0;
  if (target === "resolution" && isResolutionInactive(instance, ticket)) return 0;

  const riskWindowMilliseconds =
    metric.targetSeconds * ((100 - thresholdPercent) / 100) * 1000;
  if (
    metric.dueAt <= now ||
    metric.dueAt.getTime() - now.getTime() > riskWindowMilliseconds
  ) {
    return 0;
  }

  const riskWindowEnd = new Date(now.getTime() + riskWindowMilliseconds);
  const claimed =
    target === "response"
      ? await SlaInstanceModel.findOneAndUpdate(
          {
            _id: instance._id,
            state: "active",
            pausedAt: null,
            firstPublicAgentReplyAt: null,
            "response.state": "pending",
            "response.alertMarkers.0": { $exists: false },
            "response.dueAt": { $gt: now, $lte: riskWindowEnd },
          },
          { $addToSet: { "response.alertMarkers": thresholdPercent } },
          { returnDocument: "after" },
        )
          .lean()
          .exec()
      : await SlaInstanceModel.findOneAndUpdate(
          {
            _id: instance._id,
            state: "active",
            pausedAt: null,
            resolvedAt: null,
            "resolution.state": "pending",
            "resolution.alertMarkers.0": { $exists: false },
            "resolution.dueAt": { $gt: now, $lte: riskWindowEnd },
          },
          { $addToSet: { "resolution.alertMarkers": thresholdPercent } },
          { returnDocument: "after" },
        )
          .lean()
          .exec();
  if (!claimed) return 0;

  await slaAtRisk({ ticket, target });
  if (target === "response") {
    await SlaInstanceModel.updateOne(
      { _id: claimed._id, "response.atRiskNotifiedAt": null },
      { $set: { "response.atRiskNotifiedAt": now } },
    );
  } else {
    await SlaInstanceModel.updateOne(
      { _id: claimed._id, "resolution.atRiskNotifiedAt": null },
      { $set: { "resolution.atRiskNotifiedAt": now } },
    );
  }
  return 1;
}

async function recoverAtRiskNotification(input: {
  instance: SlaInstance;
  ticket: Ticket;
  target: SlaTarget;
  now: Date;
}): Promise<void> {
  const { instance, ticket, target, now } = input;
  const metric = instance[target];
  if (
    metric.state !== "pending" ||
    metric.alertMarkers.length === 0 ||
    metric.atRiskNotifiedAt
  ) {
    return;
  }
  await slaAtRisk({ ticket, target });
  if (target === "response") {
    await SlaInstanceModel.updateOne(
      { _id: instance._id, "response.atRiskNotifiedAt": null },
      { $set: { "response.atRiskNotifiedAt": now } },
    );
  } else {
    await SlaInstanceModel.updateOne(
      { _id: instance._id, "resolution.atRiskNotifiedAt": null },
      { $set: { "resolution.atRiskNotifiedAt": now } },
    );
  }
}

async function processTarget(input: {
  instance: SlaInstance;
  target: SlaTarget;
  now: Date;
  thresholdPercent: number;
}): Promise<TargetResult> {
  const { instance, target, now, thresholdPercent } = input;
  const ticket = await loadTicket(instance);
  if (!ticket) throw new Error("SLA instance references a missing ticket.");
  const metric = instance[target];

  if (metric.state === "breached") {
    if (!metric.breachNotifiedAt) {
      await recordSlaBreachAlerts({ ticket, instance, target, now });
    }
    return { markedAtRisk: 0, breached: 0 };
  }
  if (target === "response" && instance.firstPublicAgentReplyAt) {
    return { markedAtRisk: 0, breached: 0 };
  }
  if (target === "resolution" && isResolutionInactive(instance, ticket)) {
    return { markedAtRisk: 0, breached: 0 };
  }
  if (instance.state !== "active" || instance.pausedAt || metric.state !== "pending") {
    return { markedAtRisk: 0, breached: 0 };
  }

  if (metric.dueAt <= now) {
    return processBreach({ instance, ticket, target, now });
  }

  const markedAtRisk = await markAtRisk({
    instance,
    ticket,
    target,
    now,
    thresholdPercent,
  });
  if (markedAtRisk === 0) {
    await recoverAtRiskNotification({ instance, ticket, target, now });
  }
  return { markedAtRisk, breached: 0 };
}

export async function runSlaSweep(input: {
  now?: Date;
  thresholdPercent?: number;
  batchSize?: number;
} = {}): Promise<SlaSweepResult> {
  const startedAt = performance.now();
  const now = input.now ?? new Date();
  const thresholdPercent = input.thresholdPercent ?? config.SLA_AT_RISK_THRESHOLD_PERCENT;
  const batchSize = input.batchSize ?? config.JOB_BATCH_SIZE;
  const result: SlaSweepResult = {
    scanned: 0,
    markedAtRisk: 0,
    breached: 0,
    errors: 0,
    durationMs: 0,
  };
  const riskWindowEnd = new Date(
    now.getTime() + 31536000 * ((100 - thresholdPercent) / 100) * 1000,
  );
  const scannedIds = new Set<string>();

  for (const [target, query] of [
    ["response", responseCandidates(now, riskWindowEnd)],
    ["resolution", resolutionCandidates(now, riskWindowEnd)],
  ] as const) {
    const cursor = query.limit(batchSize).cursor({ batchSize });
    for await (const instance of cursor) {
      scannedIds.add(instance._id.toString());
      try {
        const targetResult = await processTarget({
          instance,
          target,
          now,
          thresholdPercent,
        });
        result.markedAtRisk += targetResult.markedAtRisk;
        result.breached += targetResult.breached;
      } catch (error) {
        result.errors += 1;
        logger.error(
          {
            err: error,
            ticketId: instance.ticketId.toString(),
            slaInstanceId: instance._id.toString(),
            target,
          },
          "SLA sweep item failed",
        );
      }
    }
  }
  result.scanned = scannedIds.size;
  result.durationMs = Math.round(performance.now() - startedAt);
  return result;
}
