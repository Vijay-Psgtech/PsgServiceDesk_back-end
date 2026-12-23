import { Types, type ClientSession } from "mongoose";
import {
  AuditEventModel,
  SlaInstanceModel,
  SlaPolicyModel,
  type Category,
  type SlaInstance,
  type SlaPolicy,
  type Ticket,
} from "../models/index.js";
import { Conflict } from "../lib/app-error.js";
import type { SlaSummary } from "@servicedesk/shared";
import { slaBreached, type SlaTarget } from "./sla-notification.service.js";

type MetricState = "pending" | "met" | "breached";

interface MetricInput {
  targetSeconds: number;
  dueAt: Date;
  state: MetricState;
  metAt?: Date | null;
  breachedAt?: Date | null;
  alertMarkers: number[];
}

function sessionQuery<T extends { session: (session: ClientSession) => T }>(
  query: T,
  session?: ClientSession,
): T {
  return session ? query.session(session) : query;
}

export async function findApplicableSlaPolicy(
  institutionId: string,
  priority: Ticket["priority"],
  category: Category,
  session?: ClientSession,
): Promise<SlaPolicy> {
  if (category.defaultSlaPolicyId) {
    const categoryDefault = await sessionQuery(
      SlaPolicyModel.findOne({
        _id: category.defaultSlaPolicyId,
        institutionId,
        priority,
        isActive: true,
        calculationMode: "wall_clock",
      }),
      session,
    );
    if (categoryDefault) return categoryDefault;
  }

  const categoryPolicy = await sessionQuery(
    SlaPolicyModel.findOne({
      institutionId,
      priority,
      categoryId: category._id,
      isActive: true,
      calculationMode: "wall_clock",
    }),
    session,
  );
  if (categoryPolicy) return categoryPolicy;

  const priorityPolicy = await sessionQuery(
    SlaPolicyModel.findOne({
      institutionId,
      priority,
      categoryId: null,
      isActive: true,
      calculationMode: "wall_clock",
    }),
    session,
  );
  if (!priorityPolicy) {
    throw new Conflict(
      `No active wall-clock SLA policy is configured for priority "${priority}" and this category.`,
    );
  }
  return priorityPolicy;
}

function makeMetric(targetSeconds: number, now: Date): MetricInput {
  return {
    targetSeconds,
    dueAt: new Date(now.getTime() + targetSeconds * 1000),
    state: "pending",
    metAt: null,
    breachedAt: null,
    alertMarkers: [],
  };
}

function policySnapshot(policy: SlaPolicy) {
  return {
    calculationMode: "wall_clock" as const,
    pauseWhenWaitingOnRequester: policy.pauseWhenWaitingOnRequester,
    responseTargetSeconds: policy.responseTargetSeconds,
    resolutionTargetSeconds: policy.resolutionTargetSeconds,
    ...(policy.calendarId ? { calendarId: policy.calendarId } : {}),
    ...(policy.calendarVersion ? { calendarVersion: policy.calendarVersion } : {}),
    timezone: policy.timezone,
    atRiskThresholdPercent: policy.atRiskThresholdPercent,
  };
}

export async function createTicketSla(
  ticketId: Types.ObjectId,
  institutionId: string,
  policy: SlaPolicy,
  now: Date,
  session?: ClientSession,
): Promise<SlaInstance> {
  const [instance] = await SlaInstanceModel.create(
    [
      {
        institutionId,
        ticketId,
        policyId: policy._id,
        policyVersion: policy.version,
        policySnapshot: policySnapshot(policy),
        response: makeMetric(policy.responseTargetSeconds, now),
        resolution: makeMetric(policy.resolutionTargetSeconds, now),
        state: "active",
      },
    ],
    session ? { session } : {},
  );
  if (!instance) throw new Error("SLA instance creation returned no document.");
  return instance;
}

export async function recomputeTicketSla(
  ticket: InstanceType<typeof import("../models/index.js").TicketModel>,
  policy: SlaPolicy,
  now: Date,
  session?: ClientSession,
): Promise<SlaInstance> {
  const current = ticket.slaInstanceId
    ? await sessionQuery(SlaInstanceModel.findById(ticket.slaInstanceId), session)
    : null;
  if (
    current &&
    current.policyId.toString() === policy._id.toString() &&
    current.policyVersion === policy.version
  ) {
    current.policySnapshot = policySnapshot(policy);
    current.response = makeMetric(policy.responseTargetSeconds, now);
    current.resolution = makeMetric(policy.resolutionTargetSeconds, now);
    current.firstPublicAgentReplyAt = null;
    current.resolvedAt = null;
    current.pausedAt = null;
    current.accumulatedPauseSeconds = 0;
    current.state = "active";
    await current.save(session ? { session } : undefined);
    ticket.slaInstanceId = current._id;
    return current;
  }

  if (current) {
    current.state = "completed";
    await current.save(session ? { session } : undefined);
  }
  const replacement = await createTicketSla(
    ticket._id,
    ticket.institutionId,
    policy,
    now,
    session,
  );
  ticket.slaInstanceId = replacement._id;
  return replacement;
}

function updateInstanceState(instance: SlaInstance): void {
  if (instance.pausedAt) {
    instance.state = "paused";
  } else if (instance.response.state !== "pending" && instance.resolution.state !== "pending") {
    instance.state = "completed";
  } else {
    instance.state = "active";
  }
}

function markBreached(metric: MetricInput, now: Date): boolean {
  if (metric.state !== "pending" || metric.dueAt > now) return false;
  metric.state = "breached";
  metric.breachedAt = now;
  return true;
}

export async function recordSlaBreachAlerts(input: {
  ticket: Ticket;
  instance: SlaInstance;
  target: SlaTarget;
  now: Date;
  session?: ClientSession;
}): Promise<void> {
  const metric = input.instance[input.target];
  if (!metric.breachedAt) return;
  const dedupeKey = `sla:${input.instance._id.toString()}:${input.target}:breached`;
  await AuditEventModel.updateOne(
    { institutionId: input.ticket.institutionId, dedupeKey },
    {
      $setOnInsert: {
        institutionId: input.ticket.institutionId,
        actorId: null,
        actorRole: null,
        entityType: "SlaInstance",
        entityId: input.instance._id,
        action: "sla.breached",
        reason: "SLA deadline passed.",
        after: {
          ticketNumber: input.ticket.ticketNumber,
          priority: input.ticket.priority,
          target: input.target,
          breachedAt: metric.breachedAt,
        },
        dedupeKey,
      },
    },
    { upsert: true, ...(input.session ? { session: input.session } : {}) },
  );
  await slaBreached({
    ticket: input.ticket,
    target: input.target,
    session: input.session,
  });
  const notifiedAtPath = `${input.target}.breachNotifiedAt`;
  const updated = await SlaInstanceModel.findOneAndUpdate(
    { _id: input.instance._id, [notifiedAtPath]: null },
    { $set: { [notifiedAtPath]: input.now } },
    { returnDocument: "after", ...(input.session ? { session: input.session } : {}) },
  );
  if (
    updated &&
    updated.state !== "paused" &&
    updated.response.state !== "pending" &&
    updated.resolution.state !== "pending"
  ) {
    await SlaInstanceModel.updateOne(
      { _id: updated._id, state: { $ne: "paused" } },
      { $set: { state: "completed" } },
      input.session ? { session: input.session } : {},
    );
  }
}

export async function applyTicketSlaTransition(input: {
  ticket: Ticket;
  fromStatus: Ticket["status"];
  fromWaitingOn: Ticket["waitingOn"];
  toStatus: Ticket["status"];
  toWaitingOn: Ticket["waitingOn"];
  now: Date;
  session?: ClientSession;
}): Promise<void> {
  if (!input.ticket.slaInstanceId) return;
  const instance = await sessionQuery(
    SlaInstanceModel.findOne({
      _id: input.ticket.slaInstanceId,
      institutionId: input.ticket.institutionId,
    }),
    input.session,
  );
  if (!instance) return;

  const newlyBreached = new Set<SlaTarget>();
  const pausedAt = instance.pausedAt;
  const wasPausedOnRequester =
    input.fromStatus === "waiting" &&
    input.fromWaitingOn === "requester" &&
    instance.policySnapshot.pauseWhenWaitingOnRequester &&
    pausedAt;
  if (wasPausedOnRequester && pausedAt) {
    const pauseMilliseconds = Math.max(0, input.now.getTime() - pausedAt.getTime());
    const pauseSeconds = Math.ceil(pauseMilliseconds / 1000);
    for (const metric of [instance.response, instance.resolution]) {
      if (metric.state === "pending") {
        metric.dueAt = new Date(metric.dueAt.getTime() + pauseMilliseconds);
      }
    }
    instance.accumulatedPauseSeconds += pauseSeconds;
    instance.pausedAt = null;
  }

  const isReopening =
    (input.fromStatus === "resolved" || input.fromStatus === "closed") &&
    input.toStatus !== "closed" &&
    instance.resolvedAt !== null;
  if (isReopening) {
    const resolvedMilliseconds = Math.max(0, input.now.getTime() - instance.resolvedAt!.getTime());
    if (instance.resolution.state === "met") {
      instance.resolution.dueAt = new Date(
        instance.resolution.dueAt.getTime() + resolvedMilliseconds,
      );
      instance.resolution.state = "pending";
      instance.resolution.metAt = null;
      instance.resolution.breachedAt = null;
      instance.resolution.alertMarkers = [];
      instance.resolution.atRiskNotifiedAt = null;
      instance.resolution.breachNotifiedAt = null;
    }
    instance.resolvedAt = null;
  }

  if (
    input.toStatus === "waiting" &&
    input.toWaitingOn === "requester" &&
    instance.policySnapshot.pauseWhenWaitingOnRequester
  ) {
    if (markBreached(instance.response, input.now)) newlyBreached.add("response");
    if (markBreached(instance.resolution, input.now)) newlyBreached.add("resolution");
    instance.pausedAt = input.now;
  } else {
    if (markBreached(instance.response, input.now)) newlyBreached.add("response");
    if (markBreached(instance.resolution, input.now)) newlyBreached.add("resolution");
  }

  if (input.toStatus === "resolved") {
    if (instance.resolution.state === "pending") {
      if (instance.resolution.dueAt > input.now) {
        instance.resolution.state = "met";
        instance.resolution.metAt = input.now;
      } else {
        instance.resolution.state = "breached";
        instance.resolution.breachedAt = input.now;
        newlyBreached.add("resolution");
      }
    }
    instance.resolvedAt = input.now;
  } else if (input.toStatus === "closed" && instance.response.state === "pending") {
    instance.response.state = "breached";
    instance.response.breachedAt = input.now;
    newlyBreached.add("response");
  }

  updateInstanceState(instance);
  await instance.save(input.session ? { session: input.session } : undefined);
  for (const target of newlyBreached) {
    await recordSlaBreachAlerts({
      ticket: input.ticket,
      instance,
      target,
      now: input.now,
      session: input.session,
    });
  }
}

export async function recordFirstPublicAgentReply(input: {
  ticket: Ticket;
  now: Date;
  session?: ClientSession;
}): Promise<void> {
  if (!input.ticket.slaInstanceId) return;
  const instance = await sessionQuery(
    SlaInstanceModel.findOne({
      _id: input.ticket.slaInstanceId,
      institutionId: input.ticket.institutionId,
    }),
    input.session,
  );
  if (!instance || instance.firstPublicAgentReplyAt) return;

  instance.firstPublicAgentReplyAt = input.now;
  const newlyBreached = new Set<SlaTarget>();
  if (instance.response.state === "pending") {
    if (instance.pausedAt || instance.response.dueAt > input.now) {
      instance.response.state = "met";
      instance.response.metAt = input.now;
    } else {
      instance.response.state = "breached";
      instance.response.breachedAt = input.now;
      newlyBreached.add("response");
    }
  }
  updateInstanceState(instance);
  await instance.save(input.session ? { session: input.session } : undefined);
  for (const target of newlyBreached) {
    await recordSlaBreachAlerts({
      ticket: input.ticket,
      instance,
      target,
      now: input.now,
      session: input.session,
    });
  }
}

function metricSummary(
  metric: SlaInstance["response"],
  isPaused: boolean,
  now: Date,
) {
  return {
    dueAt: metric.dueAt.toISOString(),
    state: metric.state,
    breached: metric.state === "breached",
    timeRemainingSeconds:
      metric.state === "pending" && !isPaused
        ? Math.floor((metric.dueAt.getTime() - now.getTime()) / 1000)
        : null,
  };
}

export function toSlaSummary(instance: SlaInstance | null): SlaSummary | null {
  if (!instance) return null;
  const now = new Date();
  return {
    state: instance.state,
    response: metricSummary(instance.response, instance.state === "paused", now),
    resolution: metricSummary(instance.resolution, instance.state === "paused", now),
  };
}
