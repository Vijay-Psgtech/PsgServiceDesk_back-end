import type { RequestHandler } from "express";
import {
  authResponseSchema,
  userPublicProfileSchema,
  type ForgotPasswordRequest,
  type LoginRequest,
  type LogoutRequest,
  type RegisterRequest,
  type RefreshRequest,
  type ResendVerificationRequest,
  type ResetPasswordRequest,
  type VerifyEmailRequest,
} from "@servicedesk/shared";
import { Unauthorized } from "../lib/app-error.js";
import { sendSuccess } from "../lib/response.js";
import { asyncHandler } from "../middleware/async-handler.js";
import {
  forgotPassword,
  getCurrentUser,
  login,
  logout,
  logoutAll,
  refresh,
  register,
  resendVerification,
  resetPassword,
  verifyEmail,
} from "../services/auth-v1.service.js";

function requestContext(request: Parameters<RequestHandler>[0]) {
  return { requestId: String(request.id) };
}

export const registerController: RequestHandler = asyncHandler(async (request, response) => {
  const result = await register(
    request.body as RegisterRequest,
    request.get("user-agent"),
    requestContext(request),
  );
  return sendSuccess(response, authResponseSchema.parse(result), 201);
});

export const loginController: RequestHandler = asyncHandler(async (request, response) => {
  const result = await login(
    request.body as LoginRequest,
    request.get("user-agent"),
    requestContext(request),
  );
  return sendSuccess(response, authResponseSchema.parse(result));
});

export const refreshController: RequestHandler = asyncHandler(async (request, response) => {
  const result = await refresh(
    (request.body as RefreshRequest).refreshToken,
    request.get("user-agent"),
    requestContext(request),
  );
  return sendSuccess(response, authResponseSchema.parse(result));
});

export const logoutController: RequestHandler = asyncHandler(async (request, response) => {
  await logout((request.body as LogoutRequest).refreshToken, requestContext(request));
  return sendSuccess(response, { message: "Logged out." });
});

export const logoutAllController: RequestHandler = asyncHandler(async (request, response) => {
  if (!request.user) throw new Unauthorized();
  await logoutAll(request.user.id, requestContext(request));
  return sendSuccess(response, { message: "All sessions have been revoked." });
});

export const forgotPasswordController: RequestHandler = asyncHandler(async (request, response) => {
  const result = await forgotPassword((request.body as ForgotPasswordRequest).empId);
  return sendSuccess(response, result);
});

export const resetPasswordController: RequestHandler = asyncHandler(async (request, response) => {
  const body = request.body as ResetPasswordRequest;
  await resetPassword(body.token, body.password, requestContext(request));
  return sendSuccess(response, { message: "Password has been reset." });
});

export const verifyEmailController: RequestHandler = asyncHandler(async (request, response) => {
  await verifyEmail((request.body as VerifyEmailRequest).token);
  return sendSuccess(response, { verified: true });
});

export const resendVerificationController: RequestHandler = asyncHandler(
  async (request, response) => {
    const result = await resendVerification((request.body as ResendVerificationRequest).email);
    return sendSuccess(response, result);
  },
);

export const meController: RequestHandler = asyncHandler(async (request, response) => {
  if (!request.user) throw new Unauthorized();
  const profile = userPublicProfileSchema.parse(getCurrentUser(request.user));
  return sendSuccess(response, profile);
});
