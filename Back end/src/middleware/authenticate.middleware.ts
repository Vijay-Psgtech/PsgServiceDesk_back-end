import type { RequestHandler } from "express";
import jwt, { type JwtPayload } from "jsonwebtoken";
import { UserModel } from "../models/index.js";
import { config } from "../config/api-config.js";
import { Unauthorized } from "../lib/app-error.js";
import { asyncHandler } from "./async-handler.js";

function isJwtPayload(value: string | JwtPayload): value is JwtPayload {
  return typeof value !== "string" && typeof value.sub === "string";
}

export const authenticate: RequestHandler = asyncHandler(async (request, _response, next) => {
  const authorization = request.get("authorization");
  const match = authorization?.match(/^Bearer\s+([^\s]+)$/i);
  if (!match) throw new Unauthorized("A valid access token is required.");

  let payload: string | JwtPayload;
  try {
    payload = jwt.verify(match[1], config.JWT_ACCESS_SECRET, { algorithms: ["HS256"] });
  } catch {
    throw new Unauthorized("A valid access token is required.");
  }
  if (!isJwtPayload(payload) || typeof payload.role !== "string") {
    throw new Unauthorized("A valid access token is required.");
  }

  const user = await UserModel.findById(payload.sub).select(
    "institutionId fullName email role departmentId isActive tokensValidAfter",
  );
  if (!user || !user.isActive || user.role !== payload.role) {
    throw new Unauthorized("A valid access token is required.");
  }

  const issuedAt = payload.iat;
  if (
    user.tokensValidAfter &&
    (typeof issuedAt !== "number" || issuedAt * 1000 <= user.tokensValidAfter.getTime())
  ) {
    throw new Unauthorized("A valid access token is required.");
  }

  request.user = {
    id: user._id.toString(),
    institutionId: user.institutionId,
    fullName: user.fullName,
    email: user.email ?? null,
    role: user.role,
    departmentId: user.departmentId?.toString() ?? null,
  };
  next();
});
