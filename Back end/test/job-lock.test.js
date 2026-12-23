const assert = require("node:assert/strict");
const test = require("node:test");

const dbModule = require("../src/db");
const locks = new Map();
dbModule.getDb = () => ({
  collection(name) {
    assert.equal(name, "scheduledJobLocks");
    return {
      async findOneAndUpdate(filter, update) {
        const existing = locks.get(filter._id);
        const expiresAt = filter.$or[0].expiresAt.$lte;
        if (existing && existing.expiresAt > expiresAt) {
          const error = new Error("Duplicate lock key");
          error.code = 11000;
          throw error;
        }
        const document = { _id: filter._id, ...update.$set };
        locks.set(filter._id, document);
        return document;
      },
      async updateOne(filter, update) {
        const existing = locks.get(filter._id);
        if (!existing || existing.owner !== filter.owner) return { matchedCount: 0 };
        Object.assign(existing, update.$set);
        return { matchedCount: 1 };
      },
      async deleteOne(filter) {
        const existing = locks.get(filter._id);
        if (existing?.owner === filter.owner) locks.delete(filter._id);
      },
    };
  },
});

const { runWithJobLease } = require("../src/services/job-lock.service");

test("a lease prevents concurrent workers and releases after completion", async () => {
  locks.clear();
  let releaseOperation;
  let signalStarted;
  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });
  const operationGate = new Promise((resolve) => {
    releaseOperation = resolve;
  });

  const first = runWithJobLease("leave", async () => {
    signalStarted();
    await operationGate;
    return "processed";
  });
  await started;

  const second = await runWithJobLease("leave", async () => "duplicate");
  assert.deepEqual(second, { acquired: false });

  releaseOperation();
  assert.deepEqual(await first, { acquired: true, value: "processed" });
  assert.equal(locks.has("leave"), false);
});

test("a long-running job renews its lease for other workers", async () => {
  locks.clear();
  let releaseOperation;
  const operationGate = new Promise((resolve) => {
    releaseOperation = resolve;
  });

  const first = runWithJobLease(
    "long-running",
    async () => {
      await operationGate;
    },
    { leaseMs: 60, renewEveryMs: 10 },
  );
  await new Promise((resolve) => setTimeout(resolve, 30));

  const second = await runWithJobLease("long-running", async () => "duplicate", {
    leaseMs: 60,
    renewEveryMs: 10,
  });
  assert.deepEqual(second, { acquired: false });

  releaseOperation();
  assert.deepEqual(await first, { acquired: true, value: undefined });
  assert.equal(locks.has("long-running"), false);
});

test("an expired lease can be reclaimed after a worker crash", async () => {
  locks.clear();
  locks.set("sla", {
    _id: "sla",
    owner: "crashed-worker",
    expiresAt: new Date("2026-01-01T00:00:00.000Z"),
  });

  const result = await runWithJobLease("sla", async () => "recovered", {
    now: new Date("2026-01-01T00:01:00.000Z"),
    leaseMs: 1000,
  });

  assert.deepEqual(result, { acquired: true, value: "recovered" });
  assert.equal(locks.has("sla"), false);
});
