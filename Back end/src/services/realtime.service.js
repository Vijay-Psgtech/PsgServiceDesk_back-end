const jwt = require("jsonwebtoken");
const WebSocket = require("ws");
const env = require("../config/env");
const { getDb, withInstitution } = require("../db");

const clientsByInstitution = new Map();
const protocolName = "service-desk";

function rejectUpgrade(socket, status, message) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function parseProtocols(header) {
  const protocols = (header ?? "")
    .split(",")
    .map((value) => value.trim());
  const token = protocols.find((value) => value.startsWith("auth."));
  const institution = protocols.find((value) =>
    value.startsWith("institution."),
  );
  return {
    token: token?.slice("auth.".length),
    institutionId: institution?.slice("institution.".length),
    requestedProtocols: protocols,
  };
}

function registerClient(institutionId, socket) {
  const clients = clientsByInstitution.get(institutionId) ?? new Set();
  clients.add(socket);
  clientsByInstitution.set(institutionId, clients);
  socket.on("close", () => {
    clients.delete(socket);
    if (!clients.size) clientsByInstitution.delete(institutionId);
  });
}

async function authorizeConnection(token, institutionId) {
  const institution = env.institutions.find(({ id }) => id === institutionId);
  if (!institution) return false;

  let payload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET);
  } catch {
    return false;
  }

  if (payload.institutionId !== institutionId) return false;
  const userId = Number(payload.sub);
  if (!Number.isSafeInteger(userId) || userId < 1) return false;

  return withInstitution(institutionId, async () => {
    const user = await getDb()
      .collection("users")
      .findOne({ _id: userId }, { projection: { tokenVersion: 1 } });
    return Boolean(
      user && (payload.tokenVersion ?? 0) === (user.tokenVersion ?? 0),
    );
  });
}

function attachRealtime(server) {
  const webSocketServer = new WebSocket.Server({
    noServer: true,
    handleProtocols(protocols) {
      return protocols.has(protocolName) ? protocolName : false;
    },
    maxPayload: 1024,
  });

  server.on("upgrade", (request, socket, head) => {
    let url;
    try {
      url = new URL(request.url, "http://localhost");
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    if (url.pathname !== "/api/realtime") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    const origin = request.headers.origin;
    if (
      origin &&
      env.NODE_ENV === "production" &&
      !env.corsOrigins.includes(origin)
    ) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    const { token, institutionId, requestedProtocols } = parseProtocols(
      request.headers["sec-websocket-protocol"],
    );
    if (
      !token ||
      !institutionId ||
      !requestedProtocols.includes(protocolName)
    ) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    authorizeConnection(token, institutionId)
      .then((authorized) => {
        if (!authorized || socket.destroyed) {
          rejectUpgrade(socket, 401, "Unauthorized");
          return;
        }
        webSocketServer.handleUpgrade(request, socket, head, (client) => {
          client.institutionId = institutionId;
          registerClient(institutionId, client);
          client.send(JSON.stringify({ type: "ready" }));
          webSocketServer.emit("connection", client, request);
        });
      })
      .catch((error) => {
        console.error("Could not authorize a realtime connection:", error);
        rejectUpgrade(socket, 500, "Internal Server Error");
      });
  });

  const heartbeat = setInterval(() => {
    for (const client of webSocketServer.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 30_000);

  webSocketServer.on("connection", (client) => {
    client.isAlive = true;
    client.on("pong", () => {
      client.isAlive = true;
    });
  });

  webSocketServer.on("close", () => clearInterval(heartbeat));

  return {
    close() {
      clearInterval(heartbeat);
      for (const client of webSocketServer.clients) client.close();
      webSocketServer.close();
    },
  };
}

function broadcastInvalidation(institutionId) {
  const clients = clientsByInstitution.get(institutionId);
  if (!clients?.size) return;
  const message = JSON.stringify({ type: "invalidate" });
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) client.send(message);
  }
}

module.exports = { attachRealtime, broadcastInvalidation };
