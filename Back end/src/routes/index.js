const router = require("express").Router();
const rateLimit = require("express-rate-limit");

const asyncHandler = require("../utils/asyncHandler");
const validate = require("../middleware/validate");
const upload = require("../middleware/upload");
const { authenticate, requireRole, sessionCookieOptions, browserSessionCsrfGuard } = require("../middleware/auth");
const { requireInstitution } = require("../middleware/institution");
const { listInstitutions, withInstitution, getDatabaseReadiness } = require("../db");
const env = require("../config/env");
const { dispatchQueuedPushes } = require("../services/notification.service");
const realtimeService = require("../services/realtime.service");

const auth = require("../controllers/auth.controller");
const meta = require("../controllers/meta.controller");
const t = require("../controllers/ticket.controller");
const admin = require("../controllers/admin.controller");
const notifications = require("../controllers/notification.controller");
const workSessions = require("../controllers/work-session.controller");
const leaves = require("../controllers/leave.controller");
const reports = require("../controllers/report.controller");

const loginLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
});
const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
});

router.get("/health", (_req, res) => res.json({ status: "ok" }));
router.get("/health/ready", (_req, res) => {
  const database = getDatabaseReadiness();
  const isRecent = (date) => {
    if (!date) return false;
    const verifiedAt = new Date(`${date}T00:00:00.000Z`).getTime();
    const age = Date.now() - verifiedAt;
    return age >= 0 && age <= 90 * 24 * 60 * 60 * 1000;
  };
  const recovery = {
    databaseRestoreVerified: env.NODE_ENV !== "production" || isRecent(env.BACKUP_RESTORE_VERIFIED_AT),
    attachmentRestoreVerified: env.NODE_ENV !== "production" || isRecent(env.ATTACHMENT_RESTORE_VERIFIED_AT),
  };
  const ready = database.connected && (env.NODE_ENV !== "production" || database.transactionsSupported) &&
    recovery.databaseRestoreVerified && recovery.attachmentRestoreVerified;
  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not_ready",
    checks: {
      database: database.connected,
      transactionSupport: env.NODE_ENV !== "production" ? "not_required" : database.transactionsSupported,
      ...recovery,
    },
  });
});
router.get("/institutions", (_req, res) => res.json({ institutions: listInstitutions() }));

router.use(requireInstitution);
router.use(browserSessionCsrfGuard);
router.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    next();
    return;
  }

  res.once("finish", () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;

    if (!req.path.startsWith("/notifications/push-token")) {
      realtimeService.broadcastInvalidation(req.institution.id);
    }

    withInstitution(req.institution.id, dispatchQueuedPushes).catch((error) => {
      console.error("Could not dispatch queued push notifications:", error);
    });
  });
  next();
});

// Auth
router.post("/auth/login", loginLimiter, validate(auth.loginSchema), asyncHandler(auth.login));
router.post("/auth/logout", authenticate, (req, res) => {
  res.clearCookie("sd_session", sessionCookieOptions());
  res.status(204).end();
});
router.post(
  "/auth/forgot-password",
  passwordResetLimiter,
  validate(auth.forgotPasswordSchema),
  asyncHandler(auth.requestPasswordReset),
);
router.post(
  "/auth/reset-password",
  passwordResetLimiter,
  validate(auth.resetPasswordSchema),
  asyncHandler(auth.resetPassword),
);
router.get("/auth/me", authenticate, auth.me);

// Everything below needs a signed-in user
router.use(authenticate);

router.get("/meta", meta.getMeta);
router.get(
  "/agents",
  requireRole("agent", "admin"),
  validate(meta.agentsQuery, "query"),
  asyncHandler(meta.getAgents),
);
router.get(
  "/notifications",
  validate(notifications.listQuery, "query"),
  asyncHandler(notifications.list),
);
router.patch(
  "/notifications/:id/read",
  validate(t.idParam, "params"),
  asyncHandler(notifications.markRead),
);
router.post(
  "/notifications/push-token",
  validate(notifications.pushTokenBody),
  asyncHandler(notifications.registerPushToken),
);
router.delete(
  "/notifications/push-token",
  validate(notifications.removePushTokenBody),
  asyncHandler(notifications.removePushToken),
);
router.get(
  "/work-sessions",
  validate(workSessions.sessionListQuery, "query"),
  asyncHandler(workSessions.list),
);
router.get(
  "/admin/work-sessions",
  requireRole("admin"),
  validate(workSessions.listQuery, "query"),
  asyncHandler(workSessions.adminList),
);
router.get(
  "/admin/reports/:dataset",
  requireRole("admin"),
  validate(reports.datasetParam, "params"),
  validate(reports.reportQuery, "query"),
  asyncHandler(reports.list),
);
router.get(
  "/leave",
  requireRole("agent", "admin"),
  validate(leaves.listQuery, "query"),
  asyncHandler(leaves.list),
);
router.post(
  "/leave",
  requireRole("agent"),
  validate(leaves.createBody),
  asyncHandler(leaves.create),
);
router.delete(
  "/leave/:id",
  requireRole("agent", "admin"),
  validate(leaves.idParam, "params"),
  asyncHandler(leaves.cancel),
);
router.post(
  "/leave/:id/approve",
  requireRole("admin"),
  validate(leaves.idParam, "params"),
  asyncHandler(leaves.approve),
);
router.post(
  "/leave/:id/reject",
  requireRole("admin"),
  validate(leaves.idParam, "params"),
  validate(leaves.rejectionBody),
  asyncHandler(leaves.reject),
);
router.post(
  "/work-sessions/start",
  validate(workSessions.startBody),
  asyncHandler(workSessions.start),
);
router.post(
  "/work-sessions/:id/stop",
  validate(t.idParam, "params"),
  asyncHandler(workSessions.stop),
);
router.post(
  "/work-sessions/:id/correction",
  validate(t.idParam, "params"),
  validate(workSessions.correctionBody),
  asyncHandler(workSessions.requestCorrection),
);
router.post(
  "/admin/work-sessions/:id/review",
  requireRole("admin"),
  validate(t.idParam, "params"),
  validate(workSessions.reviewBody),
  asyncHandler(workSessions.review),
);
router.get(
  "/admin/users",
  requireRole("admin"),
  validate(admin.listQuery, "query"),
  asyncHandler(admin.listUsers),
);
router.post(
  "/admin/users",
  requireRole("admin"),
  validate(admin.createUserSchema),
  asyncHandler(admin.createUser),
);
router.get(
  "/admin/linked-tickets",
  requireRole("admin"),
  validate(admin.listQuery, "query"),
  asyncHandler(admin.listLinkedTickets),
);
router.get(
  "/admin/password-reset-requests",
  requireRole("admin"),
  validate(admin.listQuery, "query"),
  asyncHandler(admin.listPasswordResetRequests),
);
router.post(
  "/admin/password-reset-requests/:id/reset",
  requireRole("admin"),
  validate(admin.passwordResetParamsSchema, "params"),
  validate(admin.resetPasswordSchema),
  asyncHandler(admin.resetRequestedPassword),
);
router.get(
  "/admin/catalog/:kind",
  requireRole("admin"),
  validate(admin.catalogParamSchema, "params"),
  asyncHandler(admin.listCatalog),
);
router.post(
  "/admin/catalog/:kind",
  requireRole("admin"),
  validate(admin.catalogParamSchema, "params"),
  validate(admin.catalogBodySchema),
  asyncHandler(admin.createCatalogItem),
);
router.patch(
  "/admin/catalog/:kind/:id",
  requireRole("admin"),
  validate(admin.catalogItemParamSchema, "params"),
  validate(admin.catalogBodySchema),
  asyncHandler(admin.updateCatalogItem),
);
router.delete(
  "/admin/catalog/:kind/:id",
  requireRole("admin"),
  validate(admin.catalogItemParamSchema, "params"),
  asyncHandler(admin.deleteCatalogItem),
);

// Tickets
router.get("/tickets", validate(t.listQuery, "query"), asyncHandler(t.list));
router.post(
  "/tickets",
  upload.array("files", 5),
  upload.verifyContent,
  validate(t.createBody),
  asyncHandler(t.create),
);
router.get(
  "/tickets/:id/attachments/:attachmentId",
  validate(t.attachmentParam, "params"),
  asyncHandler(t.attachment),
);
router.get("/tickets/:id", validate(t.idParam, "params"), asyncHandler(t.getOne));
router.patch(
  "/tickets/:id/assign",
  validate(t.idParam, "params"),
  validate(t.assignBody),
  asyncHandler(t.assign),
);
router.post(
  "/tickets/:id/links",
  validate(t.idParam, "params"),
  validate(t.linkedTicketBody),
  asyncHandler(t.createLinkedTicket),
);
router.patch(
  "/tickets/:id/status",
  validate(t.idParam, "params"),
  validate(t.statusBody),
  asyncHandler(t.setStatus),
);
router.post(
  "/tickets/:id/confirm-resolution",
  requireRole("user"),
  validate(t.idParam, "params"),
  asyncHandler(t.confirmResolution),
);

router.post(
  "/tickets/:id/comments",
  validate(t.idParam, "params"),
  validate(t.commentBody),
  asyncHandler(t.comment),
);

// Activity feed
router.get("/activity", validate(t.activityQuery, "query"), asyncHandler(t.activity));

module.exports = router;
