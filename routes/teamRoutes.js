import express from "express";
import TeamMember from "../models/TeamMember.js";

const router = express.Router();

// GET all team members
router.get("/", async (req, res) => {
  const members = await TeamMember.find();
  res.json(members);  
});

// CREATE
router.post("/", async (req, res) => {
  const member   = new TeamMember(req.body);
  await member.save();
  res.json({ message: "Team Member added", member });
});

export default router;
