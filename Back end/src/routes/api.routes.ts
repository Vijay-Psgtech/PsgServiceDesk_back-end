import { Router } from "express";
import { authV1Routes } from "./auth-v1.routes.js";
import { categoryV1Routes } from "./category-v1.routes.js";
import { healthRoutes } from "./health.routes.js";
import { ticketV1Routes } from "./ticket-v1.routes.js";

export const apiRoutes = Router();

apiRoutes.use(healthRoutes);
apiRoutes.use("/api/v1/auth", authV1Routes);
apiRoutes.use("/api/v1/categories", categoryV1Routes);
apiRoutes.use("/api/v1/tickets", ticketV1Routes);
