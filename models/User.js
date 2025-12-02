// backend/models/User.js
import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    userId: { type: String, required: true, unique: true }, // e.g. S10457
    department: { type: String, default: "IT" },
    institution: { type: String },
    email: { type: String, unique: true, sparse: true },
    phone: { type: String, unique: true, sparse: true },
    role: { type: String, enum: ["user", "admin"], default: "user" },
    leaveDates: { type: [String], default: [] }, // iso dates yyyy-mm-dd strings
    active: { type: Boolean, default: true },
    passwordHash: { type: String }, // optional (if you add password flow later)
  },
  { timestamps: true }
);

export default mongoose.models.User || mongoose.model("User", userSchema);
