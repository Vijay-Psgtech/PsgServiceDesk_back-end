import mongoose from "mongoose";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import type { FieldError } from "@servicedesk/shared";
import { AppError, NotFound } from "../lib/app-error.js";

interface DuplicateKeyError extends Error {
  code: 11000;
  keyPattern?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getValidationFieldErrors(error: ZodError): FieldError[] {
  return error.issues.map((issue) => ({
    field: issue.path.map(String).join(".") || "request",
    message: issue.message,
  }));
}

function isDuplicateKeyError(error: unknown): error is DuplicateKeyError {
  return isRecord(error) && error.code === 11000 && error instanceof Error;
}

function duplicateKeyFieldErrors(error: DuplicateKeyError): FieldError[] {
  const field = Object.keys(error.keyPattern ?? {})[0] ?? "record";
  return [{ field, message: "A record with these values already exists." }];
}

export const notFoundHandler: RequestHandler = (_request, _response, next) => {
  next(new NotFound("Route not found."));
};

export const errorHandler: ErrorRequestHandler = (error: unknown, request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }

  const requestId = request.id;
  request.log.error({ err: error, requestId }, "API request failed");

  if (error instanceof AppError) {
    response.status(error.statusCode).json({
      code: error.code,
      message: error.message,
      ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}),
    });
    return;
  }

  if (error instanceof ZodError) {
    response.status(400).json({
      code: "VALIDATION_ERROR",
      message: "Request validation failed.",
      fieldErrors: getValidationFieldErrors(error),
    });
    return;
  }

  if (error instanceof mongoose.Error.ValidationError) {
    response.status(422).json({
      code: "VALIDATION_ERROR",
      message: "The submitted data is invalid.",
      fieldErrors: Object.entries(error.errors).map(([field]) => ({
        field,
        message: "Invalid value.",
      })),
    });
    return;
  }

  if (error instanceof mongoose.Error.CastError) {
    response.status(400).json({
      code: "INVALID_VALUE",
      message: "A request value has an invalid format.",
      fieldErrors: [{ field: error.path, message: "Invalid value." }],
    });
    return;
  }

  if (isDuplicateKeyError(error)) {
    response.status(409).json({
      code: "CONFLICT",
      message: "A record with these values already exists.",
      fieldErrors: duplicateKeyFieldErrors(error),
    });
    return;
  }

  if (isRecord(error) && error.type === "entity.too.large") {
    response.status(413).json({
      code: "PAYLOAD_TOO_LARGE",
      message: "Request body is too large.",
    });
    return;
  }

  if (isRecord(error) && error.type === "entity.parse.failed") {
    response.status(400).json({
      code: "INVALID_JSON",
      message: "Request body contains invalid JSON.",
    });
    return;
  }

  response.status(500).json({
    code: "INTERNAL_SERVER_ERROR",
    message: "Internal server error.",
  });
};
