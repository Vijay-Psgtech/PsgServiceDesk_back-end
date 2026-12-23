import type { RequestHandler } from "express";
import { getReadiness } from "../services/health.service.js";

export const getLiveness: RequestHandler = (_request, response) => {
  response.status(200).json({ status: "ok" });
};

export const getReadinessStatus: RequestHandler = (_request, response) => {
  const readiness = getReadiness();
  response.status(readiness.ready ? 200 : 503).json({
    status: readiness.ready ? "ok" : "not_ready",
    checks: { database: readiness.database },
  });
};
