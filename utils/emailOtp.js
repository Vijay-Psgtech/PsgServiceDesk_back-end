// utils/emailOtp.js
import sgMail from "@sendgrid/mail";
import dotenv from "dotenv";
dotenv.config();

sgMail.setApiKey(process.env.SENDGRID_API_KEY);

export default async function sendOtpEmail(to, otp) {
  try {
    console.log("📧 Sending OTP to:", to);

    const msg = {
      to,
      from: process.env.EMAIL_FROM, // must be verified sender
      subject: "Your OTP Code",
      html: `
        <h2>Your OTP Code</h2>
        <p style="font-size:20px;">Your OTP is <b>${otp}</b></p>
        <p>This OTP will expire in 5 minutes.</p>
      `,
    };

    await sgMail.send(msg);

    console.log("✅ SendGrid Email Sent Successfully");
  } catch (error) {
    console.error("❌ SendGrid Error:", error.response?.body || error.message);
    throw new Error("Failed to send OTP email");
  }
}
