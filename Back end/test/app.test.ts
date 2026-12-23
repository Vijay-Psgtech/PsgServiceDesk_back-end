import { Router } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { loginRequestSchema } from "@servicedesk/shared";
import { createApp } from "../src/app-factory.js";
import { asyncHandler } from "../src/middleware/async-handler.js";
import { validate } from "../src/middleware/request-validation.js";
import { Conflict } from "../src/lib/app-error.js";
import { createPaginatedResponse, sendSuccess } from "../src/lib/response.js";

const probeRoutes = Router();

probeRoutes.post("/probe/validation", validate({ body: loginRequestSchema }), (request, response) =>
  sendSuccess(response, {
    accepted: true,
    empId: request.body.empId,
  }),
);
probeRoutes.get(
  "/probe/conflict",
  asyncHandler(async () => {
    throw new Conflict("This operation conflicts with the current state.");
  }),
);

const app = createApp({ additionalRoutes: probeRoutes });

describe("API foundation app", () => {
  it("serves liveness without requiring a database connection", async () => {
    const response = await request(app).get("/health");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ok" });
    expect(response.headers["x-request-id"]).toBeTruthy();
  });

  it("serves readiness using the current database connection state", async () => {
    const response = await request(app).get("/health/ready");
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: "not_ready",
      checks: { database: "disconnected" },
    });
  });

  it("allows the institution header in CORS preflight requests", async () => {
    const response = await request(app)
      .options("/api/auth/me")
      .set("Access-Control-Request-Method", "GET")
      .set("Access-Control-Request-Headers", "authorization,x-institution-id");

    expect(response.status).toBe(204);
    expect(response.headers["access-control-allow-headers"]).toContain(
      "X-Institution-ID",
    );
  });

  it("returns a standard 404 response for unknown routes", async () => {
    const response = await request(app).get("/not-a-route");
    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      code: "NOT_FOUND",
      message: "Route not found.",
    });
  });

  it("returns field-level errors for invalid request bodies", async () => {
    const response = await request(app).post("/probe/validation").send({ empId: "", password: "" });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe("VALIDATION_ERROR");
    expect(response.body.fieldErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "body.empId" }),
        expect.objectContaining({ field: "body.password" }),
      ]),
    );
  });

  it("uses the parsed request values in the controller", async () => {
    const response = await request(app)
      .post("/probe/validation")
      .send({ empId: " EMP-1 ", password: "example-password" });

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ accepted: true, empId: "EMP-1" });
  });

  it("rejects request bodies containing MongoDB operator keys", async () => {
    const response = await request(app)
      .post("/probe/validation")
      .send({ $where: "this.password.length > 0" });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: "BAD_REQUEST",
      fieldErrors: [expect.objectContaining({ field: "body.$where" })],
    });
  });

  it("maps AppError exceptions to their status and standard error shape", async () => {
    const response = await request(app).get("/probe/conflict");
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: "CONFLICT",
      message: "This operation conflicts with the current state.",
    });
  });

  it("returns a valid incoming request ID in the response header", async () => {
    const response = await request(app).get("/health").set("x-request-id", "api-test-123");

    expect(response.headers["x-request-id"]).toBe("api-test-123");
  });

  it("builds paginated responses with the shared pagination metadata shape", () => {
    expect(createPaginatedResponse([{ id: "ticket-1" }], 2, 10, 21)).toEqual({
      items: [{ id: "ticket-1" }],
      pagination: {
        page: 2,
        limit: 10,
        totalItems: 21,
        totalPages: 3,
      },
    });
  });
});
