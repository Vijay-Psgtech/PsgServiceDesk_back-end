// backend/routes/authRoutes.js
import express from "express";
import { sendOTP, verifyOTP } from "../controllers/authController.js";

const router = express.Router();

router.post("/send-otp", (req, res, next) => {
  console.log("📨 Route Hit → /api/auth/send-otp", req.body);
  next();
}, sendOTP);

router.post("/verify-otp", (req, res, next) => {
  console.log("📨 Route Hit → /api/auth/verify-otp", req.body);
  next();
}, verifyOTP);

export default router;

