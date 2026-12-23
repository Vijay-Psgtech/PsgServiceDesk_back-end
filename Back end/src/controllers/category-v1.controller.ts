import type { RequestHandler } from "express";
import type { CategoryCreateRequest, CategoryUpdateRequest } from "@servicedesk/shared";
import { BadRequest, Unauthorized } from "../lib/app-error.js";
import { sendSuccess } from "../lib/response.js";
import { asyncHandler } from "../middleware/async-handler.js";
import {
  createCategory,
  deactivateCategory,
  listCategories,
  updateCategory,
} from "../services/category-v1.service.js";

function actorFromRequest(request: Parameters<RequestHandler>[0]) {
  if (!request.user) throw new Unauthorized();
  return request.user;
}

function getIdParam(request: Parameters<RequestHandler>[0]): string {
  const id = request.params.id;
  if (typeof id !== "string") throw new BadRequest("Invalid category ID.");
  return id;
}

export const listCategoriesController: RequestHandler = asyncHandler(async (request, response) => {
  const categories = await listCategories(actorFromRequest(request).institutionId);
  return sendSuccess(response, categories);
});

export const createCategoryController: RequestHandler = asyncHandler(async (request, response) => {
  const category = await createCategory(
    actorFromRequest(request),
    request.body as CategoryCreateRequest,
    String(request.id),
  );
  return sendSuccess(response, category, 201);
});

export const updateCategoryController: RequestHandler = asyncHandler(async (request, response) => {
  const category = await updateCategory(
    actorFromRequest(request),
    getIdParam(request),
    request.body as CategoryUpdateRequest,
    String(request.id),
  );
  return sendSuccess(response, category);
});

export const deleteCategoryController: RequestHandler = asyncHandler(async (request, response) => {
  await deactivateCategory(actorFromRequest(request), getIdParam(request), String(request.id));
  return sendSuccess(response, { deactivated: true });
});
