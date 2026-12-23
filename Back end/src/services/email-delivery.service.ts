import nodemailer from "nodemailer";
import { config } from "../config/api-config.js";
import { logger } from "../lib/logger.js";

const transporter = config.SMTP_URL ? nodemailer.createTransport(config.SMTP_URL) : undefined;

async function deliverAuthLink(
  userId: string,
  email: string,
  subject: string,
  path: string,
  token: string,
): Promise<void> {
  if (!transporter) {
    logger.warn({ userId }, "Auth email was not sent because SMTP_URL is not configured");
    return;
  }

  const link = new URL(path, config.AUTH_PUBLIC_URL);
  link.searchParams.set("token", token);
  try {
    await transporter.sendMail({
      from: config.SMTP_FROM,
      to: email,
      subject,
      text: `Use this link to continue: ${link.toString()}\n\nThis link expires soon and can only be used once.`,
    });
  } catch (error) {
    const mailError = error as NodeJS.ErrnoException;
    logger.error(
      { userId, errorName: mailError.name, errorCode: mailError.code },
      "Auth email delivery failed",
    );
  }
}

export function sendVerificationEmail(userId: string, email: string, token: string): Promise<void> {
  return deliverAuthLink(userId, email, "Verify your Service Desk account", "/verify-email", token);
}

export function sendPasswordResetEmail(
  userId: string,
  email: string,
  token: string,
): Promise<void> {
  return deliverAuthLink(
    userId,
    email,
    "Reset your Service Desk password",
    "/reset-password",
    token,
  );
}
