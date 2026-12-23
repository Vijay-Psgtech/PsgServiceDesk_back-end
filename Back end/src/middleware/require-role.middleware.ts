import type { RequestHandler } from "express";
import type { UserRole } from "@servicedesk/shared";
import { Forbidden, Unauthorized } from "../lib/app-error.js";

export function requireRole(...roles: UserRole[]): RequestHandler {
  return (request, _response, next) => {
    if (!request.user) {
      next(new Unauthorized());
      return;
    }
    if (!roles.includes(request.user.role)) {
      next(new Forbidden());
      return;
    }
    next();
  };
}
