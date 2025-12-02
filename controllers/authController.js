// backend/controllers/authController.js
import jwt from "jsonwebtoken";
import Otp from "../models/Otp.js";
import User from "../models/User.js";
import sendOtpEmail from "../utils/emailOtp.js";

const OTP_EXPIRE_MS = Number(process.env.OTP_EXPIRY_MS || 5 * 60 * 1000);
const genOTP = () => Math.floor(100000 + Math.random() * 900000).toString();

function signToken(user) {
  return jwt.sign({ id: user._id, role: user.role }, process.env.JWT_SECRET || "dev_secret", {
    expiresIn: "7d",
  });
}

export const sendOTP = async (req, res) => {
  try {
    const { email } = req.body;
    console.log("🔥 sendOTP called:", req.body);

    if (!email) return res.status(400).json({ success: false, message: "Email required" });

    const otp = genOTP();
    const now = new Date();

    // Upsert OTP record
    await Otp.findOneAndUpdate(
      { email },
      { email, otp, createdAt: now },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // Send email (throws if fail)
    try {
      await sendOtpEmail(email, otp);
      console.log("📩 OTP email sent to", email);
    } catch (err) {
      console.error("Failed to send OTP email:", err.message || err);
      return res.status(500).json({ success: false, message: "Failed to send OTP email" });
    }

    // for development only: include OTP in response (remove in prod)
    return res.json({ success: true, message: "OTP sent", otp });
  } catch (err) {
    console.error("sendOTP error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const verifyOTP = async (req, res) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) return res.status(400).json({ success: false, message: "Email and OTP required" });

    const record = await Otp.findOne({ email });
    if (!record) return res.status(400).json({ success: false, message: "OTP not found" });

    if (record.otp !== otp) return res.status(400).json({ success: false, message: "Invalid OTP" });

    if (Date.now() - new Date(record.createdAt).getTime() > OTP_EXPIRE_MS) {
      return res.status(400).json({ success: false, message: "OTP expired" });
    }

    // Find or create user
    let user = await User.findOne({ email });
    if (!user) {
      const newUserId = `U${Date.now().toString().slice(-6)}`;
      user = await User.create({ name: newUserId, userId: newUserId, email, role: "user" });
    }

    // Delete OTP record after use
    await Otp.deleteOne({ email });

    const token = signToken(user);
    return res.json({ success: true, message: "OTP verified", user, token });
  } catch (err) {
    console.error("verifyOTP error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

