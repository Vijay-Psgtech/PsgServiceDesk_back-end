import type { ClientSession, Types } from "mongoose";
import {
  NotificationModel,
  UserModel,
  type Ticket,
} from "../models/index.js";

export type SlaTarget = "response" | "resolution";
export type SlaAlertType = "at_risk" | "breached";

async function getRecipients(
  ticket: Ticket,
  alertType: SlaAlertType,
  session?: ClientSession,
): Promise<Types.ObjectId[]> {
  let recipientQuery;
  if (alertType === "at_risk") {
    recipientQuery = ticket.assigneeId
      ? UserModel.find({
          institutionId: ticket.institutionId,
          isActive: true,
          role: "agent",
          _id: ticket.assigneeId,
        })
      : UserModel.find({
          institutionId: ticket.institutionId,
          isActive: true,
          role: "agent",
        });
  } else if (ticket.assigneeId) {
    recipientQuery = UserModel.find({
      institutionId: ticket.institutionId,
      isActive: true,
      $or: [{ role: "admin" }, { _id: ticket.assigneeId, role: "agent" }],
    });
  } else {
    recipientQuery = UserModel.find({
      institutionId: ticket.institutionId,
      isActive: true,
      role: "admin",
    });
  }
  if (session) recipientQuery.session(session);
  const recipients = await recipientQuery.select("_id").lean();
  return [...new Map(recipients.map((recipient) => [recipient._id.toString(), recipient._id])).values()];
}

async function createSlaAlert(input: {
  ticket: Ticket;
  target: SlaTarget;
  alertType: SlaAlertType;
  dedupeKey: string;
  session?: ClientSession;
}): Promise<void> {
  const recipientIds = await getRecipients(input.ticket, input.alertType, input.session);
  if (recipientIds.length === 0) return;

  const title = input.alertType === "at_risk" ? "SLA at risk" : "SLA breached";
  const body =
    input.alertType === "at_risk"
      ? `${input.ticket.ticketNumber} (${input.ticket.priority}) is at risk for its ${input.target} SLA.`
      : `${input.ticket.ticketNumber} (${input.ticket.priority}) breached its ${input.target} SLA.`;
  await NotificationModel.bulkWrite(
    recipientIds.map((recipientId) => ({
      updateOne: {
        filter: {
          institutionId: input.ticket.institutionId,
          dedupeKey: `${input.dedupeKey}:${recipientId.toString()}`,
        },
        update: {
          $setOnInsert: {
            institutionId: input.ticket.institutionId,
            recipientId,
            ticketId: input.ticket._id,
            eventType: input.alertType === "at_risk" ? "sla.at_risk" : "sla.breached",
            title,
            body,
            dedupeKey: `${input.dedupeKey}:${recipientId.toString()}`,
            pushState: "not_requested",
          },
        },
        upsert: true,
      },
    })),
    input.session ? { session: input.session } : {},
  );
}

export function slaAtRisk(input: {
  ticket: Ticket;
  target: SlaTarget;
  session?: ClientSession;
}): Promise<void> {
  return createSlaAlert({
    ticket: input.ticket,
    target: input.target,
    alertType: "at_risk",
    dedupeKey: `sla:${input.ticket.slaInstanceId?.toString()}:${input.target}:at-risk`,
    session: input.session,
  });
}

export function slaBreached(input: {
  ticket: Ticket;
  target: SlaTarget;
  session?: ClientSession;
}): Promise<void> {
  return createSlaAlert({
    ticket: input.ticket,
    target: input.target,
    alertType: "breached",
    dedupeKey: `sla:${input.ticket.slaInstanceId?.toString()}:${input.target}:breached`,
    session: input.session,
  });
}
