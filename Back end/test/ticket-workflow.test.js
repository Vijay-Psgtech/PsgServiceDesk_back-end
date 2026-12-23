const assert = require("node:assert/strict");
const test = require("node:test");

function matches(document, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some((condition) => matches(document, condition));
    if (key === "$and") return expected.every((condition) => matches(document, condition));
    const actual = document[key];
    if (expected === null) return actual === null || actual === undefined;
    if (expected && typeof expected === "object" && "$exists" in expected) {
      return (actual !== undefined) === expected.$exists;
    }
    if (expected && typeof expected === "object" && "$ne" in expected) {
      return actual !== expected.$ne;
    }
    if (expected && typeof expected === "object" && "$nin" in expected) {
      return !expected.$nin.includes(actual);
    }
    if (expected && typeof expected === "object" && "$in" in expected) {
      return Array.isArray(actual)
        ? actual.some((value) => expected.$in.includes(value))
        : expected.$in.includes(actual);
    }
    if (expected && typeof expected === "object" && "$lte" in expected) {
      return actual <= expected.$lte;
    }
    if (expected && typeof expected === "object" && "$gt" in expected) {
      return actual > expected.$gt;
    }
    if (expected && typeof expected === "object" && "$gte" in expected) {
      return actual >= expected.$gte;
    }
    if (Array.isArray(actual)) return actual.includes(expected);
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
    let skipCount = 0;
    let limitCount = Infinity;
    const cursor = {
      sort: (sort) => {
        const [[field, direction]] = Object.entries(sort);
        this.documents.sort(
          (left, right) =>
            ((left[field]?.getTime?.() ?? left[field] ?? 0) -
              (right[field]?.getTime?.() ?? right[field] ?? 0)) *
            direction,
        );
        return cursor;
      },
      skip: (count) => {
        skipCount = count;
        return cursor;
      },
      limit: (count) => {
        limitCount = count;
        return cursor;
      },
      toArray: async () =>
        this.documents
          .filter((document) => matches(document, filter))
          .slice(skipCount, skipCount + limitCount),
    };
    return cursor;
  }

  async countDocuments(filter) {
    return this.documents.filter((document) => matches(document, filter)).length;
  }

  async insertOne(document) {
    this.documents.push(document);
  }

  async findOneAndUpdate(filter, update, options) {
    let document = this.documents.find((item) => matches(item, filter));
    if (!document && options?.upsert) {
      if (this.documents.some((item) => item._id === filter._id)) {
        const error = new Error("Duplicate key");
        error.code = 11000;
        throw error;
      }
      document = { _id: filter._id, ...update.$set };
      this.documents.push(document);
      return document;
    }
    if (!document) return null;
    Object.assign(document, update.$set ?? {});
    return document;
  }

  async deleteOne(filter) {
    const index = this.documents.findIndex((item) => matches(item, filter));
    if (index >= 0) this.documents.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  }

  async updateOne(filter, update) {
    const document = this.documents.find((item) => matches(item, filter));
    if (!document) return { matchedCount: 0 };
    Object.assign(document, update.$set ?? {});
    for (const field of Object.keys(update.$unset ?? {})) {
      delete document[field];
    }
    for (const [field, value] of Object.entries(update.$addToSet ?? {})) {
      const values = value.$each ?? [value];
      document[field] = [...new Set([...(document[field] ?? []), ...values])];
    }
    return { matchedCount: 1 };
  }

  aggregate(pipeline) {
    return {
      toArray: async () => {
        const match = pipeline.find((stage) => stage.$match)?.$match ?? {};
        const groupFields = pipeline.find((stage) => stage.$group)?.$group?._id;
        const grouped = new Map();
        for (const document of this.documents.filter((item) => matches(item, match))) {
          const key =
            groupFields && typeof groupFields === "object"
              ? Object.fromEntries(
                  Object.keys(groupFields).map((field) => [field, document[field]]),
                )
              : document.status;
          const mapKey = JSON.stringify(key);
          const existing = grouped.get(mapKey) ?? { _id: key, count: 0 };
          existing.count += 1;
          grouped.set(mapKey, existing);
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
const ticketService = require("../src/services/ticket.service");

function setup(collections) {
  currentDb = {
    collection(name) {
      if (!collections[name]) collections[name] = new MemoryCollection();
      return collections[name];
    },
  };
}

function ticketCreationCollections(existingTickets = []) {
  return {
    tickets: new MemoryCollection(existingTickets),
    users: new MemoryCollection([
      { _id: 2, role: "agent", departmentId: 5, name: "Agent 2", empId: "A2" },
      { _id: 3, role: "agent", departmentId: 5, name: "Agent 3", empId: "A3" },
    ]),
    leaves: new MemoryCollection(),
    services: new MemoryCollection([{ _id: 7, categoryId: 6, departmentId: 5, name: "Network" }]),
    categories: new MemoryCollection([{ _id: 6, name: "IT" }]),
    departments: new MemoryCollection([{ _id: 5, name: "IT Support" }]),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
    pushDeliveryQueue: new MemoryCollection(),
  };
}

function ticketInput(priority = "medium") {
  return {
    categoryId: 6,
    serviceId: 7,
    departmentId: 5,
    asset: "Network access",
    priority,
  };
}

test("automatic assignment chooses the lowest priority-weighted workload", async () => {
  const collections = ticketCreationCollections([
    { _id: 10, assignedToId: 2, status: "in_progress", priority: "critical" },
    { _id: 11, assignedToId: 3, status: "open", priority: "low" },
    { _id: 12, assignedToId: 3, status: "waiting", priority: "low" },
  ]);
  setup(collections);

  await ticketService.create(
    { _id: 1, role: "requester", name: "Requester", empId: "R1" },
    ticketInput(),
    [],
  );

  const created = collections.tickets.documents.find((ticket) => ticket._id > 100);
  assert.equal(created.assignedToId, 3);
});

test("simultaneous ticket creations serialize department assignment", async () => {
  const collections = ticketCreationCollections();
  setup(collections);
  const requester = { _id: 1, role: "requester", name: "Requester", empId: "R1" };

  await Promise.all([
    ticketService.create(requester, ticketInput("high"), []),
    ticketService.create(requester, ticketInput("low"), []),
  ]);

  const assignedAgentIds = collections.tickets.documents
    .map((ticket) => ticket.assignedToId)
    .sort();
  assert.deepEqual(assignedAgentIds, [2, 3]);
  assert.equal(collections.assignmentLocks.documents.length, 0);
});

test("requester follow-up tickets are linked to the requester's own source ticket", async () => {
  const source = {
    _id: 81,
    code: "TKT-2026-0081",
    status: "resolved",
    createdById: 1,
    assignedToId: 2,
    departmentId: 5,
    departmentName: "IT Support",
  };
  const collections = ticketCreationCollections([source]);
  setup(collections);
  const requester = { _id: 1, role: "user", name: "Requester", empId: "USR-1" };
  const id = await ticketService.create(requester, {
    ...ticketInput(),
    parentTicketId: source._id,
  }, []);
  const followup = collections.tickets.documents.find((item) => item._id === id);
  const link = collections.ticketLinks.documents[0];

  assert.deepEqual(followup.parentTicket, { id: source._id, code: source.code });
  assert.equal(link.sourceTicketId, source._id);
  assert.equal(link.linkedTicketId, id);
  assert.equal(link.createdBy.id, requester._id);

  await assert.rejects(
    ticketService.create({ ...requester, _id: 9 }, {
      ...ticketInput(),
      parentTicketId: source._id,
    }, []),
    (error) => error.status === 404,
  );
});

test("priority SLA policy sets response and resolution deadlines on new tickets", async () => {
  const env = require("../src/config/env");
  const original = env.ticketSlaPolicies;
  env.ticketSlaPolicies = { medium: { responseTargetHours: 2, resolutionTargetHours: 8 } };
  const collections = ticketCreationCollections();
  setup(collections);
  try {
    const id = await ticketService.create(
      { _id: 1, role: "user", name: "Requester", empId: "USR-1" },
      ticketInput("medium"),
      [],
    );
    const created = collections.tickets.documents.find((item) => item._id === id);
    assert.equal(created.responseTargetSeconds, 7200);
    assert.equal(created.resolutionTargetSeconds, 28800);
    assert.equal(created.responseDueAt.getTime() - created.createdAt.getTime(), 2 * 3600 * 1000);
    assert.equal(created.resolutionDueAt.getTime() - created.createdAt.getTime(), 8 * 3600 * 1000);
  } finally {
    env.ticketSlaPolicies = original;
  }
});

test("waiting on the requester pauses active SLA deadlines until work resumes", async () => {
  const now = Date.now();
  const ticket = {
    _id: 82,
    code: "TKT-2026-0082",
    status: "in_progress",
    createdById: 1,
    assignedToId: 2,
    responseDueAt: new Date(now + 2 * 60 * 60 * 1000),
    resolutionDueAt: new Date(now + 8 * 60 * 60 * 1000),
    responseTargetSeconds: 7200,
    resolutionTargetSeconds: 28800,
    responseMetAt: null,
  };
  setup({ tickets: new MemoryCollection([ticket]), ticketOptions: new MemoryCollection(), activities: new MemoryCollection() });
  const agent = { _id: 2, role: "agent", departmentId: 5, name: "Agent", empId: "A2" };

  await ticketService.updateStatus(agent, ticket._id, "waiting", "requester");
  assert.ok(ticket.slaPausedAt instanceof Date);
  assert.ok(ticket.responseRemainingMs > 0);
  assert.equal(ticket.waitingOn, "requester");
  await ticketService.updateStatus(agent, ticket._id, "in_progress");
  assert.equal(ticket.slaPausedAt, null);
  assert.equal(ticket.waitingOn, null);
  assert.ok(ticket.responseDueAt.getTime() > Date.now() + 60 * 60 * 1000);
});

test("unassigned tickets stay visible and alert administrators", async () => {
  const collections = ticketCreationCollections();
  collections.users.documents = [{ _id: 9, role: "admin", name: "Administrator", empId: "ADMIN" }];
  setup(collections);

  await ticketService.create(
    { _id: 1, role: "requester", name: "Requester", empId: "R1" },
    ticketInput(),
    [],
  );

  const ticket = collections.tickets.documents.find((item) => item._id > 100);
  assert.equal(ticket.assignedToId, null);
  assert.equal(collections.notifications.documents[0].userId, 9);
  assert.equal(collections.notifications.documents[0].title, "Ticket needs assignment");
});

test("reassignments require a note and notify both resolvers", async () => {
  const currentTicket = {
    _id: 10,
    code: "TKT-2026-0010",
    asset: "Printer",
    status: "in_progress",
    departmentId: 2,
    createdById: 1,
    assignedToId: 3,
    assignedTo: { id: 3, name: "Old resolver", empId: "AGT-3" },
    createdBy: { id: 1, name: "Requester", empId: "USR-1" },
  };
  const collections = {
    tickets: new MemoryCollection([currentTicket]),
    users: new MemoryCollection([
      {
        _id: 4,
        role: "agent",
        departmentId: 2,
        name: "New resolver",
        empId: "AGT-4",
      },
    ]),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  };
  setup(collections);
  const admin = { _id: 9, role: "admin", name: "Admin", empId: "ADMIN" };

  await assert.rejects(
    ticketService.assign(admin, 10, 4),
    (error) => error.status === 400 && /note/.test(error.message),
  );
  assert.equal(currentTicket.assignedToId, 3);

  await ticketService.assign(admin, 10, 4, "Resolver coverage changed");
  assert.equal(currentTicket.assignedToId, 4);
  assert.match(collections.activities.documents[0].detail, /Old resolver to New resolver/);
  assert.match(collections.activities.documents[0].detail, /Resolver coverage changed/);
  assert.deepEqual(
    collections.notifications.documents.map((notification) => notification.userId),
    [4, 3],
  );
});

test("administrators can assign a ticket to an agent in another department", async () => {
  const ticket = {
    _id: 14,
    code: "TKT-2026-0014",
    status: "in_progress",
    departmentId: 2,
    createdById: 1,
  };
  const collections = {
    tickets: new MemoryCollection([ticket]),
    users: new MemoryCollection([
      {
        _id: 6,
        role: "agent",
        departmentId: 9,
        name: "Cross-department resolver",
        empId: "AGT-6",
      },
    ]),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  };
  setup(collections);

  await ticketService.assign(
    { _id: 9, role: "admin", name: "Super admin", empId: "ADMIN" },
    ticket._id,
    6,
  );

  assert.equal(ticket.assignedToId, 6);
  assert.equal(ticket.assignedTo.name, "Cross-department resolver");
  assert.match(collections.activities.documents[0].detail, /Assigned to/);
});

test("agents cannot assign a ticket outside its department", async () => {
  setup({
    tickets: new MemoryCollection([{ _id: 15, status: "open", departmentId: 2, createdById: 1 }]),
    users: new MemoryCollection([
      {
        _id: 7,
        role: "agent",
        departmentId: 9,
        name: "Other-department resolver",
        empId: "AGT-7",
      },
    ]),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  });

  await assert.rejects(
    ticketService.assign({ _id: 8, role: "agent", departmentId: 2, name: "Resolver" }, 15, 7),
    /must be an agent in the ticket department/,
  );
});

test("manual reassignment ends leave coverage so the ticket is not reassigned later", async () => {
  const currentTicket = {
    _id: 11,
    code: "TKT-2026-0011",
    asset: "Printer",
    status: "in_progress",
    departmentId: 2,
    createdById: 1,
    assignedToId: 4,
    assignedTo: { id: 4, name: "Cover resolver", empId: "AGT-4" },
    resolverOnLeave: {
      id: 3,
      name: "Original resolver",
      empId: "AGT-3",
      endDate: "2026-10-24",
    },
    leaveAssignment: {
      leaveId: 20,
      originalResolverId: 3,
      coverResolverId: 4,
    },
  };
  const collections = {
    tickets: new MemoryCollection([currentTicket]),
    users: new MemoryCollection([
      {
        _id: 5,
        role: "agent",
        departmentId: 2,
        name: "Admin-selected resolver",
        empId: "AGT-5",
      },
    ]),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  };
  setup(collections);
  const admin = { _id: 9, role: "admin", name: "Admin", empId: "ADMIN" };

  await ticketService.assign(admin, 11, 5, "Balanced coverage");

  assert.equal(currentTicket.assignedToId, 5);
  assert.equal(currentTicket.leaveAssignment, undefined);
  assert.equal(currentTicket.resolverOnLeave, undefined);
});

test("agents on leave cannot receive manual ticket assignments", async () => {
  const currentTicket = {
    _id: 12,
    code: "TKT-2026-0012",
    asset: "Printer",
    status: "in_progress",
    departmentId: 2,
    createdById: 1,
    assignedToId: 3,
    assignedTo: { id: 3, name: "Current resolver", empId: "AGT-3" },
  };
  const collections = {
    tickets: new MemoryCollection([currentTicket]),
    users: new MemoryCollection([
      {
        _id: 4,
        role: "agent",
        departmentId: 2,
        name: "Away resolver",
        empId: "AGT-4",
      },
    ]),
    leaves: new MemoryCollection([
      {
        _id: 21,
        agentId: 4,
        status: "active",
        startDate: new Date().toISOString().slice(0, 10),
        endDate: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
      },
    ]),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  };
  setup(collections);
  const admin = { _id: 9, role: "admin", name: "Admin", empId: "ADMIN" };

  await assert.rejects(
    ticketService.assign(admin, 12, 4, "Assign to a resolver"),
    (error) => error.status === 400 && /resolver on leave/.test(error.message),
  );
  assert.equal(currentTicket.assignedToId, 3);
});

test("agents on active leave cannot reassign tickets or create linked work", async () => {
  const agent = { _id: 2, role: "agent", departmentId: 1, name: "Away resolver", empId: "AGT-2" };
  const today = new Date().toISOString().slice(0, 10);
  const collections = {
    tickets: new MemoryCollection([{ _id: 20, code: "TKT-2026-0020", departmentId: 1, createdById: 1, assignedToId: 2 }]),
    leaves: new MemoryCollection([{ _id: 21, agentId: 2, status: "active", startDate: today, endDate: today }]),
  };
  setup(collections);

  await assert.rejects(
    ticketService.assign(agent, 20, 3, "Leave coverage"),
    (error) => error.status === 403 && /while your leave is active/.test(error.message),
  );
  await assert.rejects(
    ticketService.createLinkedTicket(agent, 20, { departmentId: 4 }),
    (error) => error.status === 403 && /while your leave is active/.test(error.message),
  );
});

test("cross-department links create auditable work and expose it to the admin list", async () => {
  const source = {
    _id: 20,
    code: "TKT-2026-0020",
    asset: "Leaking sink",
    priority: "high",
    status: "open",
    departmentId: 1,
    departmentName: "Facilities",
    categoryId: 2,
    serviceId: 3,
    createdById: 1,
    createdBy: { id: 1, name: "Requester", empId: "USR-1" },
    assignedToId: 2,
    assignedTo: { id: 2, name: "Resolver", empId: "AGT-2" },
  };
  const collections = {
    tickets: new MemoryCollection([source]),
    users: new MemoryCollection([
      { _id: 90, role: "admin", name: "Administrator", empId: "ADMIN" },
    ]),
    services: new MemoryCollection([
      { _id: 8, name: "Electrical repair", categoryId: 7, departmentId: 4 },
    ]),
    categories: new MemoryCollection([{ _id: 7, name: "Electrical" }]),
    departments: new MemoryCollection([{ _id: 4, name: "Electrical" }]),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
    ticketLinks: new MemoryCollection(),
  };
  setup(collections);
  const resolver = {
    _id: 2,
    role: "agent",
    departmentId: 1,
    name: "Resolver",
    empId: "AGT-2",
  };

  const linkedId = await ticketService.createLinkedTicket(resolver, 20, {
    categoryId: 7,
    serviceId: 8,
    departmentId: 4,
    asset: "Leaking sink",
    priority: "high",
    note: "Electrical inspection required",
  });

  const linked = collections.tickets.documents.find((ticket) => ticket._id === linkedId);
  assert.deepEqual(linked.parentTicket, { id: 20, code: source.code });
  assert.deepEqual(linked.participantIds, [1, 2]);
  assert.equal(linked.assignedToId, null);
  assert.ok(
    collections.activities.documents.some(
      (activity) =>
        activity.ticketId === source._id &&
        activity.action === "linked" &&
        activity.detail.includes("Electrical inspection required"),
    ),
  );
  assert.equal(collections.notifications.documents[0].userId, 1);
  assert.ok(collections.notifications.documents.some((notification) => notification.userId === 90));

  const adminLinks = await ticketService.listLinkedTickets();
  assert.equal(adminLinks.links.length, 1);
  assert.equal(adminLinks.links[0].sourceTicketCode, source.code);
  assert.equal(adminLinks.links[0].targetDepartment, "Electrical");
  assert.equal(adminLinks.links[0].note, "Electrical inspection required");
});

test("linked ticket status changes notify the source team and administrators", async () => {
  const linkedTicket = {
    _id: 30,
    code: "TKT-2026-0030",
    asset: "Electrical check",
    status: "in_progress",
    departmentId: 4,
    createdById: 1,
    assignedToId: 2,
    parentTicket: { id: 20, code: "TKT-2026-0020" },
  };
  const sourceTicket = {
    _id: 20,
    createdById: 1,
    assignedToId: 3,
  };
  const collections = {
    tickets: new MemoryCollection([sourceTicket, linkedTicket]),
    users: new MemoryCollection([
      { _id: 90, role: "admin", name: "Administrator", empId: "ADMIN" },
    ]),
    ticketOptions: new MemoryCollection(),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  };
  setup(collections);
  const resolver = {
    _id: 2,
    role: "agent",
    departmentId: 4,
    name: "Electrical resolver",
    empId: "AGT-4",
  };

  await ticketService.updateStatus(resolver, 30, "resolved");

  assert.equal(linkedTicket.status, "resolved");
  assert.deepEqual(
    collections.notifications.documents.map((notification) => notification.userId),
    [1, 3, 90],
  );
  assert.ok(
    collections.notifications.documents.every((notification) =>
      notification.body.includes("status changed to resolved"),
    ),
  );
});

test("requesters can only reopen their own resolved tickets", async () => {
  const ticket = {
    _id: 44,
    code: "TKT-2026-0044",
    asset: "Projector",
    status: "resolved",
    resolvedAt: new Date(),
    createdById: 1,
    assignedToId: 2,
  };
  const collections = {
    tickets: new MemoryCollection([ticket]),
    users: new MemoryCollection(),
    ticketOptions: new MemoryCollection(),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  };
  setup(collections);
  const owner = { _id: 1, role: "user", name: "Requester", empId: "USR-1" };
  const otherRequester = {
    _id: 3,
    role: "user",
    name: "Other requester",
    empId: "USR-3",
  };

  await assert.rejects(
    ticketService.updateStatus(otherRequester, ticket._id, "open"),
    (error) => error.status === 403,
  );
  await assert.rejects(
    ticketService.updateStatus(owner, ticket._id, "in_progress"),
    (error) => error.status === 403,
  );

  await ticketService.updateStatus(owner, ticket._id, "open");

  assert.equal(ticket.status, "open");
  assert.equal(collections.notifications.documents[0].userId, 2);
  assert.equal(collections.notifications.documents[0].title, "Ticket reopened by requester");
  assert.equal(collections.pushDeliveryQueue.documents[0].status, "pending");
});

test("requesters can confirm their own resolved ticket once and reopen it later", async () => {
  const ticket = {
    _id: 45,
    code: "TKT-2026-0045",
    asset: "Projector",
    status: "resolved",
    resolvedAt: new Date(),
    createdById: 1,
    assignedToId: 2,
  };
  const collections = {
    tickets: new MemoryCollection([ticket]),
    users: new MemoryCollection(),
    ticketOptions: new MemoryCollection(),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  };
  setup(collections);
  const owner = { _id: 1, role: "user", name: "Requester", empId: "USR-1" };
  const otherRequester = {
    _id: 3,
    role: "user",
    name: "Other requester",
    empId: "USR-3",
  };

  await assert.rejects(
    ticketService.confirmResolution(otherRequester, ticket._id),
    (error) => error.status === 403,
  );
  await ticketService.confirmResolution(owner, ticket._id);
  const confirmedAt = ticket.resolutionConfirmedAt;
  await ticketService.confirmResolution(owner, ticket._id);

  assert.ok(confirmedAt instanceof Date);
  assert.equal(ticket.resolutionConfirmedAt, confirmedAt);
  assert.equal(collections.activities.documents.length, 1);
  assert.equal(collections.notifications.documents[0].userId, 2);

  await ticketService.updateStatus(owner, ticket._id, "open");
  assert.equal(ticket.resolutionConfirmedAt, null);
});

test("requesters cannot reopen a resolved ticket after the configured window", async () => {
  const ticket = {
    _id: 451,
    code: "TKT-2026-0451",
    asset: "Projector",
    status: "resolved",
    resolvedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
    createdById: 1,
    assignedToId: 2,
  };
  setup({
    tickets: new MemoryCollection([ticket]),
    users: new MemoryCollection(),
    ticketOptions: new MemoryCollection(),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  });
  const owner = { _id: 1, role: "user", name: "Requester", empId: "USR-1" };

  await assert.rejects(
    ticketService.updateStatus(owner, ticket._id, "open"),
    (error) => error.status === 400 && /reopen window has expired/.test(error.message),
  );
  assert.equal(ticket.status, "resolved");
});

test("ticket status transitions follow the fixed workflow and preserve resolution dates", async () => {
  const ticket = {
    _id: 46,
    code: "TKT-2026-0046",
    asset: "Projector",
    status: "open",
    createdById: 1,
    assignedToId: 2,
  };
  const collections = {
    tickets: new MemoryCollection([ticket]),
    users: new MemoryCollection(),
    ticketOptions: new MemoryCollection(),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
  };
  setup(collections);
  const agent = { _id: 2, role: "agent", name: "Resolver", empId: "AGT-2" };
  const admin = { _id: 9, role: "admin", name: "Admin", empId: "ADM-9" };

  await assert.rejects(
    ticketService.updateStatus(agent, ticket._id, "resolved"),
    (error) => error.status === 400,
  );
  await ticketService.updateStatus(agent, ticket._id, "in_progress");
  await ticketService.updateStatus(agent, ticket._id, "waiting");
  await ticketService.updateStatus(agent, ticket._id, "resolved");
  const resolvedAt = ticket.resolvedAt;
  await ticketService.updateStatus(agent, ticket._id, "closed");

  assert.equal(ticket.status, "closed");
  assert.equal(ticket.resolvedAt, resolvedAt);
  await assert.rejects(
    ticketService.updateStatus(agent, ticket._id, "open"),
    (error) => error.status === 400,
  );
  await ticketService.updateStatus(admin, ticket._id, "open");
  assert.equal(ticket.status, "open");
  assert.equal(ticket.resolvedAt, null);

  const legacyTicket = {
    _id: 47,
    status: "waiting_for_parts",
    createdById: 1,
    assignedToId: 2,
  };
  setup({ tickets: new MemoryCollection([legacyTicket]) });
  await ticketService.updateStatus(agent, legacyTicket._id, "waiting");
  assert.equal(legacyTicket.status, "waiting");
});

test("dashboard ticket scopes include tickets shared through linked work", async () => {
  const linkedTicket = {
    _id: 31,
    code: "TKT-2026-0031",
    categoryName: "Electrical",
    categoryId: 7,
    serviceName: "Electrical check",
    serviceId: 8,
    departmentName: "Electrical",
    departmentId: 4,
    asset: "Electrical inspection",
    priority: "high",
    status: "open",
    createdById: 1,
    createdBy: { id: 1, name: "Requester", empId: "USR-1" },
    assignedToId: 4,
    assignedTo: { id: 4, name: "Electrical resolver", empId: "AGT-4" },
    participantIds: [1, 2, 4],
    parentTicket: { id: 20, code: "TKT-2026-0020" },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const regularTicket = {
    ...linkedTicket,
    _id: 32,
    code: "TKT-2026-0032",
    asset: "Regular service ticket",
    assignedToId: 2,
    assignedTo: { id: 2, name: "Resolver", empId: "AGT-2" },
    participantIds: [],
    parentTicket: undefined,
  };
  setup({ tickets: new MemoryCollection([linkedTicket, regularTicket]) });

  const resolverQueue = await ticketService.list(
    { _id: 2, role: "agent", departmentId: 1 },
    { scope: "assigned", page: 1, limit: 20, sort: "updated" },
  );
  assert.deepEqual(new Set(resolverQueue.data.map((ticket) => ticket.id)), new Set([31, 32]));
  assert.equal(resolverQueue.data[0].parentTicket.code, "TKT-2026-0020");

  const linkedQueue = await ticketService.list(
    { _id: 2, role: "agent", departmentId: 1 },
    {
      scope: "assigned",
      linkedOnly: true,
      page: 1,
      limit: 20,
      sort: "updated",
    },
  );
  assert.deepEqual(
    linkedQueue.data.map((ticket) => ticket.id),
    [linkedTicket._id],
  );

  const requesterQueue = await ticketService.list(
    { _id: 1, role: "user", departmentId: null },
    { scope: "raised", page: 1, limit: 20, sort: "updated" },
  );
  assert.deepEqual(
    requesterQueue.data.map((ticket) => ticket.id),
    [linkedTicket._id, regularTicket._id],
  );
});

test("ticket detail includes live status and context for related department tickets", async () => {
  const source = {
    _id: 40,
    code: "TKT-2026-0040",
    categoryName: "Facilities",
    categoryId: 2,
    serviceName: "Plumbing",
    serviceId: 3,
    departmentName: "Facilities",
    departmentId: 1,
    asset: "Sink leak",
    priority: "high",
    status: "in_progress",
    createdById: 1,
    createdBy: { id: 1, name: "Requester", empId: "USR-1" },
    assignedToId: 2,
    assignedTo: { id: 2, name: "Resolver", empId: "AGT-2" },
    participantIds: [3],
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const linked = {
    _id: 41,
    code: "TKT-2026-0041",
    departmentName: "Electrical",
    status: "resolved",
  };
  setup({
    tickets: new MemoryCollection([source, linked]),
    comments: new MemoryCollection(),
    activities: new MemoryCollection(),
    ticketLinks: new MemoryCollection([
      {
        _id: 50,
        sourceTicketId: source._id,
        sourceTicketCode: source.code,
        linkedTicketId: linked._id,
        linkedTicketCode: linked.code,
        targetDepartmentName: linked.departmentName,
        note: "Electrical inspection needed",
        createdBy: { id: 2, name: "Resolver", empId: "AGT-2" },
        createdAt: new Date(),
      },
    ]),
  });

  const detail = await ticketService.getById(
    { _id: 3, role: "agent", departmentId: 9 },
    source._id,
  );
  assert.deepEqual(detail.linkedTickets, [
    {
      id: linked._id,
      code: linked.code,
      department: linked.departmentName,
      status: linked.status,
      note: "Electrical inspection needed",
      createdAt: detail.linkedTickets[0].createdAt,
      createdBy: { id: 2, name: "Resolver", empId: "AGT-2" },
    },
  ]);
});

test("dashboard status groups count active and resolved tickets dynamically", async () => {
  const tickets = [
    { _id: 51, status: "open", createdById: 1, parentTicket: null },
    { _id: 52, status: "in_progress", createdById: 1 },
    { _id: 53, status: "waiting_for_parts", createdById: 1 },
    { _id: 54, status: "resolved", createdById: 1 },
    { _id: 55, status: "closed", createdById: 1 },
  ];
  setup({ tickets: new MemoryCollection(tickets) });
  const user = { _id: 1, role: "user", departmentId: null };
  const query = { scope: "raised", page: 1, limit: 20, sort: "updated" };

  const open = await ticketService.list(user, {
    ...query,
    statusGroup: "open",
  });

  assert.deepEqual(new Set(open.data.map((ticket) => ticket.id)), new Set([51, 52, 53]));
  assert.deepEqual(open.counts, {
    open: 1,
    in_progress: 1,
    waiting_for_parts: 1,
    resolved: 1,
    closed: 1,
  });

  const resolved = await ticketService.list(user, {
    ...query,
    statusGroup: "resolved",
  });
  assert.deepEqual(
    resolved.data.map((ticket) => ticket.id),
    [54],
  );
});

test("ticket list query accepts dynamic dashboard filters", () => {
  const { listQuery } = require("../src/controllers/ticket.controller");
  const parsed = listQuery.safeParse({
    scope: "raised",
    statusGroup: "open",
    linkedOnly: "true",
  });
  assert.equal(parsed.success, true);
  assert.equal(parsed.data.statusGroup, "open");
  assert.equal(parsed.data.linkedOnly, true);
  assert.equal(
    listQuery.safeParse({
      scope: "raised",
      statusGroup: "unknown",
    }).success,
    false,
  );
});

test("resolution deadlines breach once, notify assigned agents and admins, and backfill old tickets", async () => {
  const now = new Date("2026-12-02T12:00:00.000Z");
  const dueAt = new Date("2026-12-01T12:00:00.000Z");
  const collections = {
    tickets: new MemoryCollection([
      {
        _id: 70,
        code: "TKT-70",
        status: "in_progress",
        expectedClosingDays: 1,
        createdAt: dueAt,
        assignedToId: 3,
        createdById: 4,
        departmentId: 5,
        resolutionBreachedAt: null,
      },
      {
        _id: 71,
        code: "TKT-71",
        status: "resolved",
        expectedClosingDays: 1,
        createdAt: dueAt,
        assignedToId: 3,
        createdById: 4,
        departmentId: 5,
        resolutionDueAt: dueAt,
      },
      {
        _id: 72,
        code: "TKT-72",
        status: "in_progress",
        expectedClosingDays: 2,
        createdAt: dueAt,
        assignedToId: 3,
        createdById: 4,
        departmentId: 5,
        resolutionDueAt: new Date("2026-12-03T12:00:00.000Z"),
      },
      {
        _id: 73,
        code: "TKT-73",
        status: "closed",
        expectedClosingDays: 1,
        createdAt: dueAt,
        assignedToId: 3,
        createdById: 4,
        departmentId: 5,
        resolutionDueAt: dueAt,
        resolutionBreachedAt: null,
      },
      {
        _id: 74,
        code: "TKT-74",
        status: "in_progress",
        createdAt: dueAt,
        assignedToId: 3,
        createdById: 4,
        departmentId: 5,
        responseDueAt: dueAt,
        responseTargetSeconds: 3600,
        responseMetAt: null,
        responseBreachedAt: null,
        responseAtRiskAt: null,
        slaPausedAt: null,
      },
      {
        _id: 75,
        code: "TKT-75",
        status: "in_progress",
        createdAt: new Date(now.getTime() - 50 * 60 * 1000),
        assignedToId: 3,
        createdById: 4,
        departmentId: 5,
        responseDueAt: new Date(now.getTime() + 10 * 60 * 1000),
        responseTargetSeconds: 3600,
        responseMetAt: null,
        responseBreachedAt: null,
        responseAtRiskAt: null,
        slaPausedAt: null,
      },
    ]),
    users: new MemoryCollection([{ _id: 9, role: "admin" }]),
    activities: new MemoryCollection(),
    notifications: new MemoryCollection(),
    pushDeliveryQueue: new MemoryCollection(),
  };
  setup(collections);

  const firstRun = await ticketService.processResolutionSla(now);
  const secondRun = await ticketService.processResolutionSla(now);

  assert.equal(firstRun.backfilled, 1);
  assert.equal(firstRun.breached, 2);
  assert.equal(firstRun.responseBreached, 1);
  assert.equal(firstRun.atRisk, 1);
  assert.equal(secondRun.breached, 0);
  assert.equal(
    collections.tickets.documents.find(({ _id }) => _id === 70).resolutionDueAt.toISOString(),
    "2026-12-02T12:00:00.000Z",
  );
  assert.equal(
    collections.tickets.documents.find(({ _id }) => _id === 70).resolutionBreachedAt.toISOString(),
    now.toISOString(),
  );
  assert.equal(
    collections.notifications.documents.some(
      ({ userId, ticketCode }) => userId === 3 && ticketCode === "TKT-70",
    ),
    true,
  );
  assert.equal(
    collections.notifications.documents.some(
      ({ userId, ticketCode }) => userId === 9 && ticketCode === "TKT-70",
    ),
    true,
  );
  assert.equal(
    collections.notifications.documents.some(({ ticketCode, title }) => ticketCode === "TKT-74" && title.includes("response target breached")),
    true,
  );
  assert.equal(
    collections.notifications.documents.some(({ ticketCode, title }) => ticketCode === "TKT-75" && title.includes("at risk")),
    true,
  );
  assert.equal(
    collections.activities.documents.filter(({ action }) => action === "resolution_sla_breached")
      .length,
    1,
  );
  assert.equal(
    collections.tickets.documents.find(({ _id }) => _id === 71).resolutionBreachedAt,
    undefined,
  );
  assert.equal(
    collections.tickets.documents.find(({ _id }) => _id === 72).resolutionBreachedAt,
    undefined,
  );
});
