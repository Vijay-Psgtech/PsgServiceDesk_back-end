const assert = require("node:assert/strict");
const test = require("node:test");

function valueAt(document, path) {
  return path.split(".").reduce((value, key) => value?.[key], document);
}

function matches(document, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some((item) => matches(document, item));
    const actual = valueAt(document, key);
    if (expected && typeof expected === "object" && "$in" in expected) {
      return expected.$in.includes(actual);
    }
    if (expected && typeof expected === "object" && "$ne" in expected) {
      return actual !== expected.$ne;
    }
    if (expected && typeof expected === "object" && "$nin" in expected) {
      return !expected.$nin.includes(actual);
    }
    if (expected && typeof expected === "object" && "$lte" in expected) {
      return actual <= expected.$lte;
    }
    if (expected && typeof expected === "object" && "$gte" in expected) {
      return actual >= expected.$gte;
    }
    if (expected && typeof expected === "object" && "$lt" in expected) {
      return actual < expected.$lt;
    }
    if (expected && typeof expected === "object" && "$gt" in expected) {
      return actual > expected.$gt;
    }
    if (expected && typeof expected === "object" && "$exists" in expected) {
      return (actual !== undefined) === expected.$exists;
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
    let sortOptions = null;
    let limitCount = Infinity;
    const cursor = {
      sort(options) {
        sortOptions = options;
        return cursor;
      },
      limit(count) {
        limitCount = count;
        return cursor;
      },
      toArray: async () => {
        const rows = this.documents.filter((document) => matches(document, filter));
        if (sortOptions) {
          const [[field, direction]] = Object.entries(sortOptions);
          rows.sort((left, right) => {
            const a = valueAt(left, field);
            const b = valueAt(right, field);
            return (a > b ? 1 : a < b ? -1 : 0) * direction;
          });
        }
        return rows.slice(0, limitCount);
      },
    };
    return cursor;
  }

  async insertOne(document) {
    if (this.documents.some((item) => item._id === document._id)) {
      const error = new Error("duplicate key");
      error.code = 11000;
      throw error;
    }
    this.documents.push(document);
  }

  async updateOne(filter, update) {
    const document = this.documents.find((item) => matches(item, filter));
    if (!document) return { matchedCount: 0 };
    Object.assign(document, update.$set ?? {});
    for (const field of Object.keys(update.$unset ?? {})) {
      delete document[field];
    }
    return { matchedCount: 1 };
  }

  async deleteOne(filter) {
    const index = this.documents.findIndex((document) => matches(document, filter));
    if (index >= 0) this.documents.splice(index, 1);
  }

  aggregate(pipeline) {
    const filter = pipeline.find((stage) => stage.$match)?.$match ?? {};
    return {
      toArray: async () => {
        const groupFields = pipeline.find((stage) => stage.$group)?.$group?._id;
        const grouped = new Map();
        for (const document of this.documents.filter((item) => matches(item, filter))) {
          const key =
            groupFields && typeof groupFields === "object"
              ? Object.fromEntries(
                  Object.keys(groupFields).map((field) => [field, document[field]]),
                )
              : document.assignedToId;
          const mapKey = JSON.stringify(key);
          const value = grouped.get(mapKey) ?? { _id: key, count: 0 };
          value.count += 1;
          grouped.set(mapKey, value);
        }
        return [...grouped.values()];
      },
    };
  }
}

const dbModule = require("../src/db");
let currentDb;
let sequence = 100;
dbModule.getDb = () => currentDb;
dbModule.getInstitutionTimeZone = () => "UTC";
dbModule.nextId = async () => ++sequence;
dbModule.runTransaction = async (operation) => operation(undefined, currentDb);
const leaveService = require("../src/services/leave.service");

function setup(collections) {
  currentDb = {
    collection(name) {
      if (!collections[name]) collections[name] = new MemoryCollection();
      return collections[name];
    },
  };
  return collections;
}

test("leave activation covers tickets with the least-loaded available resolver and returns them", async () => {
  const startDate = new Date().toISOString().slice(0, 10);
  const nextDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const collections = setup({
    users: new MemoryCollection([
      { _id: 1, role: "admin", name: "Administrator", empId: "ADM-1" },
      { _id: 2, role: "user", name: "Requester", empId: "USR-2" },
      {
        _id: 3,
        role: "agent",
        departmentId: 7,
        name: "Away resolver",
        empId: "AGT-3",
      },
      {
        _id: 4,
        role: "agent",
        departmentId: 7,
        name: "Available resolver",
        empId: "AGT-4",
      },
      {
        _id: 5,
        role: "agent",
        departmentId: 7,
        name: "Busy resolver",
        empId: "AGT-5",
      },
    ]),
    leaves: new MemoryCollection([
      {
        _id: 20,
        agentId: 3,
        agent: { id: 3, name: "Away resolver", empId: "AGT-3" },
        startDate,
        endDate: startDate,
        status: "scheduled",
        createdAt: new Date(),
      },
      {
        _id: 21,
        agentId: 3,
        agent: { id: 3, name: "Away resolver", empId: "AGT-3" },
        startDate: nextDate,
        endDate: nextDate,
        status: "scheduled",
        createdAt: new Date(),
      },
    ]),
    tickets: new MemoryCollection([
      {
        _id: 30,
        code: "TKT-30",
        status: "in_progress",
        departmentId: 7,
        createdById: 2,
        assignedToId: 3,
        assignedTo: { id: 3, name: "Away resolver", empId: "AGT-3" },
        createdAt: new Date(),
      },
      {
        _id: 31,
        status: "in_progress",
        departmentId: 7,
        assignedToId: 5,
      },
      {
        _id: 32,
        code: "TKT-32",
        status: "in_progress",
        departmentId: 7,
        createdById: 2,
        assignedToId: 6,
        assignedTo: { id: 6, name: "Admin-selected resolver", empId: "AGT-6" },
        resolverOnLeave: {
          id: 3,
          name: "Away resolver",
          empId: "AGT-3",
          endDate: startDate,
        },
        leaveAssignment: {
          leaveId: 20,
          originalResolverId: 3,
          coverResolverId: 4,
        },
      },
      {
        _id: 33,
        status: "closed",
        departmentId: 7,
        assignedToId: 3,
      },
    ]),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  });

  await leaveService.processLeaveSchedules(new Date(`${startDate}T12:00:00Z`));
  const ticket = collections.tickets.documents.find(({ _id }) => _id === 30);
  assert.equal(ticket.assignedToId, 4);
  assert.equal(ticket.resolverOnLeave.name, "Away resolver");
  assert.equal(ticket.leaveAssignment.coverResolverId, 4);
  assert.equal(
    collections.notifications.documents.some(
      (item) => item.title === "Resolver is on leave" && item.userId === 2,
    ),
    true,
  );
  assert.equal(collections.leaves.documents[0].status, "active");

  await leaveService.processLeaveSchedules(new Date(`${nextDate}T12:00:00Z`));
  assert.equal(ticket.assignedToId, 4);
  assert.equal(ticket.resolverOnLeave.endDate, nextDate);
  assert.equal(ticket.leaveAssignment.leaveId, 21);
  assert.equal(collections.leaves.documents[0].status, "completed");

  const followingDate = new Date(Date.parse(`${nextDate}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);
  await leaveService.processLeaveSchedules(new Date(`${followingDate}T12:00:00Z`));
  assert.equal(ticket.assignedToId, 3);
  assert.equal(ticket.resolverOnLeave, undefined);
  assert.equal(ticket.leaveAssignment, undefined);
  assert.equal(collections.leaves.documents[1].status, "completed");
  const manuallyReassigned = collections.tickets.documents.find(({ _id }) => _id === 32);
  assert.equal(manuallyReassigned.assignedToId, 6);
  assert.equal(manuallyReassigned.resolverOnLeave, undefined);
  const closedTicket = collections.tickets.documents.find(({ _id }) => _id === 33);
  assert.equal(closedTicket.assignedToId, 3);
  assert.equal(closedTicket.leaveAssignment, undefined);
});

test("agents cannot schedule overlapping leave periods", async () => {
  const startDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const endDate = new Date(Date.now() + 172_800_000).toISOString().slice(0, 10);
  setup({
    users: new MemoryCollection([{ _id: 1, role: "admin", name: "Administrator", empId: "ADM-1" }]),
    leaves: new MemoryCollection(),
    notifications: new MemoryCollection(),
  });
  const agent = {
    _id: 2,
    role: "agent",
    departmentId: 7,
    name: "Resolver",
    empId: "AGT-2",
  };
  await leaveService.createLeave(agent, { startDate, endDate });
  await assert.rejects(
    leaveService.createLeave(agent, { startDate, endDate }),
    /overlaps another pending, scheduled, or active leave/,
  );
});

test("partial leave intervals allow adjacent times but reject true overlaps", async () => {
  const date = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  setup({
    users: new MemoryCollection(),
    leaves: new MemoryCollection(),
    leaveLocks: new MemoryCollection(),
    notifications: new MemoryCollection(),
  });
  const agent = {
    _id: 4,
    role: "agent",
    departmentId: 7,
    name: "Resolver",
    empId: "AGT-4",
  };

  await leaveService.createLeave(agent, {
    startDate: date,
    startTime: "09:00",
    endDate: date,
    endTime: "12:00",
  });
  await leaveService.createLeave(agent, {
    startDate: date,
    startTime: "12:00",
    endDate: date,
    endTime: "14:00",
  });
  await assert.rejects(
    leaveService.createLeave(agent, {
      startDate: date,
      startTime: "11:00",
      endDate: date,
      endTime: "13:00",
    }),
    /overlaps another pending/,
  );
});

test("leave coverage processes bounded batches and resumes on retry", async () => {
  const now = new Date();
  const startDate = now.toISOString().slice(0, 10);
  const endDate = startDate;
  const leave = {
    _id: 40,
    agentId: 3,
    agent: { id: 3, name: "Away resolver", empId: "AGT-3" },
    departmentId: 7,
    startDate,
    endDate,
    startAt: new Date(now.getTime() - 60_000),
    endAt: new Date(now.getTime() + 60 * 60_000),
    status: "scheduled",
    createdAt: now,
  };
  const tickets = Array.from({ length: 51 }, (_, index) => ({
    _id: 100 + index,
    code: `TKT-${100 + index}`,
    status: "in_progress",
    departmentId: 7,
    createdById: 2,
    assignedToId: 3,
    assignedTo: { id: 3, name: "Away resolver", empId: "AGT-3" },
  }));
  const collections = setup({
    users: new MemoryCollection([
      { _id: 1, role: "admin", name: "Administrator", empId: "ADM-1" },
      { _id: 2, role: "user", name: "Requester", empId: "USR-2" },
      { _id: 3, role: "agent", departmentId: 7, name: "Away resolver", empId: "AGT-3" },
      { _id: 4, role: "agent", departmentId: 7, name: "Cover resolver", empId: "AGT-4" },
    ]),
    leaves: new MemoryCollection([leave]),
    tickets: new MemoryCollection(tickets),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  });

  await leaveService.processLeaveSchedules(now);
  assert.equal(collections.leaves.documents[0].status, "scheduled");
  assert.equal(
    collections.tickets.documents.filter((ticket) => ticket.leaveAssignment?.leaveId === leave._id)
      .length,
    50,
  );

  await leaveService.processLeaveSchedules(new Date(now.getTime() + 1000));
  assert.equal(collections.leaves.documents[0].status, "active");
  assert.equal(
    collections.tickets.documents.filter((ticket) => ticket.leaveAssignment?.leaveId === leave._id)
      .length,
    51,
  );
});

test("leave requests require administrator approval before becoming scheduled", async () => {
  const startDate = new Date().toISOString().slice(0, 10);
  const endDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const collections = setup({
    users: new MemoryCollection([
      { _id: 1, role: "admin", name: "Administrator", empId: "ADM-1" },
      {
        _id: 2,
        role: "agent",
        departmentId: 7,
        name: "Resolver",
        empId: "AGT-2",
      },
    ]),
    leaves: new MemoryCollection(),
    leaveLocks: new MemoryCollection(),
    notifications: new MemoryCollection(),
  });

  const agent = {
    _id: 2,
    role: "agent",
    departmentId: 7,
    name: "Resolver",
    empId: "AGT-2",
  };
  const admin = { _id: 1, role: "admin" };

  const request = await leaveService.createLeave(agent, { startDate, endDate });
  assert.equal(request.status, "pending");
  assert.equal(collections.leaves.documents[0].status, "pending");
  await leaveService.processLeaveSchedules(new Date(`${startDate}T12:00:00Z`));
  assert.equal(collections.leaves.documents[0].status, "pending");
  assert.equal(
    collections.notifications.documents.some(
      (notification) => notification.title === "Leave request needs review",
    ),
    true,
  );

  const approved = await leaveService.approveLeave(admin, request.id);
  assert.equal(approved.status, "active");
  assert.equal(collections.leaves.documents[0].status, "active");
  assert.equal(collections.leaves.documents[0].reviewedById, admin._id);
  assert.equal(
    collections.notifications.documents.some(
      (notification) =>
        notification.userId === agent._id && notification.title === "Leave request approved",
    ),
    true,
  );
});

test("declining leave records a reason and notifies the resolver", async () => {
  const collections = setup({
    leaves: new MemoryCollection([
      {
        _id: 20,
        agentId: 2,
        agent: { id: 2, name: "Resolver", empId: "AGT-2" },
        startDate: "2026-12-01",
        endDate: "2026-12-02",
        status: "pending",
        createdAt: new Date(),
      },
    ]),
    notifications: new MemoryCollection(),
  });

  const rejected = await leaveService.rejectLeave(
    { _id: 1, role: "admin" },
    20,
    "Please coordinate coverage first.",
  );

  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.rejectionReason, "Please coordinate coverage first.");
  assert.equal(collections.leaves.documents[0].reviewedById, 1);
  assert.equal(collections.notifications.documents[0].title, "Leave request declined");
});

test("pending requests that pass without review expire and notify both sides", async () => {
  const collections = setup({
    users: new MemoryCollection([
      { _id: 1, role: "admin", name: "Administrator", empId: "ADM-1" },
      { _id: 2, role: "agent", name: "Resolver", empId: "AGT-2" },
    ]),
    leaves: new MemoryCollection([
      {
        _id: 22,
        agentId: 2,
        agent: { id: 2, name: "Resolver", empId: "AGT-2" },
        startDate: "2026-10-01",
        endDate: "2026-10-02",
        status: "pending",
        createdAt: new Date(),
      },
    ]),
    notifications: new MemoryCollection(),
  });

  await leaveService.processLeaveSchedules(new Date("2026-10-03T12:00:00Z"));

  assert.equal(collections.leaves.documents[0].status, "expired");
  assert.deepEqual(collections.notifications.documents.map((item) => item.userId).sort(), [1, 2]);
});

test("concurrent leave requests for one resolver are serialized", async () => {
  const startDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const endDate = new Date(Date.now() + 172_800_000).toISOString().slice(0, 10);
  setup({
    users: new MemoryCollection([]),
    leaves: new MemoryCollection(),
    leaveLocks: new MemoryCollection(),
    notifications: new MemoryCollection(),
  });
  const agent = {
    _id: 3,
    role: "agent",
    departmentId: 7,
    name: "Resolver",
    empId: "AGT-3",
  };

  const results = await Promise.allSettled([
    leaveService.createLeave(agent, { startDate, endDate }),
    leaveService.createLeave(agent, { startDate, endDate }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal(currentDb.collection("leaves").documents.length, 1);
});
