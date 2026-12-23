const { randomUUID } = require("node:crypto");
const { getDb } = require("../db");

const defaultLeaseMs = 10 * 60 * 1000;

async function runWithJobLease(jobId, operation, options = {}) {
  const now = options.now ?? new Date();
  const leaseMs = options.leaseMs ?? defaultLeaseMs;
  const owner = randomUUID();
  const locks = getDb().collection("scheduledJobLocks");
  let lock;

  try {
    lock = await locks.findOneAndUpdate(
      {
        _id: jobId,
        $or: [{ expiresAt: { $lte: now } }, { expiresAt: { $exists: false } }],
      },
      { $set: { owner, expiresAt: new Date(now.getTime() + leaseMs) } },
      { upsert: true, returnDocument: "after" },
    );
  } catch (error) {
    if (error.code === 11000) return { acquired: false };
    throw error;
  }

  const acquired = (lock?.value ?? lock)?.owner === owner;
  if (!acquired) return { acquired: false };

  let renewalError;
  let renewal = Promise.resolve();
  const heartbeat = setInterval(
    () => {
      renewal = renewal.then(async () => {
        if (renewalError) return;
        try {
          const result = await locks.updateOne(
            { _id: jobId, owner },
            { $set: { expiresAt: new Date(Date.now() + leaseMs) } },
          );
          if (result.matchedCount !== 1) {
            throw new Error(`Lost lease for scheduled job "${jobId}".`);
          }
        } catch (error) {
          renewalError = error;
          console.error(`Could not renew lease for scheduled job "${jobId}":`, error);
        }
      });
    },
    options.renewEveryMs ?? Math.max(1000, Math.floor(leaseMs / 3)),
  );
  heartbeat.unref?.();

  try {
    const value = await operation();
    await renewal;
    if (renewalError) throw renewalError;
    return { acquired: true, value };
  } finally {
    clearInterval(heartbeat);
    await renewal;
    await locks.deleteOne({ _id: jobId, owner });
  }
}

module.exports = { runWithJobLease };
