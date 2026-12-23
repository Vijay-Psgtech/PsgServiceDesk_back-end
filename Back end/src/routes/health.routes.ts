import { Router } from "express";
import { getLiveness, getReadinessStatus } from "../controllers/health.controller.js";

export const healthRoutes = Router();

healthRoutes.get("/health", getLiveness);
healthRoutes.get("/health/ready", getReadinessStatus);
