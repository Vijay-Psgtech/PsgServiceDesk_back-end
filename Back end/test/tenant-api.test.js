const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const test = require("node:test");
const jwt = require("jsonwebtoken");
const request = require("supertest");
const { MongoMemoryServer } = require("mongodb-memory-server-core");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "tenant-api-test-secret-with-enough-distinct-characters-012345";
process.env.MONGODB_DB = "service_desk_api_tenant_test";
process.env.DEFAULT_INSTITUTION = "tenant-alpha";
process.env.INSTITUTIONS = JSON.stringify([
  { id: "tenant-alpha", name: "Alpha", timezone: "UTC" },
  { id: "tenant-beta", name: "Beta", timezone: "UTC" },
]);
process.env.CORS_ORIGINS = "";

let dbModule;
let env;
let app;
let attachmentStorage;
let runWithJobLease;

function token(institutionId, userId = 1) {
  return jwt.sign({ institutionId, tokenVersion: 0 }, env.JWT_SECRET, {
    subject: String(userId),
    expiresIn: "5m",
  });
}

function authorized(institutionId, userId = 1) {
  return {
    get(path) {
      return request(app)
        .get(path)
        .set("X-Institution-ID", institutionId)
        .set("Authorization", `Bearer ${token(institutionId, userId)}`);
    },
  };
}

function parseBuffer(response, callback) {
  const chunks = [];
  response.on("data", (chunk) => chunks.push(chunk));
  response.on("end", () => callback(null, Buffer.concat(chunks)));
}

async function seedInstitution(institutionId, code, storageKey) {
  await dbModule.withInstitution(institutionId, async () => {
    const db = dbModule.getDb();
    await db.collection("users").insertMany([
      {
        _id: 1,
        empId: `ADMIN-${institutionId}`,
        empIdNormalized: `admin-${institutionId}`,
        name: `Admin ${institutionId}`,
        role: "admin",
        tokenVersion: 0,
      },
      {
        _id: 2,
        empId: `USER-${institutionId}`,
        empIdNormalized: `user-${institutionId}`,
        name: `Requester ${institutionId}`,
        role: "user",
        tokenVersion: 0,
      },
      {
        _id: 3,
        empId: `AGENT-${institutionId}`,
        empIdNormalized: `agent-${institutionId}`,
        name: `Agent ${institutionId}`,
        role: "agent",
        departmentId: 1,
        tokenVersion: 0,
      },
    ]);
    await db.collection("departments").insertOne({ _id: 1, name: "IT" });
    await db.collection("categories").insertOne({ _id: 1, name: "Hardware" });
    await db.collection("services").insertOne({
      _id: 1,
      name: "Device support",
      categoryId: 1,
      departmentId: 1,
    });
    await db.collection("ticketOptions").insertOne({
      _id: "priorities",
      values: ["low", "medium", "high", "critical"],
    });
    await db.collection("tickets").insertOne({
      _id: 11,
      code,
      categoryId: 1,
      categoryName: "Hardware",
      serviceId: 1,
      serviceName: "Device support",
      departmentId: 1,
      departmentName: "IT",
      asset: "Existing device",
      description: null,
      priority: "medium",
      status: "open",
      createdById: 2,
      createdBy: { id: 2, name: `Requester ${institutionId}`, empId: `USER-${institutionId}` },
      assignedToId: 3,
      assignedTo: { id: 3, name: `Agent ${institutionId}`, empId: `AGENT-${institutionId}` },
      createdAt: new Date("2026-03-01T10:00:00.000Z"),
      updatedAt: new Date("2026-03-01T10:00:00.000Z"),
      attachments: [{ _id: 21, original: "evidence.png", mimetype: "image/png", storageKey }],
    });
    await db.collection("notifications").insertOne({
      _id: 31,
      userId: 2,
      title: `Notification ${institutionId}`,
      body: "Tenant-specific message",
      createdAt: new Date("2026-03-01T10:00:00.000Z"),
      readAt: null,
    });
  });
}

test(
  "legacy API routes, uploads, object keys, reports, and scheduled locks stay tenant-scoped",
  { timeout: 180_000 },
  async () => {
    const mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    let originalPutFile;
    let originalGetFileStream;
    const uploads = [];

    try {
      dbModule = require("../src/db");
      env = require("../src/config/env");
      app = require("../src/app");
      attachmentStorage = require("../src/services/attachment-storage.service");
      ({ runWithJobLease } = require("../src/services/job-lock.service"));
      originalPutFile = attachmentStorage.putFile;
      originalGetFileStream = attachmentStorage.getFileStream;
      await dbModule.connectDb();
      await seedInstitution("tenant-alpha", "ALPHA-001", "tenant-alpha/ticket-attachments/21");
      await seedInstitution("tenant-beta", "BETA-001", "tenant-alpha/ticket-attachments/21");

      attachmentStorage.getFileStream = async (institutionId, key) => {
        if (!key.startsWith(`${institutionId}/ticket-attachments/`)) {
          const error = new Error("Attachment not found");
          error.status = 404;
          error.code = "NOT_FOUND";
          throw error;
        }
        return Readable.from([`object-${institutionId}`]);
      };
      attachmentStorage.putFile = async (file) => {
        uploads.push({
          institutionId: file.institutionId,
          key: file.key,
          mimetype: file.mimetype,
          content: await require("node:fs/promises").readFile(file.path),
        });
      };

      for (const [institutionId, expectedCode] of [
        ["tenant-alpha", "ALPHA-001"],
        ["tenant-beta", "BETA-001"],
      ]) {
        const tickets = await authorized(institutionId).get("/api/tickets").query({ scope: "all" });
        assert.equal(tickets.status, 200);
        assert.deepEqual(
          tickets.body.data.map((ticket) => ticket.code),
          [expectedCode],
        );

        const users = await authorized(institutionId)
          .get("/api/admin/users")
          .query({ page: 1, limit: 1 });
        assert.equal(users.status, 200);
        assert.equal(users.body.total, 3);
        assert.equal(users.body.users[0].name, `Agent ${institutionId}`);
        const secondUserPage = await authorized(institutionId)
          .get("/api/admin/users")
          .query({ page: 2, limit: 1 });
        assert.equal(secondUserPage.status, 200);
        assert.equal(secondUserPage.body.page, 2);
        assert.equal(secondUserPage.body.users[0].name, `Requester ${institutionId}`);

        const agents = await authorized(institutionId)
          .get("/api/agents")
          .query({ page: 1, limit: 10 });
        assert.equal(agents.status, 200);
        assert.deepEqual(
          agents.body.agents.map((agent) => [agent.name, agent.activeTicketCount]),
          [[`Agent ${institutionId}`, 1]],
        );

        const report = await authorized(institutionId)
          .get("/api/admin/reports/tickets-sla")
          .query({ from: "2026-01-01", to: "2026-12-31", page: 1, limit: 10 });
        assert.equal(report.status, 200);
        assert.deepEqual(
          report.body.rows.map((row) => row.ticketCode),
          [expectedCode],
        );

        const notifications = await authorized(institutionId, 2).get("/api/notifications");
        assert.equal(notifications.status, 200);
        assert.deepEqual(
          notifications.body.notifications.map((item) => item.title),
          [`Notification ${institutionId}`],
        );
      }

      const alphaAttachment = await authorized("tenant-alpha")
        .get("/api/tickets/11/attachments/21")
        .buffer(true)
        .parse(parseBuffer);
      assert.equal(alphaAttachment.status, 200);
      assert.equal(alphaAttachment.body.toString(), "object-tenant-alpha");

      const crossTenantAttachment = await authorized("tenant-beta").get(
        "/api/tickets/11/attachments/21",
      );
      assert.equal(crossTenantAttachment.status, 404);

      const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
      const created = await request(app)
        .post("/api/tickets")
        .set("X-Institution-ID", "tenant-beta")
        .set("Authorization", `Bearer ${token("tenant-beta", 2)}`)
        .field("categoryId", "1")
        .field("serviceId", "1")
        .field("departmentId", "1")
        .field("asset", "New device")
        .field("priority", "medium")
        .attach("files", png, {
          filename: "image.bin",
          contentType: "application/octet-stream",
        });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(uploads.length, 1);
      assert.equal(uploads[0].institutionId, "tenant-beta");
      assert.equal(uploads[0].key.startsWith("tenant-beta/ticket-attachments/"), true);
      assert.equal(uploads[0].mimetype, "image/png");
      assert.equal(uploads[0].content.equals(png), true);

      await dbModule.withInstitution("tenant-alpha", async () => {
        const db = dbModule.getDb();
        await db.collection("users").insertOne({
          _id: 4,
          empId: "AGENT-SECOND-tenant-alpha",
          empIdNormalized: "agent-second-tenant-alpha",
          name: "Second agent tenant-alpha",
          role: "agent",
          departmentId: 2,
          tokenVersion: 0,
        });
        await db.collection("departments").insertOne({ _id: 2, name: "Facilities" });
        await db.collection("categories").insertOne({ _id: 2, name: "Facilities" });
        await db.collection("services").insertOne({
          _id: 2,
          name: "Building repair",
          categoryId: 2,
          departmentId: 2,
        });
      });
      const createdTicketResponse = await request(app)
        .post("/api/tickets")
        .set("X-Institution-ID", "tenant-alpha")
        .set("Authorization", `Bearer ${token("tenant-alpha", 2)}`)
        .send({
          categoryId: 1,
          serviceId: 1,
          departmentId: 1,
          asset: "Projector",
          description: "Display is not working",
          priority: "high",
        });
      assert.equal(createdTicketResponse.status, 201, JSON.stringify(createdTicketResponse.body));
      const sourceTicketId = createdTicketResponse.body.ticket.id;
      const startedTicket = await request(app)
        .patch(`/api/tickets/${sourceTicketId}/status`)
        .set("X-Institution-ID", "tenant-alpha")
        .set("Authorization", `Bearer ${token("tenant-alpha", 3)}`)
        .send({ status: "in_progress" });
      assert.equal(startedTicket.status, 200, JSON.stringify(startedTicket.body));
      assert.equal(startedTicket.body.ticket.status, "in_progress");

      const linkedResponse = await request(app)
        .post(`/api/tickets/${sourceTicketId}/links`)
        .set("X-Institution-ID", "tenant-alpha")
        .set("Authorization", `Bearer ${token("tenant-alpha", 3)}`)
        .send({
          categoryId: 2,
          serviceId: 2,
          departmentId: 2,
          asset: "Projector power outlet",
          note: "Facilities must inspect the outlet",
        });
      assert.equal(linkedResponse.status, 201, JSON.stringify(linkedResponse.body));
      const linkedTicketId = linkedResponse.body.ticket.id;
      const sourceWithLink = await authorized("tenant-alpha", 2).get(`/api/tickets/${sourceTicketId}`);
      assert.equal(sourceWithLink.status, 200);
      assert.equal(sourceWithLink.body.ticket.linkedTickets[0].status, "open");
      assert.equal(sourceWithLink.body.ticket.linkedTickets[0].department, "Facilities");

      const advancedLinkedTicket = await request(app)
        .patch(`/api/tickets/${linkedTicketId}/status`)
        .set("X-Institution-ID", "tenant-alpha")
        .set("Authorization", `Bearer ${token("tenant-alpha", 4)}`)
        .send({ status: "in_progress" });
      assert.equal(advancedLinkedTicket.status, 200, JSON.stringify(advancedLinkedTicket.body));
      const refreshedSource = await authorized("tenant-alpha", 2).get(`/api/tickets/${sourceTicketId}`);
      assert.equal(refreshedSource.body.ticket.linkedTickets[0].status, "in_progress");

      const tenantLock = await dbModule.withInstitution("tenant-alpha", async () =>
        runWithJobLease("tenant-test-job", async () => "alpha"),
      );
      const otherTenantLock = await dbModule.withInstitution("tenant-beta", async () =>
        runWithJobLease("tenant-test-job", async () => "beta"),
      );
      assert.deepEqual(tenantLock, { acquired: true, value: "alpha" });
      assert.deepEqual(otherTenantLock, { acquired: true, value: "beta" });
    } finally {
      if (attachmentStorage && originalPutFile) {
        attachmentStorage.putFile = originalPutFile;
        attachmentStorage.getFileStream = originalGetFileStream;
      }
      if (dbModule) await dbModule.closeDb();
      await mongo.stop();
    }
  },
);
