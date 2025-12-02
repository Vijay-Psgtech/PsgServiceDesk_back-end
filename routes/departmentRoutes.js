import express from "express";
import Department from "../models/Department.js";

const router = express.Router();

// GET departments
router.get("/", async (req, res) => {
  const deps = await Department.find();
  res.json(deps.map((d) => d.name));
});

// CREATE
router.post("/", async (req, res) => {
  const dept = new Department(req.body);
  await dept.save();
  res.json({ message: "Department added", dept });
});

export default router;
