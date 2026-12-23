const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { createHash, randomBytes } = require("node:crypto");
const nodemailer = require("nodemailer");
const { z } = require("zod");
const env = require("../config/env");
const { getDb, nextId } = require("../db");
const { unauthorized } = require("../utils/errors");
const { sessionCookieOptions } = require("../middleware/auth");
let mailTransport;

const loginSchema = z.object({
  empId: z.string().trim().min(1, "Enter your employee ID"),
  password: z.string().min(1, "Enter your password"),
});

const forgotPasswordSchema = z.object({
  empId: z.string().trim().min(1).max(32),
});

async function publicUser(user) {
  const department = user.departmentId
    ? await getDb()
        .collection("departments")
        .findOne({ _id: user.departmentId })
    : null;
  return {
    id: user._id,
    empId: user.empId,
    name: user.name,
    email: user.email ?? null,
    role: user.role,
    departmentId: user.departmentId ?? null,
    department: department?.name ?? null,
  };
}

async function login(req, res) {
  const { empId, password } = req.body;
  const user = await getDb().collection("users").findOne({
    empIdNormalized: empId.toLowerCase(),
  });
  if (!user || !(await bcrypt.compare(password, user.passwordHash)))
    throw unauthorized("Employee ID or password is incorrect");

  const token = jwt.sign(
    {
      sub: String(user._id),  
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
      institutionId: req.institution.id,
    },
    env.JWT_SECRET,
    { expiresIn: env.JWT_EXPIRES_IN },
  );
  if (req.headers.origin) {
    const maxAge = tokenMaxAgeSeconds(env.JWT_EXPIRES_IN);
    res.cookie("sd_session", token, { ...sessionCookieOptions(), maxAge: maxAge * 1000 });
    res.json({ user: await publicUser(user) });
    return;
  }
  res.json({ token, user: await publicUser(user) });
}

function tokenMaxAgeSeconds(value) {
  if (typeof value === "number") return value;
  const match = /^(\d+)(s|m|h|d)$/i.exec(value);
  if (!match) return 7 * 24 * 60 * 60;
  const multiplier = { s: 1, m: 60, h: 3600, d: 86400 }[match[2].toLowerCase()];
  return Number(match[1]) * multiplier;
}

async function requestPasswordReset(req, res) {
  const empIdNormalized = req.body.empId.trim().toLowerCase();
  const user = await getDb().collection("users").findOne({ empIdNormalized });
  let emailSent = false;
  if (env.SMTP_URL && user?.email) {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + env.PASSWORD_RESET_TTL_MINUTES * 60_000);
    await getDb().collection("users").updateOne(
      { _id: user._id },
      { $set: { passwordResetTokenHash: tokenHash, passwordResetExpiresAt: expiresAt } },
    );
    try {
      mailTransport ??= nodemailer.createTransport(env.SMTP_URL);
      const resetUrl = new URL("/reset-password", env.AUTH_PUBLIC_URL);
      resetUrl.searchParams.set("token", token);
      await mailTransport.sendMail({
        from: env.SMTP_FROM,
        to: user.email,
        subject: "Reset your Service Desk password",
        text: `Use this one-time link to reset your password: ${resetUrl.toString()}\n\nThe link expires in ${env.PASSWORD_RESET_TTL_MINUTES} minutes. If you did not request this, you can ignore this email.`,
      });
      emailSent = true;
    } catch (error) {
      await getDb().collection("users").updateOne(
        { _id: user._id, passwordResetTokenHash: tokenHash },
        { $unset: { passwordResetTokenHash: "", passwordResetExpiresAt: "" } },
      );
      console.error("Could not send a Service Desk password reset email:", error?.code ?? error?.name);
    }
  }
  if (user && !emailSent) {
    const requests = getDb().collection("passwordResetRequests");
    const pending = await requests.findOne({ empIdNormalized, status: "pending" });
    if (pending) {
      await requests.updateOne({ _id: pending._id }, { $set: { createdAt: new Date() } });
    } else {
      await requests.insertOne({
        _id: await nextId("passwordResetRequests"),
        empIdNormalized,
        status: "pending",
        createdAt: new Date(),
      });
    }
  }
  res.status(202).json({ message: "If the account exists, password recovery instructions have been sent." });
}

const resetPasswordSchema = z.object({
  token: z.string().min(32).max(128),
  password: z.string().min(12).max(128),
});

async function resetPassword(req, res) {
  const { token, password } = resetPasswordSchema.parse(req.body);
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const passwordHash = await bcrypt.hash(password, 12);
  const result = await getDb().collection("users").updateOne(
    { passwordResetTokenHash: tokenHash, passwordResetExpiresAt: { $gt: new Date() } },
    {
      $set: { passwordHash, passwordResetAt: new Date() },
      $inc: { tokenVersion: 1 },
      $unset: { passwordResetTokenHash: "", passwordResetExpiresAt: "" },
    },
  );
  if (result.matchedCount !== 1) throw unauthorized("The password reset link is invalid or expired.");
  res.json({ message: "Password updated. Sign in with your new password." });
}

const me = async (req, res) => res.json({ user: await publicUser(req.user) });

module.exports = {
  loginSchema,
  forgotPasswordSchema,
  login,
  requestPasswordReset,
  resetPassword,
  resetPasswordSchema,
  me,
};
