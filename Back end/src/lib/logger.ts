import { randomUUID } from "node:crypto";
import pino from "pino";
import pinoHttp from "pino-http";
import { config } from "../config/api-config.js";

export const logger = pino({
  level: config.LOG_LEVEL,
  redact: {
    paths: [
      "password",
      "*.password",
      "currentPassword",
      "*.currentPassword",
      "newPassword",
      "*.newPassword",
      "token",
      "*.token",
      "accessToken",
      "*.accessToken",
      "refreshToken",
      "*.refreshToken",
      "secret",
      "*.secret",
      "req.headers.authorization",
      "req.headers.cookie",
      'req.headers["x-api-key"]',
      "req.body.password",
      "req.body.currentPassword",
      "req.body.newPassword",
      "req.body.token",
      "req.body.accessToken",
      "req.body.refreshToken",
      "req.body.resetToken",
      "req.body.secret",
      'res.headers["set-cookie"]',
    ],
    censor: "[REDACTED]",
  },
  ...(config.NODE_ENV === "development"
    ? {
        transport: {
          target: "pino-pretty",
          options: {
            colorize: true,
            translateTime: "SYS:standard",
            ignore: "pid,hostname",
          },
        },
      }
    : {}),
});

function isValidRequestId(value: string): boolean {
  return value.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(value);
}

export const requestLogger = pinoHttp({
  logger,
  genReqId(request, response) {
    const incoming = request.headers["x-request-id"];
    const requestId =
      typeof incoming === "string" && isValidRequestId(incoming) ? incoming : randomUUID();
    response.setHeader("x-request-id", requestId);
    return requestId;
  },
  customProps: (request) => ({ requestId: request.id }),
  customLogLevel(_request, response, error) {
    const statusCode = response.statusCode ?? 200;
    if (error || statusCode >= 500) return "error";
    if (statusCode >= 400) return "warn";
    return "info";
  },
});
