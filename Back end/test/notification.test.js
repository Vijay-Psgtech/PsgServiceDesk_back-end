const assert = require("node:assert/strict");
const test = require("node:test");

const dbModule = require("../src/db");
let currentDb;
dbModule.getDb = () => currentDb;
const notificationService = require("../src/services/notification.service");

function cursor(items) {
  return {
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    async toArray() {
      return items;
    },
  };
}

test("queued pushes send generic content and retain ticket routing data", async () => {
  const queueItem = {
    _id: 20,
    userId: 7,
    status: "pending",
    attempts: 0,
    availableAt: new Date(),
  };
  currentDb = {
    collection(name) {
      if (name === "pushDeliveryQueue") {
        return {
          find(filter) {
            if (
              queueItem.deleted ||
              (filter.status && filter.status !== queueItem.status)
            ) {
              return cursor([]);
            }
            return cursor([queueItem]);
          },
          async findOneAndUpdate(_filter, update) {
            queueItem.status = update.$set.status;
            queueItem.updatedAt = update.$set.updatedAt;
            queueItem.attempts += update.$inc.attempts;
            return queueItem;
          },
          async deleteOne() {
            queueItem.deleted = true;
          },
        };
      }
      if (name === "notifications") {
        return {
          async findOne() {
            return {
              _id: 20,
              userId: 7,
              ticketId: 44,
              title: "Ticket assigned to you",
              body: "Sensitive ticket details",
            };
          },
        };
      }
      if (name === "pushDeviceTokens") {
        return {
          find: () => cursor([{ token: "ExponentPushToken[test-device]" }]),
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  };

  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { data: [{ status: "ok" }] };
      },
    };
  };

  try {
    await notificationService.dispatchQueuedPushes();
  } finally {
    global.fetch = originalFetch;
  }

  assert.equal(requestBody[0].title, "Service Desk");
  assert.equal(requestBody[0].body, "You have a new update. Open the app to view it.");
  assert.equal(requestBody[0].data.ticketId, 44);
  assert.equal(queueItem.deleted, true);
});
