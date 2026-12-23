const { getDb } = require("../db");

const retryTimers = new Map();

function schedulePushRetry(db, delay) {
  const key = db.databaseName ?? db;
  const dueAt = Date.now() + delay;
  const existing = retryTimers.get(key);
  if (existing && existing.dueAt <= dueAt) return;
  if (existing) clearTimeout(existing.timer);

  const timer = setTimeout(() => {
    retryTimers.delete(key);
    dispatchQueuedPushes().catch((error) => {
      console.error("Could not retry queued push notifications:", error);
      schedulePushRetry(db, 60_000);
    });
  }, delay);
  timer.unref?.();
  retryTimers.set(key, { timer, dueAt });
}

async function createNotification(notification, session) {
  await getDb()
    .collection("notifications")
    .insertOne(notification, { session });
  await getDb()
    .collection("pushDeliveryQueue")
    .insertOne(
      {
        _id: notification._id,
        userId: notification.userId,
        status: "pending",
        attempts: 0,
        availableAt: new Date(),
        updatedAt: new Date(),
      },
      { session },
    );
}

async function registerPushToken(user, token, platform) {
  await getDb()
    .collection("pushDeviceTokens")
    .updateOne(
      { token },
      {
        $set: {
          userId: user._id,
          token,
          platform,
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
}

async function removePushToken(user, token) {
  await getDb()
    .collection("pushDeviceTokens")
    .deleteOne({ userId: user._id, token });
}

async function dispatchQueuedPushes() {
  const db = getDb();
  const now = new Date();
  const staleBefore = new Date(now.getTime() - 2 * 60_000);
  const pending = await db
    .collection("pushDeliveryQueue")
    .find({
      $or: [
        { status: "pending", availableAt: { $lte: now } },
        { status: "sending", updatedAt: { $lt: staleBefore } },
      ],
    })
    .sort({ availableAt: 1, _id: 1 })
    .limit(50)
    .toArray();

  for (const item of pending) {
    const result = await db.collection("pushDeliveryQueue").findOneAndUpdate(
      { _id: item._id, status: item.status },
      {
        $set: { status: "sending", updatedAt: new Date() },
        $inc: { attempts: 1 },
      },
      { returnDocument: "after" },
    );
    const claimed = result?.value ?? result;
    if (!claimed) continue;

    try {
      const notification = await db
        .collection("notifications")
        .findOne({ _id: claimed._id, userId: claimed.userId });
      if (!notification) {
        await db
          .collection("pushDeliveryQueue")
          .deleteOne({ _id: claimed._id });
        continue;
      }

      const devices = await db
        .collection("pushDeviceTokens")
        .find({ userId: claimed.userId })
        .toArray();
      if (!devices.length) {
        await db
          .collection("pushDeliveryQueue")
          .deleteOne({ _id: claimed._id });
        continue;
      }

      const invalidTokens = [];
      for (let offset = 0; offset < devices.length; offset += 100) {
        const batch = devices.slice(offset, offset + 100);
        const response = await fetch("https://exp.host/--/api/v2/push/send", {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Accept-Encoding": "gzip, deflate",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(
            batch.map(({ token }) => ({
              to: token,
              sound: "default",
              title: "Service Desk",
              body: "You have a new update. Open the app to view it.",
              data: {
                ticketId: notification.ticketId ?? null,
                notificationId: notification._id,
              },
            })),
          ),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
          throw new Error(`Expo push service returned HTTP ${response.status}`);
        }
        const payload = await response.json();
        const receipts = Array.isArray(payload.data) ? payload.data : [];
        if (receipts.length !== batch.length) {
          throw new Error("Expo returned an incomplete push notification result");
        }
        for (let index = 0; index < receipts.length; index += 1) {
          if (receipts[index]?.status !== "error") continue;
          if (receipts[index]?.details?.error === "DeviceNotRegistered") {
            invalidTokens.push(batch[index].token);
          } else {
            throw new Error(
              receipts[index]?.message || "Expo could not deliver a push notification",
            );
          }
        }
      }
      if (invalidTokens.length) {
        await db
          .collection("pushDeviceTokens")
          .deleteMany({ token: { $in: invalidTokens } });
      }

      await db
        .collection("pushDeliveryQueue")
        .deleteOne({ _id: claimed._id });
    } catch (error) {
      const failedPermanently = claimed.attempts >= 5;
      const retryDelay = Math.min(
        60_000 * 2 ** (claimed.attempts - 1),
        60 * 60_000,
      );
      await db.collection("pushDeliveryQueue").updateOne(
        { _id: claimed._id },
        {
          $set: {
            status: failedPermanently ? "failed" : "pending",
            availableAt: new Date(Date.now() + retryDelay),
            lastError: error.message,
            updatedAt: new Date(),
          },
        },
      );
      if (!failedPermanently) schedulePushRetry(db, retryDelay);
      console.error("Could not send a Service Desk push notification:", error);
    }
  }

  const nowAfterDispatch = Date.now();
  const [pendingQueue, sendingQueue] = await Promise.all([
    db.collection("pushDeliveryQueue")
      .find({ status: "pending" })
      .sort({ availableAt: 1 })
      .limit(1)
      .toArray(),
    db.collection("pushDeliveryQueue")
      .find({ status: "sending" })
      .sort({ updatedAt: 1 })
      .limit(1)
      .toArray(),
  ]);
  const nextAvailableAt = pendingQueue[0]?.availableAt
    ? pendingQueue[0].availableAt.getTime()
    : Infinity;
  const staleSendingAt = sendingQueue[0]?.updatedAt
    ? sendingQueue[0].updatedAt.getTime() + 2 * 60_000
    : Infinity;
  const nextAttemptAt = Math.min(
    nextAvailableAt,
    staleSendingAt,
  );
  if (Number.isFinite(nextAttemptAt)) {
    schedulePushRetry(db, Math.max(0, nextAttemptAt - nowAfterDispatch));
  }
}

module.exports = {
  createNotification,
  registerPushToken,
  removePushToken,
  dispatchQueuedPushes,
};
