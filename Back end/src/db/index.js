const { MongoClient } = require("mongodb");
const { AsyncLocalStorage } = require("node:async_hooks");
const env = require("../config/env");

const client = new MongoClient(env.MONGODB_URI, { promoteBuffers: true });
const institutionContext = new AsyncLocalStorage();
const institutionSettings = new AsyncLocalStorage();
const indexedDatabases = new Map();
let database;
let transactionsSupported = false;

function supportsTransactions(hello) {
  return Boolean(hello.setName || hello.msg === "isdbgrid");
}

function getInstitutionTimeZone() {
  return institutionSettings.getStore()?.timezone ?? "UTC";
}

function getDatabaseReadiness() {
  return { connected: Boolean(database), transactionsSupported };
}

function isUnsupportedTransactionError(error) {
  return (
    error?.code === 20 &&
    error.codeName === "IllegalOperation" &&
    /Transaction numbers are only allowed on a replica set member or mongos/.test(error.message)
  );
}

async function connectDb() {
  if (database) return database;
  await client.connect();
  database = client.db(env.MONGODB_DB);
  let hello;
  try {
    hello = await client.db("admin").command({ hello: 1 });
  } catch (error) {
    if (error.code !== 59) throw error;
    hello = await client.db("admin").command({ isMaster: 1 });
  }
  transactionsSupported = supportsTransactions(hello);
  if (!transactionsSupported) {
    if (env.NODE_ENV === "production") {
      throw new Error(
        "Production requires MongoDB transactions. Use a replica set or sharded cluster before starting the API.",
      );
    }
    console.warn(
      "Standalone MongoDB detected; multi-document writes will run without transactions. Use a replica set for atomic writes.",
    );
  }

  await ensureIndexes(database);
  return database;
}

async function ensureIndexes(target) {
  const existing = indexedDatabases.get(target.databaseName);
  if (existing) return existing;
  const pending = (async () => {
    await ensureEmployeeIdIndex(target);
    await Promise.all([
      target.collection("departments").createIndex({ name: 1 }, { unique: true }),
      target.collection("categories").createIndex({ name: 1 }, { unique: true }),
      target.collection("passwordResetRequests").createIndex({ status: 1, createdAt: 1 }),
      target.collection("services").createIndex({ categoryId: 1, name: 1 }),
      target.collection("tickets").createIndex({ code: 1 }, { unique: true }),
      target.collection("tickets").createIndex({ createdById: 1, createdAt: -1 }),
      target.collection("tickets").createIndex({ createdAt: -1 }),
      target.collection("tickets").createIndex({ assignedToId: 1, status: 1 }),
      target.collection("tickets").createIndex({ departmentId: 1, status: 1 }),
      target.collection("tickets").createIndex({ "parentTicket.id": 1, updatedAt: -1 }),
      target.collection("ticketLinks").createIndex({ sourceTicketId: 1, createdAt: 1 }),
      target.collection("ticketLinks").createIndex({ linkedTicketId: 1, createdAt: 1 }),
      target.collection("notifications").createIndex({ userId: 1, createdAt: -1 }),
      target.collection("pushDeviceTokens").createIndex({ token: 1 }, { unique: true }),
      target.collection("pushDeviceTokens").createIndex({ userId: 1 }),
      target.collection("pushDeliveryQueue").createIndex({ status: 1, availableAt: 1 }),
      target.collection("activities").createIndex({ ticketId: 1, createdAt: 1 }),
      target.collection("activities").createIndex({ createdById: 1, createdAt: -1 }),
      target.collection("activities").createIndex({ assignedToId: 1, createdAt: -1 }),
      target.collection("activities").createIndex({ departmentId: 1, createdAt: -1 }),
      target.collection("activities").createIndex({ participantIds: 1, createdAt: -1 }),
      target.collection("activities").createIndex({ createdAt: -1 }),
      target.collection("activities").createIndex({ leaveId: 1, ticketId: 1 }),
      target.collection("comments").createIndex({ ticketId: 1, createdAt: 1 }),
      target.collection("workSessions").createIndex({ userId: 1, startedAt: -1 }),
      target.collection("workSessions").createIndex({ startedAt: -1 }),
      target.collection("workSessions").createIndex({ reviewStatus: 1, startedAt: -1 }),
      target.collection("workSessions").createIndex({ ticketId: 1, startedAt: -1 }),
      target
        .collection("workSessions")
        .createIndex(
          { userId: 1 },
          { unique: true, partialFilterExpression: { status: "active" } },
        ),
      target.collection("leaves").createIndex({ agentId: 1, startDate: 1, endDate: 1 }),
      target.collection("leaves").createIndex({ status: 1, startDate: 1, endDate: 1 }),
      target.collection("leaves").createIndex({ status: 1, endAt: 1, endDate: 1, _id: 1 }),
      target.collection("leaves").createIndex({ startDate: 1, endDate: 1 }),
      target.collection("auditLogs").createIndex({ createdAt: -1, entityType: 1 }),
      target
        .collection("tickets")
        .createIndex(
          { resolutionDueAt: 1, resolutionBreachedAt: 1 },
          { name: "resolution_sla_due" },
        ),
      target
        .collection("tickets")
        .createIndex(
          { responseDueAt: 1, responseMetAt: 1, responseBreachedAt: 1 },
          { name: "response_sla_due" },
        ),
    ]);
  })();
  indexedDatabases.set(target.databaseName, pending);
  try {
    await pending;
  } catch (error) {
    indexedDatabases.delete(target.databaseName);
    throw error;
  }
}

async function ensureEmployeeIdIndex(target) {
  const users = target.collection("users");
  const usersCollectionExists = await target
    .listCollections({ name: "users" }, { nameOnly: true })
    .hasNext();
  if (!usersCollectionExists) {
    await users.createIndex(
      { empIdNormalized: 1 },
      {
        name: "empIdNormalized_unique",
        unique: true,
        partialFilterExpression: { empIdNormalized: { $type: "string" } },
      },
    );
    return;
  }

  const matchingIndexes = (await users.indexes()).filter(
    (index) =>
      Object.keys(index.key).length === 1 &&
      index.key.empIdNormalized === 1 &&
      index.name !== "_id_",
  );
  if (matchingIndexes.some((index) => index.unique)) return;

  const duplicates = await users
    .aggregate([
      { $match: { empIdNormalized: { $type: "string" } } },
      { $group: { _id: "$empIdNormalized", count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 1 },
    ])
    .toArray();
  if (duplicates.length) {
    throw new Error(
      `Cannot enforce employee ID uniqueness in ${target.databaseName}: duplicate normalized employee IDs exist. Resolve those duplicates, then restart the API.`,
    );
  }

  for (const index of matchingIndexes) {
    try {
      await users.dropIndex(index.name);
    } catch (error) {
      if (error.code !== 27) throw error;
    }
  }

  const refreshedIndexes = await users.indexes();
  if (
    refreshedIndexes.some(
      (index) =>
        Object.keys(index.key).length === 1 && index.key.empIdNormalized === 1 && index.unique,
    )
  ) {
    return;
  }

  try {
    await users.createIndex(
      { empIdNormalized: 1 },
      {
        name: "empIdNormalized_unique",
        unique: true,
        partialFilterExpression: { empIdNormalized: { $type: "string" } },
      },
    );
  } catch (error) {
    if (error.code === 11000) {
      throw new Error(
        `Cannot enforce employee ID uniqueness in ${target.databaseName}: duplicate normalized employee IDs exist. Resolve those duplicates, then restart the API.`,
      );
    }
    throw error;
  }
}

function getDb() {
  const current = institutionContext.getStore();
  if (current) return current;
  if (!database) throw new Error("MongoDB has not been connected");
  return database;
}

async function withInstitution(institutionId, operation) {
  if (!database) throw new Error("MongoDB has not been connected");
  const institution = env.institutions.find(({ id }) => id === institutionId);
  if (!institution) throw new Error(`Unknown institution: ${institutionId}`);
  const target =
    institutionId === env.DEFAULT_INSTITUTION
      ? database
      : client.db(`${env.MONGODB_DB}_${institutionId}`);
  await ensureIndexes(target);
  return institutionSettings.run(institution, () => institutionContext.run(target, operation));
}

function listInstitutions() {
  return env.institutions.map(({ id, name, timezone }) => ({
    id,
    name,
    timezone,
    isDefault: id === env.DEFAULT_INSTITUTION,
  }));
}

async function nextId(name, session) {
  const result = await getDb()
    .collection("counters")
    .findOneAndUpdate(
      { _id: name },
      { $inc: { value: 1 } },
      { upsert: true, returnDocument: "after", session },
    );
  const counter = result && Object.hasOwn(result, "_id") ? result : result?.value;
  return counter.value;
}

async function runTransaction(operation) {
  if (!transactionsSupported) return operation(undefined, getDb());

  return runTransactionWithFallback(
    operation,
    () => client.startSession(),
    getDb,
    () => {
      transactionsSupported = false;
    },
  );
}

async function runTransactionWithFallback(
  operation,
  startSession,
  getDatabase,
  disableTransactions,
) {
  const session = startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      result = await operation(session, getDatabase());
    });
    return result;
  } catch (error) {
    if (!isUnsupportedTransactionError(error)) throw error;
    if (env.NODE_ENV === "production") throw error;
    disableTransactions();
    console.warn(
      "MongoDB rejected a transaction; retrying this and future multi-document writes without transactions.",
    );
    return await operation(undefined, getDatabase());
  } finally {
    await session.endSession();
  }
}

async function closeDb() {
  database = undefined;
  indexedDatabases.clear();
  await client.close();
}

module.exports = {
  connectDb,
  getDb,
  withInstitution,
  listInstitutions,
  getInstitutionTimeZone,
  nextId,
  runTransaction,
  runTransactionWithFallback,
  supportsTransactions,
  getDatabaseReadiness,
  closeDb,
};
