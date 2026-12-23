const assert = require("node:assert/strict");
const test = require("node:test");
const { MongoClient } = require("mongodb");
const { MongoMemoryServer } = require("mongodb-memory-server-core");

test(
  "isolates forty configured institution databases and enforces employee ID uniqueness",
  { timeout: 180_000 },
  async () => {
    const mongo = await MongoMemoryServer.create();
    const ids = [
      "default",
      ...Array.from({ length: 39 }, (_, index) =>
        `tenant-${String(index + 1).padStart(2, "0")}`,
      ),
    ];
    const baseName = "service_desk_tenant_test";
    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = "test-legacy-secret-with-enough-distinct-characters-012345";
    process.env.MONGODB_URI = mongo.getUri();
    process.env.MONGODB_DB = baseName;
    process.env.DEFAULT_INSTITUTION = "default";
    process.env.INSTITUTIONS = JSON.stringify(
      ids.map((id) => ({ id, name: id, timezone: "UTC" })),
    );
    process.env.CORS_ORIGINS = "";

    const dbModule = require("../src/db");
    const directClient = new MongoClient(mongo.getUri());
    try {
      await dbModule.connectDb();
      await directClient.connect();

      for (const id of ids) {
        await dbModule.withInstitution(id, async () => {
          const database = dbModule.getDb();
          await database.collection("tenantProbe").insertOne({ _id: "scope", id });
          assert.equal(
            (await database.collection("tenantProbe").findOne({ _id: "scope" })).id,
            id,
          );
          assert.equal(
            database.databaseName,
            id === "default" ? baseName : `${baseName}_${id}`,
          );
        });
      }

      const users = dbModule.getDb().collection("users");
      const employeeIndex = (await users.indexes()).find(
        ({ name }) => name === "empIdNormalized_unique",
      );
      assert.equal(employeeIndex.unique, true);
      await users.insertOne({ _id: "first", empIdNormalized: "shared-id" });
      await assert.rejects(
        users.insertOne({ _id: "second", empIdNormalized: "shared-id" }),
        (error) => error.code === 11000,
      );

      const legacyDatabase = directClient.db(`${baseName}_tenant-39`);
      const legacyUsers = legacyDatabase.collection("users");
      await legacyUsers.dropIndex("empIdNormalized_unique");
      await legacyUsers.createIndex(
        { empIdNormalized: 1 },
        { partialFilterExpression: { empIdNormalized: { $exists: true } } },
      );
      await legacyUsers.insertMany([
        { _id: "duplicate-one", empIdNormalized: "duplicate-id" },
        { _id: "duplicate-two", empIdNormalized: "duplicate-id" },
      ]);

      await dbModule.closeDb();
      await dbModule.connectDb();
      await assert.rejects(
        dbModule.withInstitution("tenant-39", async () => undefined),
        /duplicate normalized employee IDs exist/,
      );
    } finally {
      await dbModule.closeDb();
      await directClient.close();
      await mongo.stop();
    }
  },
);
