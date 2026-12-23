import { paginationMetadataSchema, type PaginatedResponse } from "@servicedesk/shared";
import type { Response } from "express";

export interface SuccessResponse<T> {
  data: T;
}

export function sendSuccess<T>(
  response: Response,
  data: T,
  statusCode = 200,
): Response<SuccessResponse<T>> {
  return response.status(statusCode).json({ data });
}

export function createPaginatedResponse<T>(
  items: T[],
  page: number,
  limit: number,
  totalItems: number,
): PaginatedResponse<T> {
  const pagination = paginationMetadataSchema.parse({
    page,
    limit,
    totalItems,
    totalPages: totalItems === 0 ? 0 : Math.ceil(totalItems / limit),
  });
  return { items, pagination };
}

export function sendPaginated<T>(
  response: Response,
  items: T[],
  page: number,
  limit: number,
  totalItems: number,
): Response<PaginatedResponse<T>> {
  return response.status(200).json(createPaginatedResponse(items, page, limit, totalItems));
}
