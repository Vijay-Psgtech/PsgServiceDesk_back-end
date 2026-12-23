const { z } = require("zod");
const service = require("../services/leave.service");
const { paginationQuery } = require("../utils/pagination");

const listQuery = paginationQuery;
const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const createBody = z.object({
  startDate: dateString,
  endDate: dateString,
  startTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .optional(),
  endTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .optional(),
});
const rejectionBody = z.object({
  reason: z.string().trim().min(3).max(500),
});
const idParam = z.object({ id: z.coerce.number().int().positive() });

async function list(req, res) {
  res.json(await service.listLeaves(req.user, req.query));
}

async function create(req, res) {
  const leave = await service.createLeave(req.user, req.body);
  res.status(201).json({ leave });
}

async function cancel(req, res) {
  const leave = await service.cancelLeave(req.user, req.params.id);
  res.json({ leave });
}

async function approve(req, res) {
  const leave = await service.approveLeave(req.user, req.params.id);
  res.json({ leave });
}

async function reject(req, res) {
  const leave = await service.rejectLeave(req.user, req.params.id, req.body.reason);
  res.json({ leave });
}

module.exports = {
  createBody,
  listQuery,
  rejectionBody,
  idParam,
  list,
  create,
  cancel,
  approve,
  reject,
};
