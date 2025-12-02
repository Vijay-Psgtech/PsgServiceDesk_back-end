// backend/routes/userRoutes.js
import express from "express";
import {
  getUsers,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
  getByUserId,
} from "../controllers/userController.js";

const router = express.Router();

router.get("/", getUsers);
router.get("/by-userid/:userId", getByUserId); // GET /api/users/by-userid/S10457
router.get("/:id", getUserById);
router.post("/", createUser);
router.put("/:id", updateUser);
router.delete("/:id", deleteUser);

export default router;
