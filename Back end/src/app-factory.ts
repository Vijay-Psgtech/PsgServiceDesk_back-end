import cors from "cors";
import express, { type Express, type Router } from "express";
import helmet from "helmet";
import { config } from "./config/api-config.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { noSqlInjectionGuard } from "./middleware/no-sql-injection.js";
import { generalRateLimiter } from "./middleware/rate-limit.js";
import { requestLogger } from "./lib/logger.js";
import { Forbidden } from "./lib/app-error.js";
import { apiRoutes } from "./routes/api.routes.js";

export interface CreateAppOptions {
  additionalRoutes?: Router;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", config.TRUST_PROXY);
  app.use(requestLogger);
  app.use(helmet());
  app.use(
    cors({
      credentials: true,
      methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Authorization",
        "Content-Type",
        "X-Institution-ID",
        "X-Request-Id",
      ],
      origin(origin, callback) {
        if (!origin || config.CORS_ORIGINS.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new Forbidden("Origin is not allowed by CORS."));
      },
    }),
  );
  app.use(generalRateLimiter);
  app.use(express.json({ limit: config.JSON_BODY_LIMIT }));
  app.use(noSqlInjectionGuard);
  app.use(apiRoutes);
  if (options.additionalRoutes) app.use(options.additionalRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export const app = createApp();
