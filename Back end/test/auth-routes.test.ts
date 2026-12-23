import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app-factory.js";

const app = createApp();

describe("versioned authentication routes", () => {
  it("rejects role selection during requester self-registration", async () => {
    const response = await request(app).post("/api/v1/auth/register").send({
      fullName: "Example Requester",
      email: "requester@example.com",
      password: "example-password-123",
      role: "admin",
    });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe("VALIDATION_ERROR");
    expect(response.body.fieldErrors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "body" })]),
    );
  });

  it("protects the current-user route and logout-all", async () => {
    const meResponse = await request(app).get("/api/v1/auth/me");
    const logoutResponse = await request(app).post("/api/v1/auth/logout-all").send({});

    expect(meResponse.status).toBe(401);
    expect(logoutResponse.status).toBe(401);
    expect(meResponse.body.code).toBe("UNAUTHORIZED");
    expect(logoutResponse.body.code).toBe("UNAUTHORIZED");
  });

  it("rejects malformed requests before invoking auth services", async () => {
    const loginResponse = await request(app)
      .post("/api/v1/auth/login")
      .send({ empId: "", password: "" });
    const resetResponse = await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ token: "short", password: "example-password-123" });

    expect(loginResponse.status).toBe(400);
    expect(loginResponse.body.code).toBe("VALIDATION_ERROR");
    expect(resetResponse.status).toBe(400);
    expect(resetResponse.body.code).toBe("VALIDATION_ERROR");
  });
});
