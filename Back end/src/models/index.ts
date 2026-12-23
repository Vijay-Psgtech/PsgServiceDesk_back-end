import {
  Schema,
  Types,
  model,
  models,
  type Model,
  type ClientSession,
  type InferSchemaType,
} from "mongoose";
import {
  commentVisibilities,
  ticketPriorities,
  ticketStatuses,
  type TicketStatus,
  userRoles,
} from "@servicedesk/shared";

export {
  commentVisibilities,
  ticketPriorities,
  ticketStatuses,
  userRoles,
} from "@servicedesk/shared";

/*
 * Storage choices:
 * - Tickets reference users/departments/categories and embed statusHistory for fast detail reads;
 *   the append-only AuditEvent collection remains the authoritative audit trail.
 * - Comments and attachment metadata are separate collections to keep ticket documents
 *   smaller and support visibility-filtered reads; attachment bytes live in object storage.
 * - SLA policySnapshot is embedded in SlaInstance so later policy edits do not rewrite history.
 * - Notifications, audit events, refresh tokens, and push tokens are separate collections
 *   for recipient queries, append-only auditing, expiry, and device lifecycle management.
 * - Status-transition authorization is enforced by the ticket service, not by schema enums.
 */
const tenantIdPath = {
  type: String,
  required: true,
  trim: true,
  minlength: 2,
  maxlength: 64,
  match: /^[a-z0-9][a-z0-9-]*$/,
} as const;

const schemaOptions = {
  typeKey: "type" as const,
  id: true,
  _id: true,
  discriminatorKey: "__t",
  timestamps: true,
  strict: "throw" as const,
  versionKey: false,
};

const statusHistorySchema = new Schema(
  {
    from: { type: String, enum: ticketStatuses },
    to: { type: String, enum: ticketStatuses, required: true },
    actorId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    actorType: { type: String, enum: ["user", "system"], default: "user", required: true },
    reason: { type: String, trim: true, maxlength: 500 },
    waitingOn: {
      type: String,
      enum: ["requester", "internal", "third_party"],
    },
    at: { type: Date, required: true, default: Date.now },
  },
  { _id: false, strict: "throw" },
);

const userSchema = new Schema(
  {
    institutionId: tenantIdPath,
    fullName: { type: String, required: true, trim: true, minlength: 1, maxlength: 120 },
    employeeId: { type: String, trim: true, minlength: 1, maxlength: 40 },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 254,
      match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
      minlength: 20,
      maxlength: 255,
    },
    role: { type: String, enum: userRoles, required: true },
    departmentId: { type: Schema.Types.ObjectId, ref: "Department" },
    isActive: { type: Boolean, default: true, required: true },
    tokenVersion: { type: Number, min: 0, default: 0, required: true },
    tokensValidAfter: { type: Date, default: null },
    emailVerifiedAt: { type: Date, default: null },
    emailVerificationTokenHash: {
      type: String,
      select: false,
      match: /^[a-f0-9]{64}$/,
      default: undefined,
    },
    emailVerificationExpiresAt: { type: Date, select: false, default: null },
    passwordResetTokenHash: {
      type: String,
      select: false,
      match: /^[a-f0-9]{64}$/,
      default: undefined,
    },
    passwordResetExpiresAt: { type: Date, select: false, default: null },
    failedLoginAttempts: { type: Number, min: 0, default: 0, required: true },
    lockUntil: { type: Date, default: null },
  },
  schemaOptions,
);
// Unique email per institution; missing emails remain allowed for employee-ID login.
userSchema.index(
  { institutionId: 1, email: 1 },
  {
    unique: true,
    partialFilterExpression: { email: { $type: "string" } },
    name: "user_email_unique_per_institution",
  },
);
// Prevent duplicate employee IDs in an institution when one is supplied.
userSchema.index(
  { institutionId: 1, employeeId: 1 },
  {
    unique: true,
    partialFilterExpression: { employeeId: { $type: "string" } },
    name: "user_employee_id_unique_per_institution",
  },
);
export type User = InferSchemaType<typeof userSchema> & { _id: Types.ObjectId };
export const UserModel =
  (models.User as Model<User> | undefined) ?? model<User>("User", userSchema);

const departmentSchema = new Schema(
  {
    institutionId: tenantIdPath,
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      minlength: 2,
      maxlength: 100,
      match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    },
    description: { type: String, trim: true, maxlength: 1000 },
    isActive: { type: Boolean, default: true, required: true },
  },
  schemaOptions,
);
// Enforce unique department slugs within a tenant.
departmentSchema.index(
  { institutionId: 1, slug: 1 },
  { unique: true, name: "department_slug_unique_per_institution" },
);
export type Department = InferSchemaType<typeof departmentSchema>;
export const DepartmentModel =
  (models.Department as Model<Department> | undefined) ??
  model<Department>("Department", departmentSchema);

const categorySchema = new Schema(
  {
    institutionId: tenantIdPath,
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      minlength: 2,
      maxlength: 100,
      match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    },
    description: { type: String, trim: true, maxlength: 1000 },
    isActive: { type: Boolean, default: true, required: true },
    sortOrder: { type: Number, min: 0, max: 100000, default: 0, required: true },
    defaultDepartmentId: { type: Schema.Types.ObjectId, ref: "Department" },
    defaultSlaPolicyId: { type: Schema.Types.ObjectId, ref: "SlaPolicy" },
  },
  schemaOptions,
);
// Enforce unique category slugs within a tenant.
categorySchema.index(
  { institutionId: 1, slug: 1 },
  { unique: true, name: "category_slug_unique_per_institution" },
);
// Fetch active categories in UI display order.
categorySchema.index(
  { institutionId: 1, isActive: 1, sortOrder: 1, name: 1 },
  { name: "category_active_sort" },
);
export type Category = InferSchemaType<typeof categorySchema> & { _id: Types.ObjectId };
export const CategoryModel =
  (models.Category as Model<Category> | undefined) ?? model<Category>("Category", categorySchema);

const tenantSettingsSchema = new Schema(
  {
    institutionId: tenantIdPath,
    requesterReopenWindowSeconds: {
      type: Number,
      min: 0,
      max: 31536000,
      default: 7 * 24 * 60 * 60,
      required: true,
    },
    resolvedAutoCloseAfterSeconds: {
      type: Number,
      min: 60,
      max: 31536000,
      default: 7 * 24 * 60 * 60,
      required: true,
    },
  },
  schemaOptions,
);
// Keep exactly one reopen/auto-close policy document per institution.
tenantSettingsSchema.index({ institutionId: 1 }, { unique: true, name: "tenant_settings_unique" });
export type TenantSettings = InferSchemaType<typeof tenantSettingsSchema>;
export const TenantSettingsModel =
  (models.TenantSettings as Model<TenantSettings> | undefined) ??
  model<TenantSettings>("TenantSettings", tenantSettingsSchema);

const ticketSchema = new Schema(
  {
    institutionId: tenantIdPath,
    ticketNumber: {
      type: String,
      required: true,
      trim: true,
      match: /^SD-[1-9]\d{0,11}$/,
      maxlength: 15,
    },
    requesterId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    assigneeId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    departmentId: { type: Schema.Types.ObjectId, ref: "Department", default: null },
    categoryId: { type: Schema.Types.ObjectId, ref: "Category", required: true },
    title: { type: String, required: true, trim: true, minlength: 3, maxlength: 160 },
    description: { type: String, required: true, trim: true, minlength: 1, maxlength: 10000 },
    location: {
      building: { type: String, trim: true, maxlength: 120 },
      floor: { type: String, trim: true, maxlength: 40 },
      room: { type: String, trim: true, maxlength: 40 },
      asset: { type: String, trim: true, maxlength: 120 },
    },
    priority: {
      type: String,
      enum: ticketPriorities,
      default: "medium",
      required: true,
    },
    status: {
      type: String,
      enum: ticketStatuses,
      default: "open",
      required: true,
    },
    reopenedCount: { type: Number, min: 0, default: 0, required: true },
    internalAssigneeNotes: { type: String, trim: true, maxlength: 1000, default: null },
    waitingOn: {
      type: String,
      enum: ["requester", "internal", "third_party"],
      default: null,
    },
    // Keep a compact state timeline on the ticket; write full audit details separately.
    statusHistory: { type: [statusHistorySchema], default: [] },
    slaInstanceId: { type: Schema.Types.ObjectId, ref: "SlaInstance", default: null },
    linkedFromTicketId: { type: Schema.Types.ObjectId, ref: "Ticket", default: null },
    resolvedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    reopenUntil: { type: Date, default: null },
    autoCloseAt: { type: Date, default: null },
  },
  schemaOptions,
);
// Guarantee a unique human-readable ticket number within an institution.
ticketSchema.index(
  { institutionId: 1, ticketNumber: 1 },
  { unique: true, name: "ticket_number_unique_per_institution" },
);
// List a requester's tickets newest first.
ticketSchema.index(
  { institutionId: 1, requesterId: 1, createdAt: -1 },
  { name: "ticket_requester_created" },
);
// Load an agent's queue by status and recent activity.
ticketSchema.index(
  { institutionId: 1, assigneeId: 1, status: 1, updatedAt: -1 },
  { name: "ticket_assignee_status_updated" },
);
// Filter operational queues by status and priority.
ticketSchema.index(
  { institutionId: 1, status: 1, priority: 1, updatedAt: -1 },
  { name: "ticket_status_priority_updated" },
);
// Filter tickets by category and lifecycle state.
ticketSchema.index(
  { institutionId: 1, categoryId: 1, status: 1, createdAt: -1 },
  { name: "ticket_category_status_created" },
);
// Find tickets linked from a resolved/closed source ticket.
ticketSchema.index(
  { institutionId: 1, linkedFromTicketId: 1, createdAt: -1 },
  { name: "ticket_linked_from_created" },
);
// Support keyword search across ticket number, title, and description.
ticketSchema.index(
  { institutionId: 1, ticketNumber: "text", title: "text", description: "text" },
  { name: "ticket_text_search" },
);
// Find resolved tickets due for the configurable auto-close job.
ticketSchema.index(
  { institutionId: 1, status: 1, autoCloseAt: 1 },
  { name: "ticket_auto_close_due" },
);
type TicketStatusHistoryEntry = {
  from?: TicketStatus;
  to: TicketStatus;
  actorId?: Types.ObjectId | null;
  actorType: "user" | "system";
  reason?: string;
  waitingOn?: "requester" | "internal" | "third_party";
  at: Date;
};
export type Ticket = Omit<InferSchemaType<typeof ticketSchema>, "statusHistory"> & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  statusHistory: TicketStatusHistoryEntry[];
};
export const TicketModel =
  (models.Ticket as Model<Ticket> | undefined) ?? model<Ticket>("Ticket", ticketSchema);

const commentSchema = new Schema(
  {
    institutionId: tenantIdPath,
    ticketId: { type: Schema.Types.ObjectId, ref: "Ticket", required: true },
    authorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    body: { type: String, required: true, trim: true, minlength: 1, maxlength: 10000 },
    visibility: {
      type: String,
      enum: commentVisibilities,
      default: "public",
      required: true,
    },
  },
  schemaOptions,
);
// Fetch ticket comments chronologically while filtering public/internal visibility.
commentSchema.index(
  { institutionId: 1, ticketId: 1, visibility: 1, createdAt: 1 },
  { name: "comment_ticket_visibility_created" },
);
// Fetch an author's recent comments for moderation or audit workflows.
commentSchema.index(
  { institutionId: 1, authorId: 1, createdAt: -1 },
  { name: "comment_author_created" },
);
export type Comment = InferSchemaType<typeof commentSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};
export const CommentModel =
  (models.Comment as Model<Comment> | undefined) ?? model<Comment>("Comment", commentSchema);

const attachmentSchema = new Schema(
  {
    institutionId: tenantIdPath,
    ticketId: { type: Schema.Types.ObjectId, ref: "Ticket", required: true },
    commentId: { type: Schema.Types.ObjectId, ref: "Comment", default: null },
    uploadedById: { type: Schema.Types.ObjectId, ref: "User", required: true },
    storageKey: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 512,
      validate: {
        validator: (value: string) => !value.includes("..") && !value.startsWith("/"),
        message: "storageKey must be a relative object-storage key",
      },
    },
    fileName: { type: String, required: true, trim: true, minlength: 1, maxlength: 255 },
    mimeType: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      maxlength: 127,
      match: /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/,
    },
    sizeBytes: { type: Number, required: true, min: 1, max: 20 * 1024 * 1024 },
    visibility: {
      type: String,
      enum: commentVisibilities,
      default: "public",
      required: true,
    },
  },
  schemaOptions,
);
// List ticket attachments in upload order and apply visibility filtering.
attachmentSchema.index(
  { institutionId: 1, ticketId: 1, visibility: 1, createdAt: 1 },
  { name: "attachment_ticket_visibility_created" },
);
// Find and clean up an uploader's attachments when required.
attachmentSchema.index(
  { institutionId: 1, uploadedById: 1, createdAt: -1 },
  { name: "attachment_uploader_created" },
);
export type Attachment = InferSchemaType<typeof attachmentSchema> & { _id: Types.ObjectId };
export const AttachmentModel =
  (models.Attachment as Model<Attachment> | undefined) ??
  model<Attachment>("Attachment", attachmentSchema);

const slaPolicySchema = new Schema(
  {
    institutionId: tenantIdPath,
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
    priority: { type: String, enum: ticketPriorities, required: true },
    categoryId: { type: Schema.Types.ObjectId, ref: "Category", default: null },
    responseTargetSeconds: {
      type: Number,
      required: true,
      min: 60,
      max: 31536000,
    },
    resolutionTargetSeconds: {
      type: Number,
      required: true,
      min: 60,
      max: 31536000,
    },
    calculationMode: {
      type: String,
      enum: ["wall_clock", "business_hours"],
      default: "wall_clock",
      required: true,
    },
    pauseWhenWaitingOnRequester: { type: Boolean, default: true, required: true },
    calendarId: { type: String, trim: true, maxlength: 128 },
    calendarVersion: { type: Number, min: 1 },
    timezone: {
      type: String,
      default: "UTC",
      required: true,
      match: /^[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)*$/,
    },
    atRiskThresholdPercent: { type: Number, min: 1, max: 99, default: 80, required: true },
    version: { type: Number, min: 1, default: 1, required: true },
    isActive: { type: Boolean, default: true, required: true },
  },
  schemaOptions,
);
// Select the active policy for a ticket's priority and optional category.
slaPolicySchema.index(
  { institutionId: 1, isActive: 1, priority: 1, categoryId: 1 },
  { name: "sla_policy_match" },
);
// Enforce one policy version number per tenant and policy name.
slaPolicySchema.index(
  { institutionId: 1, name: 1, version: 1 },
  { unique: true, name: "sla_policy_version_unique" },
);
export type SlaPolicy = InferSchemaType<typeof slaPolicySchema> & { _id: Types.ObjectId };
export const SlaPolicyModel =
  (models.SlaPolicy as Model<SlaPolicy> | undefined) ??
  model<SlaPolicy>("SlaPolicy", slaPolicySchema);

const slaMetricSchema = new Schema(
  {
    targetSeconds: { type: Number, required: true, min: 60, max: 31536000 },
    dueAt: { type: Date, required: true },
    state: {
      type: String,
      enum: ["pending", "met", "breached"],
      default: "pending",
      required: true,
    },
    metAt: { type: Date, default: null },
    breachedAt: { type: Date, default: null },
    alertMarkers: {
      type: [{ type: Number, min: 1, max: 99 }],
      default: [],
    },
    atRiskNotifiedAt: { type: Date, default: null },
    breachNotifiedAt: { type: Date, default: null },
  },
  { _id: false, strict: "throw" },
);

const slaPolicySnapshotSchema = new Schema(
  {
    calculationMode: {
      type: String,
      enum: ["wall_clock", "business_hours"],
      required: true,
    },
    pauseWhenWaitingOnRequester: { type: Boolean, required: true },
    responseTargetSeconds: { type: Number, min: 60, required: true },
    resolutionTargetSeconds: { type: Number, min: 60, required: true },
    calendarId: { type: String, trim: true, maxlength: 128 },
    calendarVersion: { type: Number, min: 1 },
    timezone: { type: String, required: true, maxlength: 64 },
    atRiskThresholdPercent: { type: Number, min: 1, max: 99, required: true },
  },
  { _id: false, strict: "throw" },
);

const slaInstanceSchema = new Schema(
  {
    institutionId: tenantIdPath,
    ticketId: { type: Schema.Types.ObjectId, ref: "Ticket", required: true },
    policyId: { type: Schema.Types.ObjectId, ref: "SlaPolicy", required: true },
    policyVersion: { type: Number, min: 1, required: true },
    policySnapshot: { type: slaPolicySnapshotSchema, required: true },
    response: { type: slaMetricSchema, required: true },
    resolution: { type: slaMetricSchema, required: true },
    state: {
      type: String,
      enum: ["active", "paused", "completed"],
      default: "active",
      required: true,
    },
    firstPublicAgentReplyAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },
    pausedAt: { type: Date, default: null },
    accumulatedPauseSeconds: {
      type: Number,
      min: 0,
      default: 0,
      required: true,
    },
  },
  schemaOptions,
);
// Scan active SLA instances for unhandled response deadlines.
slaInstanceSchema.index(
  { institutionId: 1, state: 1, "response.state": 1, "response.dueAt": 1 },
  { name: "sla_response_monitoring" },
);
slaInstanceSchema.index(
  { state: 1, "response.state": 1, "response.dueAt": 1 },
  { name: "sla_response_sweep" },
);
// Scan active SLA instances for unhandled resolution deadlines.
slaInstanceSchema.index(
  { institutionId: 1, state: 1, "resolution.state": 1, "resolution.dueAt": 1 },
  { name: "sla_resolution_monitoring" },
);
slaInstanceSchema.index(
  { state: 1, "resolution.state": 1, "resolution.dueAt": 1 },
  { name: "sla_resolution_sweep" },
);
// Prevent multiple current SLA instances for one ticket and policy version.
slaInstanceSchema.index(
  { institutionId: 1, ticketId: 1, policyId: 1, policyVersion: 1 },
  { unique: true, name: "sla_ticket_policy_version_unique" },
);
export type SlaInstance = InferSchemaType<typeof slaInstanceSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};
export const SlaInstanceModel =
  (models.SlaInstance as Model<SlaInstance> | undefined) ??
  model<SlaInstance>("SlaInstance", slaInstanceSchema);

const notificationSchema = new Schema(
  {
    institutionId: tenantIdPath,
    recipientId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    ticketId: { type: Schema.Types.ObjectId, ref: "Ticket", default: null },
    eventType: {
      type: String,
      required: true,
      enum: [
        "ticket.created",
        "ticket.assigned",
        "ticket.status_changed",
        "ticket.public_comment",
        "ticket.resolved",
        "ticket.closed",
        "sla.at_risk",
        "sla.breached",
      ],
    },
    title: { type: String, required: true, trim: true, minlength: 1, maxlength: 120 },
    body: { type: String, required: true, trim: true, minlength: 1, maxlength: 240 },
    dedupeKey: { type: String, trim: true, maxlength: 256 },
    isRead: { type: Boolean, default: false, required: true },
    readAt: { type: Date, default: null },
    pushState: {
      type: String,
      enum: ["pending", "sent", "failed", "not_requested"],
      default: "not_requested",
      required: true,
    },
    pushSentAt: { type: Date, default: null },
  },
  schemaOptions,
);
// Fetch a recipient's unread/read notifications newest first.
notificationSchema.index(
  { institutionId: 1, recipientId: 1, isRead: 1, createdAt: -1 },
  { name: "notification_recipient_read_created" },
);
// Locate all notifications associated with a ticket.
notificationSchema.index(
  { institutionId: 1, ticketId: 1, createdAt: -1 },
  { name: "notification_ticket_created" },
);
notificationSchema.index(
  { institutionId: 1, dedupeKey: 1 },
  {
    unique: true,
    partialFilterExpression: { dedupeKey: { $type: "string" } },
    name: "notification_dedupe_key_unique",
  },
);
export type Notification = InferSchemaType<typeof notificationSchema>;
export const NotificationModel =
  (models.Notification as Model<Notification> | undefined) ??
  model<Notification>("Notification", notificationSchema);

const auditEventSchema = new Schema(
  {
    institutionId: tenantIdPath,
    actorId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    actorRole: { type: String, enum: userRoles, default: null },
    entityType: {
      type: String,
      enum: [
        "Authentication",
        "User",
        "Department",
        "Category",
        "Ticket",
        "Comment",
        "Attachment",
        "SlaPolicy",
        "SlaInstance",
        "TenantSettings",
        "Notification",
        "RefreshToken",
        "PushToken",
      ],
      required: true,
    },
    entityId: { type: Schema.Types.ObjectId, default: null },
    action: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
      match: /^[a-z][a-z0-9_.-]*$/,
    },
    // Store only allowlisted, non-sensitive fields; never include comment/note bodies.
    before: { type: Schema.Types.Mixed, default: undefined },
    after: { type: Schema.Types.Mixed, default: undefined },
    reason: { type: String, trim: true, maxlength: 1000 },
    requestId: { type: String, trim: true, maxlength: 128 },
    dedupeKey: { type: String, trim: true, maxlength: 256 },
  },
  { ...schemaOptions, strict: "throw", timestamps: { createdAt: true, updatedAt: false } },
);
// Read the audit trail for an entity in chronological order.
auditEventSchema.index(
  { institutionId: 1, entityType: 1, entityId: 1, createdAt: -1 },
  { name: "audit_entity_created" },
);
// Support tenant-wide chronological audit review.
auditEventSchema.index({ institutionId: 1, createdAt: -1 }, { name: "audit_institution_created" });
auditEventSchema.index(
  { institutionId: 1, dedupeKey: 1 },
  {
    unique: true,
    partialFilterExpression: { dedupeKey: { $type: "string" } },
    name: "audit_dedupe_key_unique",
  },
);
export type AuditEvent = InferSchemaType<typeof auditEventSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
};
export const AuditEventModel =
  (models.AuditEvent as Model<AuditEvent> | undefined) ??
  model<AuditEvent>("AuditEvent", auditEventSchema);

const refreshTokenSchema = new Schema(
  {
    institutionId: tenantIdPath,
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    tokenHash: {
      type: String,
      required: true,
      select: false,
      match: /^[a-f0-9]{64}$/,
    },
    tokenFamilyId: { type: Schema.Types.ObjectId, required: true },
    deviceInfo: {
      deviceId: { type: String, trim: true, maxlength: 200 },
      deviceName: { type: String, trim: true, maxlength: 120 },
      platform: { type: String, enum: ["ios", "android", "web"] },
      userAgent: { type: String, trim: true, maxlength: 512 },
    },
    expiresAt: { type: Date, required: true },
    state: {
      type: String,
      enum: ["active", "revoked", "rotated"],
      default: "active",
      required: true,
    },
    revokedAt: { type: Date, default: null },
    rotatedAt: { type: Date, default: null },
    replacedByTokenId: { type: Schema.Types.ObjectId, ref: "RefreshToken", default: null },
    lastUsedAt: { type: Date, default: null },
  },
  schemaOptions,
);
// Efficiently list/revoke a user's active refresh sessions.
refreshTokenSchema.index(
  { institutionId: 1, userId: 1, state: 1 },
  { name: "refresh_token_user_state" },
);
// Find all tokens in a rotated/revoked token family.
refreshTokenSchema.index(
  { institutionId: 1, tokenFamilyId: 1, state: 1 },
  { name: "refresh_token_family_state" },
);
// Ensure each stored token hash identifies exactly one refresh session.
refreshTokenSchema.index(
  { institutionId: 1, tokenHash: 1 },
  { unique: true, name: "refresh_token_hash_unique" },
);
// Automatically remove expired tokens; auth must still check expiresAt before use.
refreshTokenSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 0, name: "refresh_token_expiry_ttl" },
);
export type RefreshToken = InferSchemaType<typeof refreshTokenSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};
export const RefreshTokenModel =
  (models.RefreshToken as Model<RefreshToken> | undefined) ??
  model<RefreshToken>("RefreshToken", refreshTokenSchema);

const pushTokenSchema = new Schema(
  {
    institutionId: tenantIdPath,
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    expoToken: {
      type: String,
      required: true,
      trim: true,
      match: /^(?:Exponent|Expo)PushToken\[[^\]\s]{8,256}\]$/,
    },
    platform: { type: String, enum: ["ios", "android"], required: true },
    deviceId: { type: String, trim: true, maxlength: 200 },
    lastSeenAt: { type: Date, required: true, default: Date.now },
    isActive: { type: Boolean, default: true, required: true },
  },
  schemaOptions,
);
// Ensure one registered Expo token per institution and locate it during delivery.
pushTokenSchema.index(
  { institutionId: 1, expoToken: 1 },
  { unique: true, name: "push_token_unique_per_institution" },
);
// Find active device tokens for a user's notifications.
pushTokenSchema.index(
  { institutionId: 1, userId: 1, isActive: 1 },
  { name: "push_token_user_active" },
);
export type PushToken = InferSchemaType<typeof pushTokenSchema>;
export const PushTokenModel =
  (models.PushToken as Model<PushToken> | undefined) ??
  model<PushToken>("PushToken", pushTokenSchema);

const ticketCounterSchema = new Schema(
  {
    _id: { type: String, required: true },
    sequence: { type: Number, min: 1000, default: 1000, required: true },
  },
  { timestamps: true, strict: "throw", versionKey: false },
);
// The built-in unique _id index serializes atomic sequence increments per institution.
export type TicketCounter = InferSchemaType<typeof ticketCounterSchema>;
export const TicketCounterModel =
  (models.TicketCounter as Model<TicketCounter> | undefined) ??
  model<TicketCounter>("TicketCounter", ticketCounterSchema, "counters");

export async function initializeTicketCounter(
  institutionId: string,
  initialSequence = 1000,
  session?: ClientSession,
): Promise<void> {
  if (!Number.isSafeInteger(initialSequence) || initialSequence < 1000) {
    throw new RangeError("initialSequence must be a safe integer of at least 1000");
  }
  await TicketCounterModel.updateOne(
    { _id: `ticket:${institutionId}` },
    { $setOnInsert: { sequence: initialSequence } },
    { upsert: true, ...(session ? { session } : {}) },
  );
}

export async function allocateTicketNumber(
  institutionId: string,
  session?: ClientSession,
): Promise<string> {
  await initializeTicketCounter(institutionId, 1000, session);
  const counter = await TicketCounterModel.findOneAndUpdate(
    { _id: `ticket:${institutionId}` },
    { $inc: { sequence: 1 } },
    { returnDocument: "after", ...(session ? { session } : {}) },
  );
  if (!counter) {
    throw new Error(`Ticket counter for institution "${institutionId}" was not initialized`);
  }
  return `SD-${counter.sequence}`;
}

export async function createTicketWithNumber(
  input: Omit<Ticket, "ticketNumber" | "createdAt" | "updatedAt">,
  session?: ClientSession,
): Promise<InstanceType<typeof TicketModel>> {
  const ticketNumber = await allocateTicketNumber(input.institutionId, session);
  const [ticket] = await TicketModel.create([{ ...input, ticketNumber }], {
    ...(session ? { session } : {}),
  });
  if (!ticket) {
    throw new Error("Ticket creation returned no document.");
  }
  return ticket;
}

export type MongoId = Types.ObjectId;
