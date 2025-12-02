import express from "express";
import Ticket from "../models/Ticket.js";

const router = express.Router();

/* ================================
   GET ALL TICKETS
================================ */
router.get("/", async (req, res) => {
  try {                                        
    const tickets = await Ticket.find().sort({ createdAt: -1 });
    res.json(tickets);
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch tickets" });
  }
});

/* ================================
   CREATE A TICKET
================================ */
router.post("/", async (req, res) => {  
  try {
    const {
      ticketId,
      department,
      service,
      category,
      priority,
      assignedId,
      assignedTo,
      status,
      createdOn,
      completedOn,
      estimatedTime,
      completedTime,
    } = req.body;

    const ticket = new Ticket({
      ticketId,
      department,
      service,
      category,
      priority,
      assignedId,
      assignedTo,
      status,
      createdOn: createdOn ? new Date(createdOn) : null,
      completedOn: completedOn ? new Date(completedOn) : null,
      estimatedTime,
      completedTime,
    });

    await ticket.save();

    res.json({
      message: "Ticket created successfully",
      ticket,
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to create ticket" });
  }
});

export default router;
