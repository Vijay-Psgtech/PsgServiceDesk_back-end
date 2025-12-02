// backend/controllers/ticketController.js (excerpt)
import Ticket from "../models/Ticket.js";

export const getTickets = async (req, res) => {
  try {
    const { assignedId, department } = req.query;
    const filter = {};
    if (assignedId) filter.assignedId = assignedId;
    if (department) filter.department = department;

    const tickets = await Ticket.find(filter).sort({ createdOn: -1 }).lean();
    res.json(tickets);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
