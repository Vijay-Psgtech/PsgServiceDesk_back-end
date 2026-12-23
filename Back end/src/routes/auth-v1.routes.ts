import { Router } from "express";
import {
  forgotPasswordRequestSchema,
  loginRequestSchema,
  logoutAllRequestSchema,
  logoutRequestSchema,
  refreshRequestSchema,
  registerRequestSchema,
  resendVerificationRequestSchema,
  resetPasswordRequestSchema,
  verifyEmailRequestSchema,
} from "@servicedesk/shared";
import { authenticate } from "../middleware/authenticate.middleware.js";
import { authRateLimiter } from "../middleware/rate-limit.js";
import { validate } from "../middleware/request-validation.js";
import {
  forgotPasswordController,
  loginController,
  logoutAllController,
  logoutController,
  meController,
  refreshController,
  registerController,
  resendVerificationController,
  resetPasswordController,
  verifyEmailController,
} from "../controllers/auth-v1.controller.js";

export const authV1Routes = Router();

authV1Routes.use(authRateLimiter);
authV1Routes.post("/register", validate({ body: registerRequestSchema }), registerController);
authV1Routes.post("/login", validate({ body: loginRequestSchema }), loginController);
authV1Routes.post("/refresh", validate({ body: refreshRequestSchema }), refreshController);
authV1Routes.post("/logout", validate({ body: logoutRequestSchema }), logoutController);
authV1Routes.post(
  "/logout-all",
  authenticate,
  validate({ body: logoutAllRequestSchema }),
  logoutAllController,
);
authV1Routes.post(
  "/forgot-password",
  validate({ body: forgotPasswordRequestSchema }),
  forgotPasswordController,
);
authV1Routes.post(
  "/reset-password",
  validate({ body: resetPasswordRequestSchema }),
  resetPasswordController,
);
authV1Routes.post(
  "/verify-email",
  validate({ body: verifyEmailRequestSchema }),
  verifyEmailController,
);
authV1Routes.post(
  "/resend-verification",
  validate({ body: resendVerificationRequestSchema }),
  resendVerificationController,
);
authV1Routes.get("/me", authenticate, meController);
