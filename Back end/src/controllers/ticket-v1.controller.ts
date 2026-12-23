import type { RequestHandler } from "express";
import type {
  CommentCreateRequest,
  TicketAssignRequest,
  TicketCreateRequest,
  TicketListQuery,
  TicketStatusTransitionRequest,
  TicketUpdateRequest,
} from "@servicedesk/shared";
import { BadRequest, Unauthorized } from "../lib/app-error.js";
import { sendPaginated, sendSuccess } from "../lib/response.js";
import { asyncHandler } from "../middleware/async-handler.js";
import {
  assignTicket,
  createComment,
  createTicket,
  getTicket,
  listComments,
  listTickets,
  transitionTicket,
  updateTicket,
} from "../services/ticket-v1.service.js";

function actorFromRequest(request: Parameters<RequestHandler>[0]) {
  if (!request.user) throw new Unauthorized();
  return request.user;
}

function getIdParam(request: Parameters<RequestHandler>[0]): string {
  const id = request.params.id;
  if (typeof id !== "string") throw new BadRequest("Invalid ticket ID.");
  return id;
}

export const createTicketController: RequestHandler = asyncHandler(async (request, response) => {
  const ticket = await createTicket(
    actorFromRequest(request),
    request.body as TicketCreateRequest,
    String(request.id),
  );
  return sendSuccess(response, ticket, 201);
});

export const listTicketsController: RequestHandler = asyncHandler(async (request, response) => {
  const query = request.query as unknown as TicketListQuery;
  const result = await listTickets(actorFromRequest(request), query);
  return sendPaginated(response, result.items, result.page, result.limit, result.totalItems);
});

export const getTicketController: RequestHandler = asyncHandler(async (request, response) => {
  const ticket = await getTicket(actorFromRequest(request), getIdParam(request));
  return sendSuccess(response, ticket);
});

export const updateTicketController: RequestHandler = asyncHandler(async (request, response) => {
  const ticket = await updateTicket(
    actorFromRequest(request),
    getIdParam(request),
    request.body as TicketUpdateRequest,
    String(request.id),
  );
  return sendSuccess(response, ticket);
});

export const transitionTicketController: RequestHandler = asyncHandler(
  async (request, response) => {
    const ticket = await transitionTicket(
      actorFromRequest(request),
      getIdParam(request),
      request.body as TicketStatusTransitionRequest,
      String(request.id),
    );
    return sendSuccess(response, ticket);
  },
);

export const assignTicketController: RequestHandler = asyncHandler(async (request, response) => {
  const ticket = await assignTicket(
    actorFromRequest(request),
    getIdParam(request),
    request.body as TicketAssignRequest,
    String(request.id),
  );
  return sendSuccess(response, ticket);
});

export const createCommentController: RequestHandler = asyncHandler(async (request, response) => {
  const comment = await createComment(
    actorFromRequest(request),
    getIdParam(request),
    request.body as CommentCreateRequest,
    String(request.id),
  );
  return sendSuccess(response, comment, 201);
});

export const listCommentsController: RequestHandler = asyncHandler(async (request, response) => {
  const result = await listComments(actorFromRequest(request), getIdParam(request), request.query);
  return sendPaginated(response, result.items, result.page, result.limit, result.totalItems);
});
