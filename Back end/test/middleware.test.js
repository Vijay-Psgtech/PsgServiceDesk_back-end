const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const multer = require("multer");

const app = require("../src/app");
const { createCorsOptions } = require("../src/middleware/cors");
const { requireInstitution } = require("../src/middleware/institution");
const { listInstitutions } = require("../src/db");
const env = require("../src/config/env");
const { errorHandler } = require("../src/middleware/error");
const { badRequest } = require("../src/utils/errors");
const { browserSessionCsrfGuard } = require("../src/middleware/auth");

function invokeErrorHandler(error) {
  let statusCode;
  let body;
  const response = {
    status(status) {
      statusCode = status;
      return this;
    },
    json(value) {
      body = value;
      return this;
    },
  };

  errorHandler(error, {}, response, () => {});
  return { statusCode, body };
}

test("upload size errors return a safe client error response", () => {
  const response = invokeErrorHandler(new multer.MulterError("LIMIT_FILE_SIZE"));

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "UPLOAD_ERROR");
  assert.equal(response.body.message, "Each attachment must be 5 MB or smaller");
});

test("upload count and unexpected-field errors return actionable messages", () => {
  const countError = invokeErrorHandler(
    new multer.MulterError("LIMIT_FILE_COUNT"),
  );
  const fieldError = invokeErrorHandler(
    new multer.MulterError("LIMIT_UNEXPECTED_FILE"),
  );

  assert.equal(countError.body.message, "You can attach up to 5 files");
  assert.equal(
    fieldError.body.message,
    "An unexpected attachment field was received",
  );
});

test("unsupported attachment types preserve the validation error response", () => {
  const response = invokeErrorHandler(
    badRequest("Only PNG, JPG, or PDF attachments are allowed"),
  );

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "BAD_REQUEST");
  assert.equal(response.body.message, "Only PNG, JPG, or PDF attachments are allowed");
});

test("production CORS allows only configured origins and non-browser clients", () => {
  const options = createCorsOptions({
    NODE_ENV: "production",
    corsOrigins: ["https://desk.example.org"],
  });
  assert.ok(options.allowedHeaders.includes("X-Institution-ID"));
  const checkOrigin = (origin) =>
    new Promise((resolve, reject) => {
      options.origin(origin, (error, allowed) => {
        if (error) reject(error);
        else resolve(allowed);
      });
    });

  return Promise.all([
    checkOrigin("https://desk.example.org"),
    checkOrigin("https://attacker.example"),
    checkOrigin(undefined),
  ]).then(([allowed, rejected, native]) => {
    assert.equal(allowed, true);
    assert.equal(rejected, false);
    assert.equal(native, true);
  });
});

test("browser cookie writes require a same-host development Origin", () => {
  let accepted;
  browserSessionCsrfGuard(
    {
      method: "POST",
      headers: { cookie: "sd_session=opaque", origin: "http://localhost:8081" },
      hostname: "localhost",
    },
    {},
    (error) => { accepted = error ?? true; },
  );
  assert.equal(accepted, true);

  let rejected;
  browserSessionCsrfGuard(
    {
      method: "PATCH",
      headers: { cookie: "sd_session=opaque", origin: "http://attacker.example" },
      hostname: "localhost",
    },
    {},
    (error) => { rejected = error; },
  );
  assert.equal(rejected.status, 403);
});

test("institution middleware rejects institutions that are not configured", () => {
  let receivedError;
  requireInstitution(
    { get: () => "not-configured", path: "/auth/login" },
    {},
    (error) => {
      receivedError = error;
    },
  );

  assert.equal(receivedError.status, 400);
});

test("health and not-found routes respond over HTTP", async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    const health = await fetch(`${origin}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const institutions = await fetch(`${origin}/api/institutions`);
    assert.equal(institutions.status, 200);
    assert.deepEqual(await institutions.json(), {
      institutions: listInstitutions(),
    });

    const preflight = await fetch(`${origin}/api/auth/me`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:8081",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization,x-institution-id",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      "http://localhost:8081",
    );
    assert.match(
      preflight.headers.get("access-control-allow-headers") ?? "",
      /x-institution-id/i,
    );

    const me = await fetch(`${origin}/api/auth/me`, {
      headers: { "X-Institution-ID": env.DEFAULT_INSTITUTION },
    });
    assert.equal(me.status, 401);
    assert.equal((await me.json()).code, "UNAUTHORIZED");

    const protectedUnknown = await fetch(`${origin}/api/missing`, {
      headers: { "X-Institution-ID": env.DEFAULT_INSTITUTION },
    });
    assert.equal(protectedUnknown.status, 401);
    assert.equal((await protectedUnknown.json()).code, "UNAUTHORIZED");

    const missing = await fetch(`${origin}/missing`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, "NOT_FOUND");
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
