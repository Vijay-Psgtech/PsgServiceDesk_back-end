const service = require("../services/ticket.service");
const pushService = require("../services/notification.service");
const { paginationQuery } = require("../utils/pagination");
const { z } = require("zod");

const listQuery = paginationQuery;
const pushTokenBody = z.object({
  token: z.string().regex(/^(Expo|Exponent)PushToken\[[^\]]+\]$/),
  platform: z.enum(["ios", "android"]),
});

const removePushTokenBody = z.object({
  token: z.string().regex(/^(Expo|Exponent)PushToken\[[^\]]+\]$/),
});

async function list(req, res) {
  res.json(await service.listNotifications(req.user, req.query));
}

async function markRead(req, res) {
  await service.markNotificationRead(req.user, req.params.id);
  res.status(204).end();
}

async function registerPushToken(req, res) {
  await pushService.registerPushToken(req.user, req.body.token, req.body.platform);
  res.status(204).end();
}

async function removePushToken(req, res) {
  await pushService.removePushToken(req.user, req.body.token);
  res.status(204).end();
}

module.exports = {
  listQuery,
  pushTokenBody,
  removePushTokenBody,
  list,
  markRead,
  registerPushToken,
  removePushToken,
};
