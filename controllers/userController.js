// backend/controllers/userController.js
import User from "../models/User.js";
import fs from "fs-extra";

/**
 * Basic CRUD for users. Exposes:
 * GET /api/users
 * GET /api/users/:id
 * POST /api/users
 * PUT /api/users/:id
 * DELETE /api/users/:id
 */

export const getUsers = async (req, res) => {
  try {
    const users = await User.find().sort({ createdAt: -1 }).lean();
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

export const getUserById = async (req, res) => {
  try {
    const user = await User.findById(req.params.id).lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

export const createUser = async (req, res) => {
  try {
    const payload = req.body;
    // ensure required fields present
    if (!payload.name || !payload.userId) {
      return res.status(400).json({ message: "name and userId required" });
    }
    const exists = await User.findOne({ userId: payload.userId });
    if (exists) return res.status(400).json({ message: "userId already exists" });

    const user = await User.create(payload);
    res.status(201).json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

export const updateUser = async (req, res) => {
  try {
    const updated = await User.findByIdAndUpdate(req.params.id, req.body, {
      new: true,
      runValidators: true,
    });
    if (!updated) return res.status(404).json({ message: "User not found" });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

export const deleteUser = async (req, res) => {
  try {
    const deleted = await User.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: "User not found" });
    res.json({ message: "User deleted" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// helper: get user by userId string (e.g. S10457)
export const getByUserId = async (req, res) => {
  try {
    const user = await User.findOne({ userId: req.params.userId }).lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
