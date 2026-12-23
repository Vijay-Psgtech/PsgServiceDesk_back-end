import { rateLimit } from "express-rate-limit";
import { config } from "../config/api-config.js";

function createLimiter(windowMs: number, limit: number) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler(_request, response) {
      response.status(429).json({
        code: "TOO_MANY_REQUESTS",
        message: "Too many requests. Please try again later.",
      });
    },
  });
}

export const generalRateLimiter = rateLimit({
  windowMs: config.RATE_LIMIT_WINDOW_MS,
  limit: config.RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (request) => request.path === "/health" || request.path === "/health/ready",
  handler(_request, response) {
    response.status(429).json({
      code: "TOO_MANY_REQUESTS",
      message: "Too many requests. Please try again later.",
    });
  },
});

export const authRateLimiter = createLimiter(
  config.AUTH_RATE_LIMIT_WINDOW_MS,
  config.AUTH_RATE_LIMIT_MAX,
);
