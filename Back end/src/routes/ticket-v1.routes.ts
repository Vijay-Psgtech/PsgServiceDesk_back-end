import { Router } from "express";
import {
  commentCreateRequestSchema,
  ticketAssignRequestSchema,
  ticketCreateRequestSchema,
  ticketListQuerySchema,
  objectIdStringSchema,
  paginationQuerySchema,
  ticketStatusTransitionRequestSchema,
  ticketUpdateRequestSchema,
} from "@servicedesk/shared";
import { z } from "zod";
import { authenticate } from "../middleware/authenticate.middleware.js";
import { requireRole } from "../middleware/require-role.middleware.js";
import { validate } from "../middleware/request-validation.js";
import {
  assignTicketController,
  createCommentController,
  createTicketController,
  getTicketController,
  listCommentsController,
  listTicketsController,
  transitionTicketController,
  updateTicketController,
} from "../controllers/ticket-v1.controller.js";

const ticketParamsValidator = z.object({ id: objectIdStringSchema }).strict();
const allRoles = requireRole("requester", "agent", "admin");

export const ticketV1Routes = Router();

ticketV1Routes.use(authenticate);
ticketV1Routes.post(
  "/",
  allRoles,
  validate({ body: ticketCreateRequestSchema }),
  createTicketController,
);
ticketV1Routes.get("/", allRoles, validate({ query: ticketListQuerySchema }), listTicketsController);
ticketV1Routes.get("/:id", allRoles, validate({ params: ticketParamsValidator }), getTicketController);
ticketV1Routes.patch(
  "/:id",
  allRoles,
  validate({ params: ticketParamsValidator, body: ticketUpdateRequestSchema }),
  updateTicketController,
);
ticketV1Routes.post(
  "/:id/transition",
  allRoles,
  validate({ params: ticketParamsValidator, body: ticketStatusTransitionRequestSchema }),
  transitionTicketController,
);
ticketV1Routes.post(
  "/:id/assign",
  requireRole("agent", "admin"),
  validate({ params: ticketParamsValidator, body: ticketAssignRequestSchema }),
  assignTicketController,
);
ticketV1Routes.post(
  "/:id/comments",
  allRoles,
  validate({ params: ticketParamsValidator, body: commentCreateRequestSchema }),
  createCommentController,
);
ticketV1Routes.get(
  "/:id/comments",
  allRoles,
  validate({ params: ticketParamsValidator, query: paginationQuerySchema }),
  listCommentsController,
);
