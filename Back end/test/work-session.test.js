const assert = require("node:assert/strict");
const test = require("node:test");

function matches(document, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some((item) => matches(document, item));
    const actual = key.split(".").reduce((value, part) => value?.[part], document);
    if (expected && typeof expected === "object" && "$lte" in expected) {
      return actual <= expected.$lte;
    }
    if (expected && typeof expected === "object" && "$ne" in expected) {
      return actual !== expected.$ne;
    }
    return actual === expected;
  });
}

class MemoryCollection {
  constructor(documents = []) {
    this.documents = documents;
  }

  async findOne(filter) {
    return this.documents.find((document) => matches(document, filter)) ?? null;
  }

  find(filter) {
    let rows = this.documents.filter((document) => matches(document, filter));
    let limit = Infinity;
    const cursor = {
      sort(options) {
        const [[field, direction]] = Object.entries(options);
        rows.sort((a, b) => (a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0) * direction);
        return cursor;
      },
      limit(value) {
        limit = value;
        return cursor;
      },
      toArray: async () => rows.slice(0, limit),
    };
    return cursor;
  }

  async updateOne(filter, update) {
    const document = this.documents.find((item) => matches(item, filter));
    if (!document) return { matchedCount: 0 };
    Object.assign(document, update.$set ?? {});
    return { matchedCount: 1 };
  }

  async findOneAndUpdate(filter, update) {
    const document = this.documents.find((item) => matches(item, filter));
    if (!document) return null;
    Object.assign(document, update.$set ?? {});
    return document;
  }

  async insertOne(document) {
    this.documents.push(document);
  }
}

const dbModule = require("../src/db");
let currentDb;
let sequence = 200;
dbModule.getDb = () => currentDb;
dbModule.nextId = async () => ++sequence;
dbModule.runTransaction = async (operation) => operation(undefined, currentDb);
const controller = require("../src/controllers/work-session.controller");

function setup(collections) {
  currentDb = {
    collection(name) {
      if (!collections[name]) collections[name] = new MemoryCollection();
      return collections[name];
    },
  };
  return collections;
}

test("active work sessions auto-stop at twelve hours and require review", async () => {
  const now = new Date("2026-07-01T20:00:00.000Z");
  const startedAt = new Date(now.getTime() - 13 * 60 * 60 * 1000);
  const collections = setup({
    workSessions: new MemoryCollection([
      { _id: 1, userId: 2, startedAt, status: "active", stoppedAt: null },
    ]),
  });

  const result = await controller.stopExpiredWorkSessions(now);

  assert.equal(result.modifiedCount, 1);
  assert.equal(collections.workSessions.documents[0].status, "completed");
  assert.equal(
    collections.workSessions.documents[0].stoppedAt.toISOString(),
    new Date(startedAt.getTime() + 12 * 60 * 60 * 1000).toISOString(),
  );
  assert.equal(collections.workSessions.documents[0].reviewStatus, "pending");
});

test("admins approve a requested duration and write an audit record", async () => {
  const startedAt = new Date("2026-07-01T09:00:00.000Z");
  const collections = setup({
    workSessions: new MemoryCollection([
      {
        _id: 10,
        userId: 2,
        startedAt,
        stoppedAt: new Date("2026-07-01T10:00:00.000Z"),
        status: "completed",
        reviewStatus: "pending",
        correctionRequest: {
          requestedDurationSeconds: 2400,
          reason: "Break was recorded past the actual stop time.",
          status: "pending",
          requestedAt: new Date("2026-07-01T10:05:00.000Z"),
        },
      },
    ]),
    auditLogs: new MemoryCollection(),
  });
  const response = {
    json(payload) {
      this.payload = payload;
      return this;
    },
  };

  await controller.review(
    {
      params: { id: 10 },
      user: { _id: 1, role: "admin" },
      body: { decision: "approve" },
    },
    response,
  );

  assert.equal(response.payload.session.durationSeconds, 2400);
  assert.equal(response.payload.session.reviewStatus, "approved");
  assert.equal(collections.workSessions.documents[0].correctionRequest.status, "approved");
  assert.equal(collections.auditLogs.documents[0].action, "work_session.approved");
});
