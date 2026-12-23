import { Types, type ClientSession } from "mongoose";
import type {
  AdminCategoryListItem,
  CategoryCreateRequest,
  CategoryListItem,
  CategoryUpdateRequest,
} from "@servicedesk/shared";
import {
  AuditEventModel,
  CategoryModel,
  DepartmentModel,
  SlaPolicyModel,
} from "../models/index.js";
import { NotFound } from "../lib/app-error.js";
import type { AuthenticatedUser } from "../types/authenticated-user.js";
import { withMongooseTransaction } from "./mongoose-transaction.service.js";

function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 100)
    .replace(/-$/g, "");
  return slug || `category-${new Types.ObjectId().toString()}`;
}

function toListItem(category: {
  _id: Types.ObjectId;
  name: string;
  description?: string | null;
}): CategoryListItem {
  return {
    id: category._id.toString(),
    name: category.name,
    description: category.description ?? null,
  };
}

function toAdminListItem(category: {
  _id: Types.ObjectId;
  name: string;
  slug: string;
  description?: string | null;
  isActive: boolean;
  sortOrder: number;
  defaultDepartmentId?: Types.ObjectId | null;
  defaultSlaPolicyId?: Types.ObjectId | null;
}): AdminCategoryListItem {
  return {
    id: category._id.toString(),
    name: category.name,
    slug: category.slug,
    description: category.description ?? null,
    isActive: category.isActive,
    sortOrder: category.sortOrder,
    defaultDepartmentId: category.defaultDepartmentId?.toString() ?? null,
    defaultSlaPolicyId: category.defaultSlaPolicyId?.toString() ?? null,
  };
}

async function validateReferences(
  institutionId: string,
  input: {
    defaultDepartmentId?: string | null;
    defaultSlaPolicyId?: string | null;
  },
  session?: ClientSession,
): Promise<void> {
  if (input.defaultDepartmentId) {
    let query = DepartmentModel.findOne({
      _id: input.defaultDepartmentId,
      institutionId,
      isActive: true,
    });
    if (session) query = query.session(session);
    if (!(await query)) throw new NotFound("Active department not found.");
  }
  if (input.defaultSlaPolicyId) {
    let query = SlaPolicyModel.findOne({
      _id: input.defaultSlaPolicyId,
      institutionId,
      isActive: true,
    });
    if (session) query = query.session(session);
    if (!(await query)) throw new NotFound("Active SLA policy not found.");
  }
}

async function writeAudit(input: {
  actor: AuthenticatedUser;
  categoryId: Types.ObjectId;
  action: string;
  requestId?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  session?: ClientSession;
}): Promise<void> {
  await AuditEventModel.create(
    [
      {
        institutionId: input.actor.institutionId,
        actorId: new Types.ObjectId(input.actor.id),
        actorRole: input.actor.role,
        entityType: "Category",
        entityId: input.categoryId,
        action: input.action,
        before: input.before,
        after: input.after,
        requestId: input.requestId,
      },
    ],
    input.session ? { session: input.session } : {},
  );
}

export async function listCategories(institutionId: string): Promise<CategoryListItem[]> {
  const categories = await CategoryModel.find({ institutionId, isActive: true })
    .sort({ sortOrder: 1, name: 1 })
    .lean();
  return categories.map(toListItem);
}

export async function createCategory(
  actor: AuthenticatedUser,
  input: CategoryCreateRequest,
  requestId?: string,
): Promise<AdminCategoryListItem> {
  return withMongooseTransaction(async (session) => {
    await validateReferences(actor.institutionId, input, session);
    const category = new CategoryModel({
      institutionId: actor.institutionId,
      name: input.name,
      slug: slugify(input.name),
      description: input.description,
      isActive: input.isActive ?? true,
      sortOrder: input.sortOrder ?? 0,
      defaultDepartmentId: input.defaultDepartmentId,
      defaultSlaPolicyId: input.defaultSlaPolicyId,
    });
    await category.save(session ? { session } : undefined);
    await writeAudit({
      actor,
      categoryId: category._id,
      action: "category.created",
      requestId,
      after: { name: category.name, isActive: category.isActive },
      session,
    });
    return toAdminListItem(category);
  });
}

export async function updateCategory(
  actor: AuthenticatedUser,
  categoryId: string,
  input: CategoryUpdateRequest,
  requestId?: string,
): Promise<AdminCategoryListItem> {
  return withMongooseTransaction(async (session) => {
    const category = await CategoryModel.findOne({
      _id: categoryId,
      institutionId: actor.institutionId,
    }).session(session ?? null);
    if (!category) throw new NotFound("Category not found.");

    await validateReferences(actor.institutionId, input, session);
    const before = {
      name: category.name,
      isActive: category.isActive,
      sortOrder: category.sortOrder,
    };
    if (input.name !== undefined) {
      category.name = input.name;
      category.slug = slugify(input.name);
    }
    if (input.description !== undefined) category.description = input.description ?? undefined;
    if (input.isActive !== undefined) category.isActive = input.isActive;
    if (input.sortOrder !== undefined) category.sortOrder = input.sortOrder;
    if (input.defaultDepartmentId !== undefined) {
      category.defaultDepartmentId = input.defaultDepartmentId
        ? new Types.ObjectId(input.defaultDepartmentId)
        : undefined;
    }
    if (input.defaultSlaPolicyId !== undefined) {
      category.defaultSlaPolicyId = input.defaultSlaPolicyId
        ? new Types.ObjectId(input.defaultSlaPolicyId)
        : undefined;
    }
    await category.save(session ? { session } : undefined);
    await writeAudit({
      actor,
      categoryId: category._id,
      action: "category.updated",
      requestId,
      before,
      after: { name: category.name, isActive: category.isActive, sortOrder: category.sortOrder },
      session,
    });
    return toAdminListItem(category);
  });
}

export async function deactivateCategory(
  actor: AuthenticatedUser,
  categoryId: string,
  requestId?: string,
): Promise<void> {
  await withMongooseTransaction(async (session) => {
    const category = await CategoryModel.findOne({
      _id: categoryId,
      institutionId: actor.institutionId,
    }).session(session ?? null);
    if (!category) throw new NotFound("Category not found.");
    if (!category.isActive) return;

    category.isActive = false;
    await category.save(session ? { session } : undefined);
    await writeAudit({
      actor,
      categoryId: category._id,
      action: "category.deactivated",
      requestId,
      before: { isActive: true },
      after: { isActive: false },
      session,
    });
  });
}
