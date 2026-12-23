const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const test = require("node:test");
const WebSocket = require("ws");

const dbModule = require("../src/db");
const env = require("../src/config/env");

dbModule.getDb = () => ({
  collection(name) {
    assert.equal(name, "users");
    return {
      async findOne(filter) {
        return filter._id === 7 ? { _id: 7, tokenVersion: 0 } : null;
      },
    };
  },
});
dbModule.withInstitution = (_institutionId, operation) => operation();

const { attachRealtime, broadcastInvalidation } = require("../src/services/realtime.service");

function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    socket.once("message", (data) => resolve(data.toString()));
    socket.once("error", reject);
  });
}

function noMessageFor(socket, milliseconds) {
  return new Promise((resolve) => {
    const onMessage = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      resolve(true);
    }, milliseconds);
    socket.once("message", onMessage);
  });
}

test("realtime connections authenticate and receive tenant invalidations", async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const realtime = attachRealtime(server);
  const token = jwt.sign(
    { institutionId: env.DEFAULT_INSTITUTION, tokenVersion: 0 },
    env.JWT_SECRET,
    { subject: "7", expiresIn: "1m" },
  );
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/realtime`, [
    "service-desk",
    `auth.${token}`,
    `institution.${env.DEFAULT_INSTITUTION}`,
  ]);

  try {
    const readyMessage = nextMessage(client);
    await new Promise((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    assert.deepEqual(JSON.parse(await readyMessage), { type: "ready" });

    const invalidation = nextMessage(client);
    broadcastInvalidation(env.DEFAULT_INSTITUTION);
    assert.deepEqual(JSON.parse(await invalidation), { type: "invalidate" });
    broadcastInvalidation("another-institution");
    assert.equal(await noMessageFor(client, 30), true);
  } finally {
    client.close();
    realtime.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("realtime rejects unconfigured institutions", async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const realtime = attachRealtime(server);
  const token = jwt.sign({ institutionId: "unknown", tokenVersion: 0 }, env.JWT_SECRET, {
    subject: "7",
    expiresIn: "1m",
  });
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/realtime`, [
    "service-desk",
    `auth.${token}`,
    "institution.unknown",
  ]);

  try {
    const statusCode = await new Promise((resolve, reject) => {
      client.once("unexpected-response", (_request, response) => {
        resolve(response.statusCode);
        response.resume();
      });
      client.once("error", reject);
    });
    assert.equal(statusCode, 401);
  } finally {
    client.close();
    realtime.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
