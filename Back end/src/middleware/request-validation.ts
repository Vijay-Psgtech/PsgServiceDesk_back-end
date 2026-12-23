import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ZodIssue, ZodType } from "zod";
import type { FieldError } from "@servicedesk/shared";

type RequestPart = "body" | "query" | "params";

export type RequestSchemas = Partial<Record<RequestPart, ZodType>>;

function replaceRequestPart(request: Request, part: RequestPart, value: unknown): void {
  Object.defineProperty(request, part, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

function formatFieldErrors(part: RequestPart, issues: readonly ZodIssue[]): FieldError[] {
  return issues.map((issue) => {
    const suffix = issue.path.map(String).join(".");
    return {
      field: suffix ? `${part}.${suffix}` : part,
      message: issue.message,
    };
  });
}

export function validate(schemas: RequestSchemas): RequestHandler {
  return (request: Request, response: Response, next: NextFunction) => {
    const parsedValues: Partial<Record<RequestPart, unknown>> = {};
    const fieldErrors: FieldError[] = [];

    for (const part of ["body", "query", "params"] as const) {
      const schema = schemas[part];
      if (!schema) continue;

      const result = schema.safeParse(request[part]);
      if (result.success) {
        parsedValues[part] = result.data;
      } else {
        fieldErrors.push(...formatFieldErrors(part, result.error.issues));
      }
    }

    if (fieldErrors.length > 0) {
      response.status(400).json({
        code: "VALIDATION_ERROR",
        message: "Request validation failed.",
        fieldErrors,
      });
      return;
    }

    for (const part of ["body", "query", "params"] as const) {
      if (Object.hasOwn(parsedValues, part)) {
        replaceRequestPart(request, part, parsedValues[part]);
      }
    }
    next();
  };
}
