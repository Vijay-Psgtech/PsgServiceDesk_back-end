// backend/models/Otp.js
import mongoose from "mongoose";

const OtpSchema = new mongoose.Schema({
  email: { type: String, required: true, index: true, unique: true },
  otp: { type: String, required: true },
  createdAt: { type: Date, required: true, default: Date.now },
});

export default mongoose.model("Otp", OtpSchema);
