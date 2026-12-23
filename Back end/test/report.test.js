const assert = require("node:assert/strict");
const test = require("node:test");

function matches(document, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = document[key];
    if (expected && typeof expected === "object" && "$gte" in expected) {
      if (!(actual >= expected.$gte)) return false;
    }
    if (expected && typeof expected === "object" && "$lt" in expected) {
      if (!(actual < expected.$lt)) return false;
    }
    if (expected && typeof expected === "object" && "$ne" in expected) {
      return actual !== expected.$ne;
    }
    if (expected && typeof expected === "object" && "$nin" in expected) {
      return !expected.$nin.includes(actual);
    }
    if (expected && typeof expected === "object" && "$in" in expected) {
      return expected.$in.includes(actual);
    }
    if (expected && typeof expected === "object") return true;
    return actual === expected;
  });
}

class MemoryCollection {
  constructor(documents = []) {
    this.documents = documents;
  }

  find(filter) {
    let rows = this.documents.filter((document) => matches(document, filter));
    let offset = 0;
    let limit = Infinity;
    const cursor = {
      sort(options) {
        const [[field, direction]] = Object.entries(options);
        rows.sort((a, b) => (a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0) * direction);
        return cursor;
      },
      skip(value) {
        offset = value;
        return cursor;
      },
      limit(value) {
        limit = value;
        return cursor;
      },
      toArray: async () => rows.slice(offset, offset + limit),
    };
    return cursor;
  }

  async countDocuments(filter) {
    return this.documents.filter((document) => matches(document, filter)).length;
  }

  aggregate(pipeline) {
    const filter = pipeline.find((stage) => stage.$match)?.$match ?? {};
    const group = pipeline.find((stage) => stage.$group)?.$group?._id;
    return {
      toArray: async () => {
        const counts = new Map();
        for (const document of this.documents.filter((item) => matches(item, filter))) {
          const key =
            group && typeof group === "object"
              ? { assignedToId: document.assignedToId, priority: document.priority }
              : document.assignedToId;
          const mapKey = JSON.stringify(key);
          const item = counts.get(mapKey) ?? { _id: key, count: 0 };
          item.count += 1;
          counts.set(mapKey, item);
        }
        return [...counts.values()];
      },
    };
  }
}

const dbModule = require("../src/db");
let currentDb;
dbModule.getInstitutionTimeZone = () => "UTC";
dbModule.getDb = () => currentDb;
const controller = require("../src/controllers/report.controller");

function setup(collections) {
  currentDb = {
    collection(name) {
      if (!collections[name]) collections[name] = new MemoryCollection();
      return collections[name];
    },
  };
  return collections;
}

test("ticket SLA report applies local date bounds and includes breach details", async () => {
  const collections = setup({
    tickets: new MemoryCollection([
      {
        _id: 20,
        code: "TKT-20",
        asset: "Printer",
        departmentName: "IT",
        categoryName: "Hardware",
        serviceName: "Repair",
        priority: "critical",
        status: "resolved",
        resolutionDueAt: new Date("2026-07-03T10:00:00Z"),
        resolutionBreachedAt: new Date("2026-07-03T10:01:00Z"),
        createdAt: new Date("2026-07-03T09:00:00Z"),
        resolvedAt: new Date("2026-07-03T11:00:00Z"),
      },
      { _id: 21, createdAt: new Date("2026-08-01T00:00:00Z") },
    ]),
  });
  const response = {
    json(payload) {
      this.payload = payload;
    },
  };

  await controller.list(
    {
      params: { dataset: "tickets-sla" },
      query: { from: "2026-07-01", to: "2026-07-31", page: 1, limit: 50 },
    },
    response,
  );

  assert.equal(response.payload.total, 1);
  assert.equal(response.payload.rows[0].ticketCode, "TKT-20");
  assert.equal(response.payload.rows[0].resolutionBreachedAt, "2026-07-03T10:01:00.000Z");
  assert.equal(collections.tickets.documents.length, 2);
});

test("staffing report calculates weighted open work consistently", async () => {
  const createdAt = new Date("2026-07-10T12:00:00Z");
  const collections = setup({
    users: new MemoryCollection([
      { _id: 2, role: "agent", name: "Resolver 2", empId: "A2", departmentId: 7 },
      { _id: 3, role: "agent", name: "Resolver 3", empId: "A3", departmentId: 7 },
    ]),
    departments: new MemoryCollection([{ _id: 7, name: "IT Support" }]),
    tickets: new MemoryCollection([
      { assignedToId: 2, status: "in_progress", priority: "critical", createdAt },
      { assignedToId: 3, status: "open", priority: "low", createdAt },
      { assignedToId: 3, status: "waiting", priority: "low", createdAt },
    ]),
  });
  const response = {
    json(payload) {
      this.payload = payload;
    },
  };

  await controller.list(
    {
      params: { dataset: "staffing" },
      query: { from: "2026-07-01", to: "2026-07-31", page: 1, limit: 50 },
    },
    response,
  );

  assert.equal(response.payload.total, 2);
  assert.equal(response.payload.rows[0].priorityWeightedWorkload, 4);
  assert.equal(response.payload.rows[1].priorityWeightedWorkload, 2);
  assert.equal(collections.tickets.documents.length, 3);
});
