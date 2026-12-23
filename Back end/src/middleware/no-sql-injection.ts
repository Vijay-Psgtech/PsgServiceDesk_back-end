import type { RequestHandler } from "express";
import { BadRequest } from "../lib/app-error.js";

const forbiddenPropertyNames = new Set(["__proto__", "prototype", "constructor"]);

function findUnsafeKey(
  value: unknown,
  path = "",
  seen = new WeakSet<object>(),
): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const unsafePath = findUnsafeKey(value[index], `${path}[${index}]`, seen);
      if (unsafePath) return unsafePath;
    }
    return undefined;
  }

  for (const [key, nestedValue] of Object.entries(value)) {
    const keyPath = path ? `${path}.${key}` : key;
    if (key.startsWith("$") || key.includes(".") || forbiddenPropertyNames.has(key)) {
      return keyPath;
    }
    const unsafePath = findUnsafeKey(nestedValue, keyPath, seen);
    if (unsafePath) return unsafePath;
  }

  return undefined;
}

export const noSqlInjectionGuard: RequestHandler = (request, _response, next) => {
  for (const part of ["body", "query", "params"] as const) {
    const unsafePath = findUnsafeKey(request[part], part);
    if (unsafePath) {
      next(
        new BadRequest("Request contains a prohibited key.", [
          {
            field: unsafePath,
            message: "Keys starting with '$' or containing '.' are not allowed.",
          },
        ]),
      );
      return;
    }
  }
  next();
};
