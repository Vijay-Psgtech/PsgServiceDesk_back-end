import { performance } from "node:perf_hooks";
import { Types, type ClientSession, type PipelineStage } from "mongoose";
import {
  agentCommentListItemSchema,
  agentTicketDetailSchema,
  canTransition,
  requesterCommentListItemSchema,
  requesterTicketDetailSchema,
  ticketListItemSchema,
  ticketStatusTransitionRequestSchema,
  type AgentTicketDetail,
  type AgentCommentListItem,
  type CommentCreateRequest,
  type RequesterCommentListItem,
  type RequesterTicketDetail,
  type TicketAssignRequest,
  type TicketCreateRequest,
  type TicketListItem,
  type TicketListQuery,
  type TicketStatusTransitionRequest,
  type TicketUpdateRequest,
  type UserPublicProfile,
} from "@servicedesk/shared";
import {
  AttachmentModel,
  AuditEventModel,
  CategoryModel,
  CommentModel,
  NotificationModel,
  SlaInstanceModel,
  TenantSettingsModel,
  TicketModel,
  UserModel,
  createTicketWithNumber,
  type Category,
  type Ticket,
} from "../models/index.js";
import { BadRequest, Conflict, Forbidden, NotFound, UnprocessableEntity } from "../lib/app-error.js";
import { paginationQuerySchema } from "@servicedesk/shared";
import type { AuthenticatedUser } from "../types/authenticated-user.js";
import { config } from "../config/api-config.js";
import { logger } from "../lib/logger.js";
import { withMongooseTransaction } from "./mongoose-transaction.service.js";
import {
  applyTicketSlaTransition,
  createTicketSla,
  findApplicableSlaPolicy,
  recordFirstPublicAgentReply,
  recomputeTicketSla,
  toSlaSummary,
} from "./ticket-sla.service.js";

type TicketDocument = InstanceType<typeof TicketModel>;
type SystemTicketActor = { type: "system"; institutionId: string };
type TicketActor = AuthenticatedUser | SystemTicketActor;
type UserSummary = {
  _id: Types.ObjectId;
  fullName: string;
  role: UserPublicProfile["role"];
};

interface TicketListResult {
  items: TicketListItem[];
  page: number;
  limit: number;
  totalItems: number;
}

interface CommentListResult {
  items: (AgentCommentListItem | RequesterCommentListItem)[];
  page: number;
  limit: number;
  totalItems: number;
}

function objectId(value: string): Types.ObjectId {
  return new Types.ObjectId(value);
}

function actorId(actor: AuthenticatedUser): Types.ObjectId {
  return objectId(actor.id);
}

function isSystemActor(actor: TicketActor): actor is SystemTicketActor {
  return "type" in actor && actor.type === "system";
}

function actorRole(actor: TicketActor): "requester" | "agent" | "admin" {
  return isSystemActor(actor) ? "admin" : actor.role;
}

function profile(user: UserSummary): UserPublicProfile {
  return {
    id: user._id.toString(),
    fullName: user.fullName,
    role: user.role,
    departmentName: null,
  };
}

async function findTicketForActor(
  actor: AuthenticatedUser,
  ticketId: string,
  session?: ClientSession,
): Promise<TicketDocument> {
  const filter = {
    _id: ticketId,
    institutionId: actor.institutionId,
    ...(actor.role === "requester" ? { requesterId: actorId(actor) } : {}),
  };
  let query = TicketModel.findOne(filter);
  if (session) query = query.session(session);
  const ticket = await query;
  if (!ticket) throw new NotFound("Ticket not found.");
  return ticket;
}

async function getTenantSettings(institutionId: string, session?: ClientSession) {
  const query = TenantSettingsModel.findOneAndUpdate(
    { institutionId },
    {
      $setOnInsert: {
        institutionId,
        requesterReopenWindowSeconds: 7 * 24 * 60 * 60,
        resolvedAutoCloseAfterSeconds: config.TICKET_AUTO_CLOSE_DAYS * 24 * 60 * 60,
      },
    },
    { upsert: true, returnDocument: "after", ...(session ? { session } : {}) },
  );
  const settings = await query;
  if (!settings) throw new Error("Tenant settings could not be initialized.");
  return settings;
}

async function writeAudit(input: {
  actor: TicketActor;
  entityType: "Ticket" | "Comment";
  entityId: Types.ObjectId;
  action: string;
  requestId?: string;
  reason?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  session?: ClientSession;
}): Promise<void> {
  await AuditEventModel.create(
    [
      {
        institutionId: input.actor.institutionId,
        actorId: isSystemActor(input.actor) ? null : actorId(input.actor),
        actorRole: isSystemActor(input.actor) ? null : input.actor.role,
        entityType: input.entityType,
        entityId: input.entityId,
        action: input.action,
        reason: input.reason,
        before: input.before,
        after: input.after,
        requestId: input.requestId,
      },
    ],
    input.session ? { session: input.session } : {},
  );
}

async function createNotifications(input: {
  ticket: Ticket;
  actorId?: Types.ObjectId;
  recipientIds: (Types.ObjectId | null | undefined)[];
  eventType:
    | "ticket.created"
    | "ticket.assigned"
    | "ticket.status_changed"
    | "ticket.public_comment"
    | "ticket.resolved"
    | "ticket.closed"
    | "sla.breached";
  title: string;
  body: string;
  session?: ClientSession;
}): Promise<void> {
  const recipients = new Set(
    input.recipientIds
      .filter((id): id is Types.ObjectId => Boolean(id))
      .filter((id) => !input.actorId || !id.equals(input.actorId))
      .map((id) => id.toString()),
  );
  if (recipients.size === 0) return;

  await NotificationModel.create(
    [...recipients].map((recipientId) => ({
      institutionId: input.ticket.institutionId,
      recipientId: objectId(recipientId),
      ticketId: input.ticket._id,
      eventType: input.eventType,
      title: input.title,
      body: input.body,
      pushState: "pending" as const,
    })),
    input.session ? { session: input.session } : {},
  );
}

async function ticketRefs(tickets: readonly Ticket[], institutionId: string) {
  const categoryIds = [...new Set(tickets.map((ticket) => ticket.categoryId.toString()))].map(
    objectId,
  );
  const userIds = [
    ...new Set(
      tickets.flatMap((ticket) => [
        ticket.requesterId.toString(),
        ...(ticket.assigneeId ? [ticket.assigneeId.toString()] : []),
      ]),
    ),
  ].map(objectId);
  const [categories, users] = await Promise.all([
    CategoryModel.find({ institutionId, _id: { $in: categoryIds } }).lean(),
    UserModel.find({ institutionId, _id: { $in: userIds } })
      .select("fullName role")
      .lean(),
  ]);
  return {
    categories: new Map(categories.map((category) => [category._id.toString(), category])),
    users: new Map(users.map((user) => [user._id.toString(), user as UserSummary])),
  };
}

function mapTicketListItem(
  ticket: Ticket,
  refs: Awaited<ReturnType<typeof ticketRefs>>,
): TicketListItem {
  const category = refs.categories.get(ticket.categoryId.toString());
  const requester = refs.users.get(ticket.requesterId.toString());
  const assignee = ticket.assigneeId ? refs.users.get(ticket.assigneeId.toString()) : null;
  if (!category || !requester || (ticket.assigneeId && !assignee)) {
    throw new Conflict("Ticket references are incomplete.");
  }
  return ticketListItemSchema.parse({
    id: ticket._id.toString(),
    ticketNumber: ticket.ticketNumber,
    title: ticket.title,
    status: ticket.status,
    priority: ticket.priority,
    category: {
      id: category._id.toString(),
      name: category.name,
      description: category.description ?? null,
    },
    requesterName: requester.fullName,
    assigneeName: assignee?.fullName ?? null,
    createdAt: ticket.createdAt.toISOString(),
    updatedAt: ticket.updatedAt.toISOString(),
  });
}

function buildTicketFilter(actor: AuthenticatedUser, query: TicketListQuery) {
  const filter: Record<string, unknown> = { institutionId: actor.institutionId };
  if (actor.role === "requester") {
    filter.requesterId = actorId(actor);
    if (query.mine || query.unassigned) {
      throw new BadRequest("Queue filters are only available to agents and administrators.");
    }
    if (query.requesterId && query.requesterId !== actor.id) {
      throw new Forbidden("Requesters can filter only their own tickets.");
    }
  } else if (query.mine) {
    filter.assigneeId = actorId(actor);
  } else if (query.unassigned) {
    filter.assigneeId = null;
  }
  if (query.status) filter.status = query.status;
  if (query.priority) filter.priority = query.priority;
  if (query.categoryId) filter.categoryId = objectId(query.categoryId);
  if (query.assigneeId && !query.mine && !query.unassigned) {
    filter.assigneeId = objectId(query.assigneeId);
  }
  if (query.requesterId && actor.role !== "requester") {
    filter.requesterId = objectId(query.requesterId);
  }
  if (query.createdFrom || query.createdTo) {
    const createdAt: Record<string, Date> = {};
    if (query.createdFrom) createdAt.$gte = new Date(query.createdFrom);
    if (query.createdTo) createdAt.$lte = new Date(query.createdTo);
    filter.createdAt = createdAt;
  }
  if (query.search) filter.$text = { $search: query.search };
  return filter;
}

function ticketListPipeline(
  filter: Record<string, unknown>,
  query: TicketListQuery,
  institutionId: string,
): PipelineStage[] {
  const pipeline: PipelineStage[] = [{ $match: filter }];
  if (query.sort === "priority_desc") {
    pipeline.push({
      $addFields: {
        _priorityRank: {
          $switch: {
            branches: [
              { case: { $eq: ["$priority", "critical"] }, then: 4 },
              { case: { $eq: ["$priority", "high"] }, then: 3 },
              { case: { $eq: ["$priority", "medium"] }, then: 2 },
            ],
            default: 1,
          },
        },
      },
    });
    pipeline.push({ $sort: { _priorityRank: -1, createdAt: -1 } });
    pipeline.push({ $project: { _priorityRank: 0 } });
  } else if (query.sort === "slaDueAt_asc") {
    pipeline.push({
      $lookup: {
        from: SlaInstanceModel.collection.name,
        let: { slaId: "$slaInstanceId" },
        pipeline: [
          {
            $match: {
              institutionId,
              $expr: { $eq: ["$_id", "$$slaId"] },
            },
          },
          {
            $project: {
              responseDueAt: {
                $cond: [{ $eq: ["$response.state", "pending"] }, "$response.dueAt", null],
              },
              resolutionDueAt: {
                $cond: [{ $eq: ["$resolution.state", "pending"] }, "$resolution.dueAt", null],
              },
            },
          },
        ],
        as: "_sla",
      },
    });
    pipeline.push({
      $addFields: {
        _slaDueAt: {
          $min: [
            { $arrayElemAt: ["$_sla.responseDueAt", 0] },
            { $arrayElemAt: ["$_sla.resolutionDueAt", 0] },
          ],
        },
      },
    });
    pipeline.push({ $sort: { _slaDueAt: 1, createdAt: -1 } });
    pipeline.push({ $project: { _sla: 0, _slaDueAt: 0 } });
  } else {
    const sort: Record<string, 1 | -1> =
      query.sort === "createdAt_asc"
        ? { createdAt: 1 }
        : query.sort === "updatedAt_desc"
          ? { updatedAt: -1 }
          : { createdAt: -1 };
    pipeline.push({ $sort: sort });
  }
  pipeline.push({ $skip: (query.page - 1) * query.limit }, { $limit: query.limit });
  return pipeline;
}

export async function listTickets(
  actor: AuthenticatedUser,
  query: TicketListQuery,
): Promise<TicketListResult> {
  const filter = buildTicketFilter(actor, query);
  const [totalItems, tickets] = await Promise.all([
    TicketModel.countDocuments(filter),
    TicketModel.aggregate<Ticket>(
      ticketListPipeline(filter, query, actor.institutionId),
    ).exec(),
  ]);
  const refs = await ticketRefs(tickets, actor.institutionId);
  return {
    items: tickets.map((ticket) => mapTicketListItem(ticket, refs)),
    page: query.page,
    limit: query.limit,
    totalItems,
  };
}

async function buildTicketDetail(
  actor: AuthenticatedUser,
  ticket: TicketDocument,
): Promise<RequesterTicketDetail | AgentTicketDetail> {
  const isRequester = actor.role === "requester";
  const [category, users, sla, comments, attachments] = await Promise.all([
    CategoryModel.findOne({ _id: ticket.categoryId, institutionId: actor.institutionId }).lean(),
    UserModel.find({
      institutionId: actor.institutionId,
      _id: { $in: [ticket.requesterId, ...(ticket.assigneeId ? [ticket.assigneeId] : [])] },
    })
      .select("fullName role")
      .lean(),
    ticket.slaInstanceId
      ? SlaInstanceModel.findOne({
          _id: ticket.slaInstanceId,
          institutionId: actor.institutionId,
        })
      : null,
    CommentModel.find({
      institutionId: actor.institutionId,
      ticketId: ticket._id,
      ...(isRequester ? { visibility: "public" } : {}),
    })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
    AttachmentModel.find({
      institutionId: actor.institutionId,
      ticketId: ticket._id,
      ...(isRequester ? { visibility: "public" } : {}),
    })
      .sort({ createdAt: 1 })
      .lean(),
  ]);
  if (!category) throw new Conflict("Ticket category is missing.");
  if (attachments.length > 0) {
    throw new Conflict("Attachment download is not configured for this API.");
  }

  const userMap = new Map(users.map((user) => [user._id.toString(), user as UserSummary]));
  const requester = userMap.get(ticket.requesterId.toString());
  const assignee = ticket.assigneeId ? userMap.get(ticket.assigneeId.toString()) : null;
  if (!requester || (ticket.assigneeId && !assignee)) {
    throw new Conflict("Ticket user references are incomplete.");
  }

  const commentAuthorIds = [...new Set(comments.map((comment) => comment.authorId.toString()))].map(
    objectId,
  );
  const commentAuthors = await UserModel.find({
    institutionId: actor.institutionId,
    _id: { $in: commentAuthorIds },
  })
    .select("fullName role")
    .lean();
  const authorMap = new Map(
    commentAuthors.map((user) => [user._id.toString(), user as UserSummary]),
  );
  const mappedComments = comments.reverse().map((comment) => {
    const author = authorMap.get(comment.authorId.toString());
    if (!author) throw new Conflict("Comment author is missing.");
    const item = {
      id: comment._id.toString(),
      body: comment.body,
      visibility: comment.visibility,
      author: profile(author),
      createdAt: comment.createdAt.toISOString(),
    };
    return isRequester
      ? requesterCommentListItemSchema.parse(item)
      : agentCommentListItemSchema.parse(item);
  });

  const detailBase = {
    id: ticket._id.toString(),
    ticketNumber: ticket.ticketNumber,
    title: ticket.title,
    description: ticket.description,
    status: ticket.status,
    priority: ticket.priority,
    category: {
      id: category._id.toString(),
      name: category.name,
      description: category.description ?? null,
    },
    requester: profile(requester),
    assignee: assignee ? profile(assignee) : null,
    location: ticket.location ?? null,
    sla: toSlaSummary(sla),
    createdAt: ticket.createdAt.toISOString(),
    updatedAt: ticket.updatedAt.toISOString(),
    resolvedAt: ticket.resolvedAt?.toISOString() ?? null,
    closedAt: ticket.closedAt?.toISOString() ?? null,
    attachments: [],
    comments: mappedComments,
  };
  if (isRequester) return requesterTicketDetailSchema.parse(detailBase);

  const auditEvents = await AuditEventModel.find({
    institutionId: actor.institutionId,
    entityType: "Ticket",
    entityId: ticket._id,
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return agentTicketDetailSchema.parse({
    ...detailBase,
    internalAssigneeNotes: ticket.internalAssigneeNotes ?? null,
    auditEvents: auditEvents.map((event) => ({
      action: event.action,
      actorRole: event.actorRole,
      createdAt: event.createdAt.toISOString(),
    })),
  });
}

export async function getTicket(
  actor: AuthenticatedUser,
  ticketId: string,
): Promise<RequesterTicketDetail | AgentTicketDetail> {
  const ticket = await findTicketForActor(actor, ticketId);
  return buildTicketDetail(actor, ticket);
}

export async function createTicket(
  actor: AuthenticatedUser,
  input: TicketCreateRequest,
  requestId?: string,
): Promise<RequesterTicketDetail | AgentTicketDetail> {
  if (input.attachmentKeys.length > 0) {
    throw new BadRequest("Attach files after the attachment upload API is available.");
  }
  const ticketId = new Types.ObjectId();
  await withMongooseTransaction(async (session) => {
    const category = await CategoryModel.findOne({
      _id: input.categoryId,
      institutionId: actor.institutionId,
      isActive: true,
    }).session(session ?? null);
    if (!category) throw new NotFound("Active category not found.");
    const settings = await getTenantSettings(actor.institutionId, session);
    let linkedFromTicketId: Types.ObjectId | null = null;
    if (input.linkedTicketId) {
      const linkedTicket = await TicketModel.findOne({
        _id: input.linkedTicketId,
        institutionId: actor.institutionId,
        requesterId: actorId(actor),
      }).session(session ?? null);
      if (!linkedTicket) throw new NotFound("Linked ticket not found.");
      if (linkedTicket.status !== "resolved" && linkedTicket.status !== "closed") {
        throw new UnprocessableEntity("Only a resolved or closed ticket can be linked.");
      }
      const reopenDeadline =
        linkedTicket.reopenUntil ??
        (linkedTicket.resolvedAt
          ? new Date(
              linkedTicket.resolvedAt.getTime() +
                settings.requesterReopenWindowSeconds * 1000,
            )
          : null);
      if (reopenDeadline && reopenDeadline >= new Date()) {
        throw new UnprocessableEntity(
          "This ticket is still within its reopen window. Reopen it instead of creating a linked ticket.",
        );
      }
      linkedFromTicketId = linkedTicket._id;
    }

    const policy = await findApplicableSlaPolicy(
      actor.institutionId,
      input.priority,
      category,
      session,
    );
    const now = new Date();
    const ticket = await createTicketWithNumber(
      {
        _id: ticketId,
        institutionId: actor.institutionId,
        requesterId: actorId(actor),
        assigneeId: null,
        departmentId: category.defaultDepartmentId ??
          (actor.departmentId ? objectId(actor.departmentId) : null),
        categoryId: category._id,
        title: input.title,
        description: input.description,
        priority: input.priority,
        status: "open",
        waitingOn: null,
        statusHistory: [
          { to: "open", actorId: actorId(actor), actorType: "user", at: now },
        ],
        linkedFromTicketId,
        resolvedAt: null,
        closedAt: null,
        reopenUntil: null,
        autoCloseAt: null,
        reopenedCount: 0,
        internalAssigneeNotes: null,
        location: input.location,
      },
      session,
    );
    const createdSla = await createTicketSla(
      ticket._id,
      actor.institutionId,
      policy,
      now,
      session,
    );
    ticket.slaInstanceId = createdSla._id;
    await ticket.save(session ? { session } : undefined);
    await writeAudit({
      actor,
      entityType: "Ticket",
      entityId: ticket._id,
      action: "ticket.created",
      requestId,
      after: {
        ticketNumber: ticket.ticketNumber,
        status: ticket.status,
        priority: ticket.priority,
        categoryId: ticket.categoryId.toString(),
      },
      session,
    });
    await createNotifications({
      ticket,
      actorId: actorId(actor),
      recipientIds: [ticket.requesterId],
      eventType: "ticket.created",
      title: "Ticket created",
      body: `Your ticket ${ticket.ticketNumber} has been created.`,
      session,
    });
    return ticket._id.toString();
  });
  return getTicket(actor, ticketId.toString());
}

export async function updateTicket(
  actor: AuthenticatedUser,
  ticketId: string,
  input: TicketUpdateRequest,
  requestId?: string,
): Promise<RequesterTicketDetail | AgentTicketDetail> {
  await withMongooseTransaction(async (session) => {
    const ticket = await findTicketForActor(actor, ticketId, session);
    if (actor.role === "requester" && ticket.status !== "open") {
      throw new Forbidden("Requesters can edit only open tickets.");
    }
    if (actor.role === "requester" && input.priority !== undefined) {
      throw new Forbidden("Only agents and administrators can change ticket priority.");
    }

    const before = {
      categoryId: ticket.categoryId.toString(),
      priority: ticket.priority,
    };
    let updatedCategory: Category | null = null;
    if (input.categoryId) {
      updatedCategory = await CategoryModel.findOne({
        _id: input.categoryId,
        institutionId: actor.institutionId,
        isActive: true,
      }).session(session ?? null);
      if (!updatedCategory) throw new NotFound("Active category not found.");
    }
    const priority = input.priority ?? ticket.priority;
    const category =
      updatedCategory ??
      (await CategoryModel.findOne({
        _id: ticket.categoryId,
        institutionId: actor.institutionId,
      }).session(session ?? null));
    if (!category) throw new Conflict("Ticket category is missing.");

    if (input.title !== undefined) ticket.title = input.title;
    if (input.description !== undefined) ticket.description = input.description;
    if (input.location !== undefined) ticket.location = input.location ?? undefined;
    if (updatedCategory) {
      ticket.categoryId = updatedCategory._id;
      if (updatedCategory.defaultDepartmentId) {
        ticket.departmentId = updatedCategory.defaultDepartmentId;
      }
    }
    ticket.priority = priority;

    if (input.priority !== undefined && input.priority !== before.priority) {
      const policy = await findApplicableSlaPolicy(
        actor.institutionId,
        priority,
        category,
        session,
      );
      await recomputeTicketSla(ticket, policy, new Date(), session);
    } else if (updatedCategory && updatedCategory._id.toString() !== before.categoryId) {
      const policy = await findApplicableSlaPolicy(
        actor.institutionId,
        priority,
        category,
        session,
      );
      await recomputeTicketSla(ticket, policy, new Date(), session);
    }

    await ticket.save(session ? { session } : undefined);
    await writeAudit({
      actor,
      entityType: "Ticket",
      entityId: ticket._id,
      action: "ticket.updated",
      requestId,
      before,
      after: {
        fields: Object.keys(input),
        categoryId: ticket.categoryId.toString(),
        priority: ticket.priority,
      },
      session,
    });
    return ticket._id.toString();
  });
  return getTicket(actor, ticketId);
}

async function transitionTicketInSession(input: {
  actor: TicketActor;
  ticket: TicketDocument;
  transition: TicketStatusTransitionRequest;
  now?: Date;
  requestId?: string;
  session?: ClientSession;
}): Promise<TicketDocument | null> {
  const { actor, transition, session } = input;
  const role = actorRole(actor);
  const systemActor = isSystemActor(actor);
  let ticket = input.ticket;
  const fromStatus = ticket.status;
  const fromWaitingOn = ticket.waitingOn;
  const now = input.now ?? new Date();
  if (
    systemActor &&
    (fromStatus !== "resolved" ||
      transition.targetStatus !== "closed" ||
      !ticket.autoCloseAt ||
      ticket.autoCloseAt > now)
  ) {
    throw new UnprocessableEntity("System transitions are reserved for due resolved-ticket auto-close.");
  }
  if (!canTransition(role, fromStatus, transition.targetStatus)) {
    throw new UnprocessableEntity(
      `The ${role} role cannot transition a ${fromStatus} ticket to ${transition.targetStatus}.`,
    );
  }
  if (
    !systemActor &&
    role === "admin" &&
    ((fromStatus === "resolved" && transition.targetStatus === "closed") ||
      (fromStatus === "closed" && transition.targetStatus === "open")) &&
    !transition.reason
  ) {
    throw new UnprocessableEntity("A reason is required for this administrative transition.");
  }

  if (
    role === "requester" &&
    (fromStatus === "resolved" || fromStatus === "closed") &&
    transition.targetStatus === "open"
  ) {
    const settings = await getTenantSettings(actor.institutionId, session);
    const reopenDeadline =
      ticket.reopenUntil ??
      (ticket.resolvedAt
        ? new Date(ticket.resolvedAt.getTime() + settings.requesterReopenWindowSeconds * 1000)
        : null);
    if (!reopenDeadline || now > reopenDeadline) {
      throw new UnprocessableEntity(
        `The ${Math.floor(settings.requesterReopenWindowSeconds / 86400)}-day reopen window has passed; create a new linked ticket instead.`,
      );
    }
  }
  if (transition.targetStatus === "resolved") {
    const settings = await getTenantSettings(actor.institutionId, session);
    ticket.resolvedAt = now;
    ticket.closedAt = null;
    ticket.reopenUntil = new Date(
      now.getTime() + settings.requesterReopenWindowSeconds * 1000,
    );
    ticket.autoCloseAt = new Date(
      now.getTime() + settings.resolvedAutoCloseAfterSeconds * 1000,
    );
  } else if (transition.targetStatus === "closed") {
    ticket.closedAt = now;
    ticket.autoCloseAt = null;
  } else {
    if (fromStatus === "resolved" || fromStatus === "closed") {
      ticket.reopenedCount += 1;
      ticket.resolvedAt = null;
      ticket.closedAt = null;
      ticket.reopenUntil = null;
      ticket.autoCloseAt = null;
    }
  }

  const waitingOn = transition.targetStatus === "waiting" ? transition.waitingOn ?? null : null;
  const historyEntry = {
    from: fromStatus,
    to: transition.targetStatus,
    actorId: systemActor ? null : actorId(actor),
    actorType: systemActor ? "system" : "user",
    reason: transition.reason,
    waitingOn: waitingOn ?? undefined,
    at: now,
  } as const;
  if (systemActor) {
    const updatedTicket = await TicketModel.findOneAndUpdate(
      {
        _id: ticket._id,
        institutionId: ticket.institutionId,
        status: "resolved",
        autoCloseAt: { $lte: now },
      },
      {
        $set: { status: "closed", closedAt: now, autoCloseAt: null, waitingOn: null },
        $push: { statusHistory: historyEntry },
      },
      { returnDocument: "after", ...(session ? { session } : {}) },
    );
    if (!updatedTicket) return null;
    ticket = updatedTicket;
  } else {
    ticket.status = transition.targetStatus;
    ticket.waitingOn = waitingOn;
    ticket.statusHistory.push(historyEntry);
  }
  await applyTicketSlaTransition({
    ticket,
    fromStatus,
    fromWaitingOn,
    toStatus: transition.targetStatus,
    toWaitingOn: waitingOn,
    now,
    session,
  });
  if (!systemActor) await ticket.save(session ? { session } : undefined);
  await writeAudit({
    actor,
    entityType: "Ticket",
    entityId: ticket._id,
    action: "ticket.status_changed",
    requestId: input.requestId,
    reason: transition.reason,
    before: { status: fromStatus },
    after: { status: transition.targetStatus, waitingOn },
    session,
  });
  const eventType =
    transition.targetStatus === "assigned"
      ? "ticket.assigned"
      : transition.targetStatus === "resolved"
        ? "ticket.resolved"
        : transition.targetStatus === "closed"
          ? "ticket.closed"
          : "ticket.status_changed";
  await createNotifications({
    ticket,
    ...(systemActor ? {} : { actorId: actorId(actor) }),
    recipientIds: [ticket.requesterId, ticket.assigneeId],
    eventType,
    title: eventType === "ticket.assigned" ? "Ticket assigned" : "Ticket updated",
    body: `Ticket ${ticket.ticketNumber} is now ${transition.targetStatus.replaceAll("_", " ")}.`,
    session,
  });
  return ticket;
}

export async function transitionTicket(
  actor: AuthenticatedUser,
  ticketId: string,
  transition: TicketStatusTransitionRequest,
  requestId?: string,
): Promise<RequesterTicketDetail | AgentTicketDetail> {
  const parsedTransition = ticketStatusTransitionRequestSchema.parse(transition);
  await withMongooseTransaction(async (session) => {
    const ticket = await findTicketForActor(actor, ticketId, session);
    const updated = await transitionTicketInSession({
      actor,
      ticket,
      transition: parsedTransition,
      requestId,
      session,
    });
    if (!updated) throw new Conflict("Ticket transition was already applied.");
    return updated._id.toString();
  });
  return getTicket(actor, ticketId);
}

export interface AutoCloseSweepResult {
  scanned: number;
  autoClosed: number;
  errors: number;
  durationMs: number;
}

export async function autoCloseResolvedTickets(input: {
  now?: Date;
  batchSize?: number;
} = {}): Promise<AutoCloseSweepResult> {
  const startedAt = performance.now();
  const now = input.now ?? new Date();
  const batchSize = input.batchSize ?? config.JOB_BATCH_SIZE;
  const result: AutoCloseSweepResult = {
    scanned: 0,
    autoClosed: 0,
    errors: 0,
    durationMs: 0,
  };
  const candidates = TicketModel.find({ status: "resolved", autoCloseAt: { $lte: now } })
    .sort({ autoCloseAt: 1, _id: 1 })
    .select("_id institutionId")
    .limit(batchSize)
    .cursor({ batchSize });

  for await (const candidate of candidates) {
    result.scanned += 1;
    try {
      const closed = await withMongooseTransaction(async (session) => {
        const ticket = await TicketModel.findOne({
          _id: candidate._id,
          institutionId: candidate.institutionId,
          status: "resolved",
          autoCloseAt: { $lte: now },
        }).session(session ?? null);
        if (!ticket) return false;
        const updated = await transitionTicketInSession({
          actor: { type: "system", institutionId: candidate.institutionId },
          ticket,
          transition: {
            targetStatus: "closed",
            reason: "auto-closed after resolution window",
          },
          now,
          session,
        });
        return Boolean(updated);
      });
      if (closed) result.autoClosed += 1;
    } catch (error) {
      result.errors += 1;
      logger.error(
        { err: error, ticketId: candidate._id.toString() },
        "Ticket auto-close item failed",
      );
    }
  }
  result.durationMs = Math.round(performance.now() - startedAt);
  return result;
}

export async function assignTicket(
  actor: AuthenticatedUser,
  ticketId: string,
  input: TicketAssignRequest,
  requestId?: string,
): Promise<RequesterTicketDetail | AgentTicketDetail> {
  await withMongooseTransaction(async (session) => {
    const ticket = await findTicketForActor(actor, ticketId, session);
    const previousAssigneeId = ticket.assigneeId;
    const nextAssigneeId = input.assigneeId ? objectId(input.assigneeId) : null;
    if (nextAssigneeId && previousAssigneeId?.equals(nextAssigneeId)) {
      return ticket._id.toString();
    }
    if (!nextAssigneeId && actor.role !== "admin") {
      throw new Forbidden("Only administrators can unassign a ticket.");
    }
    if (nextAssigneeId) {
      const assignee = await UserModel.findOne({
        _id: nextAssigneeId,
        institutionId: actor.institutionId,
        role: "agent",
        isActive: true,
      }).session(session ?? null);
      if (!assignee) throw new NotFound("Active agent not found.");
    }

    ticket.assigneeId = nextAssigneeId;
    await ticket.save(session ? { session } : undefined);
    await writeAudit({
      actor,
      entityType: "Ticket",
      entityId: ticket._id,
      action: "ticket.assigned",
      requestId,
      reason: input.note,
      before: { assigneeId: previousAssigneeId?.toString() ?? null },
      after: { assigneeId: nextAssigneeId?.toString() ?? null },
      session,
    });

    if (ticket.status === "open" && nextAssigneeId) {
      await transitionTicketInSession({
        actor,
        ticket,
        transition: { targetStatus: "assigned", reason: input.note },
        requestId,
        session,
      });
    } else if (!nextAssigneeId && ticket.status !== "open") {
      await transitionTicketInSession({
        actor,
        ticket,
        transition: { targetStatus: "open", reason: input.note ?? "Ticket unassigned" },
        requestId,
        session,
      });
    } else {
      await createNotifications({
        ticket,
        actorId: actorId(actor),
        recipientIds: [ticket.requesterId, previousAssigneeId, nextAssigneeId],
        eventType: "ticket.assigned",
        title: "Ticket assignment updated",
        body: nextAssigneeId
          ? `Ticket ${ticket.ticketNumber} was assigned to an agent.`
          : `Ticket ${ticket.ticketNumber} is unassigned.`,
        session,
      });
    }
    return ticket._id.toString();
  });
  return getTicket(actor, ticketId);
}

export async function createComment(
  actor: AuthenticatedUser,
  ticketId: string,
  input: CommentCreateRequest,
  requestId?: string,
): Promise<AgentCommentListItem | RequesterCommentListItem> {
  if (actor.role === "requester" && input.visibility === "internal") {
    throw new Forbidden("Requesters can post public comments only.");
  }
  return withMongooseTransaction(async (session) => {
    const ticket = await findTicketForActor(actor, ticketId, session);
    const [comment] = await CommentModel.create(
      [
        {
          institutionId: actor.institutionId,
          ticketId: ticket._id,
          authorId: actorId(actor),
          body: input.body,
          visibility: input.visibility,
        },
      ],
      session ? { session } : {},
    );
    if (!comment) throw new Error("Comment creation returned no document.");
    await writeAudit({
      actor,
      entityType: "Comment",
      entityId: comment._id,
      action: "ticket.comment_created",
      requestId,
      after: { ticketId: ticket._id.toString(), visibility: comment.visibility },
      session,
    });

    if (comment.visibility === "public") {
      if (actor.role === "agent" || actor.role === "admin") {
        await recordFirstPublicAgentReply({ ticket, now: new Date(), session });
      }
      await createNotifications({
        ticket,
        actorId: actorId(actor),
        recipientIds: [ticket.requesterId, ticket.assigneeId],
        eventType: "ticket.public_comment",
        title: "New public reply",
        body: `A new public reply was added to ticket ${ticket.ticketNumber}.`,
        session,
      });
    }

    const author = await UserModel.findOne({
      _id: actorId(actor),
      institutionId: actor.institutionId,
    })
      .select("fullName role")
      .lean();
    if (!author) throw new Conflict("Comment author is missing.");
    const item = {
      id: comment._id.toString(),
      body: comment.body,
      visibility: comment.visibility,
      author: profile(author as UserSummary),
      createdAt: comment.createdAt.toISOString(),
    };
    return actor.role === "requester"
      ? requesterCommentListItemSchema.parse(item)
      : agentCommentListItemSchema.parse(item);
  });
}

export async function listComments(
  actor: AuthenticatedUser,
  ticketId: string,
  queryInput: unknown,
): Promise<CommentListResult> {
  const { page, limit } = paginationQuerySchema.parse(queryInput);
  const ticket = await findTicketForActor(actor, ticketId);
  const filter = {
    institutionId: actor.institutionId,
    ticketId: ticket._id,
    ...(actor.role === "requester" ? { visibility: "public" as const } : {}),
  };
  const [totalItems, comments] = await Promise.all([
    CommentModel.countDocuments(filter),
    CommentModel.find(filter)
      .sort({ createdAt: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
  ]);
  const authors = await UserModel.find({
    institutionId: actor.institutionId,
    _id: { $in: [...new Set(comments.map((comment) => comment.authorId.toString()))].map(objectId) },
  })
    .select("fullName role")
    .lean();
  const authorMap = new Map(authors.map((author) => [author._id.toString(), author as UserSummary]));
  const items = comments.map((comment) => {
    const author = authorMap.get(comment.authorId.toString());
    if (!author) throw new Conflict("Comment author is missing.");
    const item = {
      id: comment._id.toString(),
      body: comment.body,
      visibility: comment.visibility,
      author: profile(author),
      createdAt: comment.createdAt.toISOString(),
    };
    return actor.role === "requester"
      ? requesterCommentListItemSchema.parse(item)
      : agentCommentListItemSchema.parse(item);
  });
  return { items, page, limit, totalItems };
}
