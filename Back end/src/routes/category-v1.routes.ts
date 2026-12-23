import { Router } from "express";
import {
  categoryCreateRequestSchema,
  categoryUpdateRequestSchema,
  objectIdStringSchema,
} from "@servicedesk/shared";
import { z } from "zod";
import { authenticate } from "../middleware/authenticate.middleware.js";
import { requireRole } from "../middleware/require-role.middleware.js";
import { validate } from "../middleware/request-validation.js";
import {
  createCategoryController,
  deleteCategoryController,
  listCategoriesController,
  updateCategoryController,
} from "../controllers/category-v1.controller.js";

const categoryParamsSchema = z.object({ id: objectIdStringSchema }).strict();

export const categoryV1Routes = Router();

categoryV1Routes.use(authenticate);
categoryV1Routes.get("/", listCategoriesController);
categoryV1Routes.post(
  "/",
  requireRole("admin"),
  validate({ body: categoryCreateRequestSchema }),
  createCategoryController,
);
categoryV1Routes.patch(
  "/:id",
  requireRole("admin"),
  validate({ params: categoryParamsSchema, body: categoryUpdateRequestSchema }),
  updateCategoryController,
);
categoryV1Routes.delete(
  "/:id",
  requireRole("admin"),
  validate({ params: categoryParamsSchema }),
  deleteCategoryController,
);
