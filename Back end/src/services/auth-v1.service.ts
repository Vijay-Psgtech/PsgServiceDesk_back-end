import { randomBytes, createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { Types } from "mongoose";
import type { AuthResponse, UserPublicProfile, UserRole } from "@servicedesk/shared";
import { AuditEventModel, RefreshTokenModel, UserModel, type User } from "../models/index.js";
import { config } from "../config/api-config.js";
import { Unauthorized } from "../lib/app-error.js";
import { sendPasswordResetEmail, sendVerificationEmail } from "./email-delivery.service.js";

const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const LOGIN_LOCK_THRESHOLD = 5;
const LOGIN_LOCK_BASE_MS = 15 * 60 * 1000;
const LOGIN_LOCK_MAX_MS = 24 * 60 * 60 * 1000;
const dummyPasswordHash = bcrypt.hash(randomBytes(32).toString("base64url"), 12);
const genericLoginError = "Invalid credentials.";
const recoveryResponseMessage =
  "If an account matches the provided information, instructions will be sent.";

interface DeviceInfo {
  userAgent?: string;
  platform?: "ios" | "android" | "web";
}

interface AuthContext {
  requestId?: string;
}

interface AuthIdentity {
  empId: string;
  password: string;
}

function hashOpaqueToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function createOpaqueToken(): string {
  return randomBytes(48).toString("base64url");
}

function durationMilliseconds(value: string): number {
  const match = /^(\d{1,6})([smhd])$/i.exec(value);
  if (!match) throw new Error("Configured token lifetime has an unsupported format.");
  const factors: Record<string, number> = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  return Number(match[1]) * factors[match[2].toLowerCase()];
}

function getDeviceInfo(userAgent?: string): DeviceInfo {
  const normalizedUserAgent = userAgent?.slice(0, 512);
  const lowerAgent = normalizedUserAgent?.toLowerCase() ?? "";
  const platform =
    lowerAgent.includes("iphone") || lowerAgent.includes("ipad")
      ? "ios"
      : lowerAgent.includes("android")
        ? "android"
        : normalizedUserAgent
          ? "web"
          : undefined;
  return {
    ...(normalizedUserAgent ? { userAgent: normalizedUserAgent } : {}),
    ...(platform ? { platform } : {}),
  };
}

function publicProfile(user: Pick<User, "_id" | "fullName" | "role">): UserPublicProfile {
  return {
    id: user._id.toString(),
    fullName: user.fullName,
    role: user.role,
    departmentName: null,
  };
}

function createAccessToken(userId: string, role: UserRole): string {
  return jwt.sign({ sub: userId, role }, config.JWT_ACCESS_SECRET, {
    algorithm: "HS256",
    expiresIn: config.JWT_ACCESS_TTL as jwt.SignOptions["expiresIn"],
  });
}

async function createAuthResponse(
  user: Pick<User, "_id" | "fullName" | "role" | "institutionId">,
  deviceInfo: DeviceInfo,
): Promise<AuthResponse> {
  const now = new Date();
  const refreshToken = createOpaqueToken();
  const refreshTokenExpiresAt = new Date(
    now.getTime() + durationMilliseconds(config.JWT_REFRESH_TTL),
  );
  await RefreshTokenModel.create({
    institutionId: user.institutionId,
    userId: user._id,
    tokenHash: hashOpaqueToken(refreshToken),
    tokenFamilyId: new Types.ObjectId(),
    deviceInfo,
    expiresAt: refreshTokenExpiresAt,
  });

  return {
    user: publicProfile(user),
    tokens: {
      accessToken: createAccessToken(user._id.toString(), user.role),
      refreshToken,
      accessTokenExpiresAt: new Date(
        now.getTime() + durationMilliseconds(config.JWT_ACCESS_TTL),
      ).toISOString(),
      refreshTokenExpiresAt: refreshTokenExpiresAt.toISOString(),
      tokenType: "Bearer",
    },
  };
}

async function auditAuthEvent(input: {
  institutionId: string;
  action: string;
  requestId?: string;
  userId?: Types.ObjectId;
  role?: UserRole;
  entityType?: "Authentication" | "RefreshToken" | "User";
  entityId?: Types.ObjectId | null;
}): Promise<void> {
  await AuditEventModel.create({
    institutionId: input.institutionId,
    actorId: input.userId ?? null,
    actorRole: input.role ?? null,
    entityType: input.entityType ?? "Authentication",
    entityId: input.entityId ?? input.userId ?? null,
    action: input.action,
    requestId: input.requestId,
  });
}

function identityQuery(identity: string): Record<string, unknown> {
  return {
    $or: [{ employeeId: identity }, { email: identity.trim().toLowerCase() }],
  };
}

async function findUserByIdentity(identity: string, withPassword = false) {
  const query = identityQuery(identity);
  const defaultUserQuery = UserModel.findOne({
    institutionId: config.DEFAULT_INSTITUTION,
    ...query,
  });
  if (withPassword) defaultUserQuery.select("+passwordHash");
  const defaultUser = await defaultUserQuery;
  if (defaultUser) return defaultUser;

  const matchesQuery = UserModel.find(query).limit(2);
  if (withPassword) matchesQuery.select("+passwordHash");
  const matches = await matchesQuery;
  return matches.length === 1 ? matches[0] : null;
}

async function findUserByEmail(email: string) {
  const normalizedEmail = email.trim().toLowerCase();
  const defaultUser = await UserModel.findOne({
    institutionId: config.DEFAULT_INSTITUTION,
    email: normalizedEmail,
  });
  if (defaultUser) return defaultUser;

  const matches = await UserModel.find({ email: normalizedEmail }).limit(2);
  return matches.length === 1 ? matches[0] : null;
}

async function recordLoginFailure(
  user: Awaited<ReturnType<typeof findUserByIdentity>>,
  context: AuthContext,
) {
  if (user?.isActive) {
    const updatedUser = await UserModel.findByIdAndUpdate(
      user._id,
      { $inc: { failedLoginAttempts: 1 } },
      { returnDocument: "after", projection: { failedLoginAttempts: 1 } },
    );
    const attempts = updatedUser?.failedLoginAttempts ?? 0;
    if (attempts >= LOGIN_LOCK_THRESHOLD) {
      const lockPeriods = Math.floor((attempts - LOGIN_LOCK_THRESHOLD) / LOGIN_LOCK_THRESHOLD);
      const lockMs = Math.min(LOGIN_LOCK_BASE_MS * 2 ** lockPeriods, LOGIN_LOCK_MAX_MS);
      const now = new Date();
      await UserModel.updateOne(
        { _id: user._id, $or: [{ lockUntil: null }, { lockUntil: { $lte: now } }] },
        { $set: { lockUntil: new Date(now.getTime() + lockMs) } },
      );
    }
  }

  await auditAuthEvent({
    institutionId: user?.institutionId ?? config.DEFAULT_INSTITUTION,
    userId: user?._id,
    role: user?.role,
    action: "login.failure",
    requestId: context.requestId,
  });
}

export async function register(
  input: { fullName: string; employeeId?: string; email: string; password: string },
  userAgent?: string,
  context: AuthContext = {},
): Promise<AuthResponse> {
  const verificationToken = createOpaqueToken();
  const email = input.email.trim().toLowerCase();
  const user = await UserModel.create({
    institutionId: config.DEFAULT_INSTITUTION,
    fullName: input.fullName,
    employeeId: input.employeeId,
    email,
    passwordHash: await bcrypt.hash(input.password, 12),
    role: "requester",
    emailVerificationTokenHash: hashOpaqueToken(verificationToken),
    emailVerificationExpiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS),
  });

  await sendVerificationEmail(user._id.toString(), email, verificationToken);
  await auditAuthEvent({
    institutionId: user.institutionId,
    userId: user._id,
    role: user.role,
    entityType: "User",
    action: "account.registered",
    requestId: context.requestId,
  });
  return createAuthResponse(user, getDeviceInfo(userAgent));
}

export async function login(
  input: AuthIdentity,
  userAgent?: string,
  context: AuthContext = {},
): Promise<AuthResponse> {
  const user = await findUserByIdentity(input.empId, true);
  const passwordMatches = await bcrypt.compare(
    input.password,
    user?.passwordHash ?? (await dummyPasswordHash),
  );
  const now = new Date();
  const locked = Boolean(user?.lockUntil && user.lockUntil > now);
  if (!user || !passwordMatches || !user.isActive || locked) {
    await recordLoginFailure(user, context);
    throw new Unauthorized(genericLoginError);
  }

  await UserModel.updateOne(
    { _id: user._id },
    { $set: { failedLoginAttempts: 0, lockUntil: null } },
  );
  await auditAuthEvent({
    institutionId: user.institutionId,
    userId: user._id,
    role: user.role,
    action: "login.success",
    requestId: context.requestId,
  });
  return createAuthResponse(user, getDeviceInfo(userAgent));
}

export async function refresh(
  token: string,
  userAgent?: string,
  context: AuthContext = {},
): Promise<AuthResponse> {
  const tokenHash = hashOpaqueToken(token);
  const storedToken = await RefreshTokenModel.findOne({ tokenHash }).select("+tokenHash");
  if (!storedToken) throw new Unauthorized("A valid refresh token is required.");

  const user = await UserModel.findById(storedToken.userId).select(
    "institutionId fullName role email departmentId isActive tokensValidAfter",
  );
  if (storedToken.state !== "active") {
    await revokeFamily(storedToken);
    await auditAuthEvent({
      institutionId: storedToken.institutionId,
      userId: storedToken.userId,
      role: user?.role,
      entityType: "RefreshToken",
      entityId: storedToken._id,
      action: "refresh_token.reuse_detected",
      requestId: context.requestId,
    });
    throw new Unauthorized("A valid refresh token is required.");
  }

  const now = new Date();
  if (
    !user ||
    !user.isActive ||
    storedToken.expiresAt <= now ||
    (user.tokensValidAfter && storedToken.createdAt <= user.tokensValidAfter)
  ) {
    await RefreshTokenModel.updateOne(
      { _id: storedToken._id, state: "active" },
      { $set: { state: "revoked", revokedAt: now } },
    );
    throw new Unauthorized("A valid refresh token is required.");
  }

  const replacementToken = createOpaqueToken();
  const replacement = await RefreshTokenModel.create({
    institutionId: storedToken.institutionId,
    userId: storedToken.userId,
    tokenHash: hashOpaqueToken(replacementToken),
    tokenFamilyId: storedToken.tokenFamilyId,
    deviceInfo: getDeviceInfo(userAgent),
    expiresAt: new Date(now.getTime() + durationMilliseconds(config.JWT_REFRESH_TTL)),
  });
  const rotated = await RefreshTokenModel.updateOne(
    { _id: storedToken._id, state: "active", expiresAt: { $gt: now } },
    {
      $set: {
        state: "rotated",
        rotatedAt: now,
        lastUsedAt: now,
        replacedByTokenId: replacement._id,
      },
    },
  );
  if (rotated.modifiedCount !== 1) {
    await RefreshTokenModel.updateOne(
      { _id: replacement._id, state: "active" },
      { $set: { state: "revoked", revokedAt: now } },
    );
    const latestToken = await RefreshTokenModel.findById(storedToken._id);
    if (latestToken && latestToken.state !== "active") {
      await revokeFamily(storedToken);
      await auditAuthEvent({
        institutionId: storedToken.institutionId,
        userId: storedToken.userId,
        role: user.role,
        entityType: "RefreshToken",
        entityId: storedToken._id,
        action: "refresh_token.reuse_detected",
        requestId: context.requestId,
      });
    }
    throw new Unauthorized("A valid refresh token is required.");
  }

  return {
    user: publicProfile(user),
    tokens: {
      accessToken: createAccessToken(user._id.toString(), user.role),
      refreshToken: replacementToken,
      accessTokenExpiresAt: new Date(
        now.getTime() + durationMilliseconds(config.JWT_ACCESS_TTL),
      ).toISOString(),
      refreshTokenExpiresAt: replacement.expiresAt.toISOString(),
      tokenType: "Bearer",
    },
  };
}

async function revokeFamily(token: {
  institutionId: string;
  userId: Types.ObjectId;
  tokenFamilyId: Types.ObjectId;
}): Promise<void> {
  const revokedAt = new Date();
  await RefreshTokenModel.updateMany(
    {
      institutionId: token.institutionId,
      userId: token.userId,
      tokenFamilyId: token.tokenFamilyId,
      state: { $ne: "revoked" },
    },
    { $set: { state: "revoked", revokedAt } },
  );
}

export async function logout(token: string, context: AuthContext = {}): Promise<void> {
  const storedToken = await RefreshTokenModel.findOne({ tokenHash: hashOpaqueToken(token) });
  if (!storedToken) return;
  const now = new Date();
  await RefreshTokenModel.updateOne(
    { _id: storedToken._id, state: { $ne: "revoked" } },
    { $set: { state: "revoked", revokedAt: now } },
  );
  const user = await UserModel.findById(storedToken.userId).select("role");
  await auditAuthEvent({
    institutionId: storedToken.institutionId,
    userId: storedToken.userId,
    role: user?.role,
    entityType: "RefreshToken",
    entityId: storedToken._id,
    action: "logout",
    requestId: context.requestId,
  });
}

export async function logoutAll(userId: string, context: AuthContext = {}): Promise<void> {
  const now = new Date();
  const user = await UserModel.findByIdAndUpdate(
    userId,
    { $set: { tokensValidAfter: now }, $inc: { tokenVersion: 1 } },
    { returnDocument: "after" },
  );
  if (!user) throw new Unauthorized();

  await RefreshTokenModel.updateMany(
    { institutionId: user.institutionId, userId: user._id, state: { $ne: "revoked" } },
    { $set: { state: "revoked", revokedAt: now } },
  );
  await auditAuthEvent({
    institutionId: user.institutionId,
    userId: user._id,
    role: user.role,
    action: "logout_all",
    requestId: context.requestId,
  });
}

export async function forgotPassword(empId: string): Promise<{ message: string }> {
  const user = await findUserByIdentity(empId);
  if (user?.isActive && user.email) {
    const token = createOpaqueToken();
    await UserModel.updateOne(
      { _id: user._id },
      {
        $set: {
          passwordResetTokenHash: hashOpaqueToken(token),
          passwordResetExpiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS),
        },
      },
    );
    await sendPasswordResetEmail(user._id.toString(), user.email, token);
  }
  return { message: recoveryResponseMessage };
}

export async function resetPassword(
  token: string,
  password: string,
  context: AuthContext = {},
): Promise<void> {
  const now = new Date();
  const passwordHash = await bcrypt.hash(password, 12);
  const user = await UserModel.findOneAndUpdate(
    {
      passwordResetTokenHash: hashOpaqueToken(token),
      passwordResetExpiresAt: { $gt: now },
      isActive: true,
    },
    {
      $set: {
        passwordHash,
        tokensValidAfter: now,
        failedLoginAttempts: 0,
        lockUntil: null,
      },
      $inc: { tokenVersion: 1 },
      $unset: { passwordResetTokenHash: 1, passwordResetExpiresAt: 1 },
    },
    { returnDocument: "after" },
  );
  if (!user) throw new Unauthorized("The password reset link is invalid or expired.");

  await RefreshTokenModel.updateMany(
    { institutionId: user.institutionId, userId: user._id, state: { $ne: "revoked" } },
    { $set: { state: "revoked", revokedAt: now } },
  );
  await auditAuthEvent({
    institutionId: user.institutionId,
    userId: user._id,
    role: user.role,
    entityType: "User",
    action: "password.reset",
    requestId: context.requestId,
  });
}

export async function verifyEmail(token: string): Promise<void> {
  const now = new Date();
  const result = await UserModel.updateOne(
    {
      emailVerificationTokenHash: hashOpaqueToken(token),
      emailVerificationExpiresAt: { $gt: now },
      emailVerifiedAt: null,
    },
    {
      $set: { emailVerifiedAt: now },
      $unset: { emailVerificationTokenHash: 1, emailVerificationExpiresAt: 1 },
    },
  );
  if (result.modifiedCount !== 1) {
    throw new Unauthorized("The verification link is invalid or expired.");
  }
}

export async function resendVerification(email: string): Promise<{ message: string }> {
  const user = await findUserByEmail(email);
  if (user?.isActive && user.email && !user.emailVerifiedAt) {
    const token = createOpaqueToken();
    await UserModel.updateOne(
      { _id: user._id },
      {
        $set: {
          emailVerificationTokenHash: hashOpaqueToken(token),
          emailVerificationExpiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS),
        },
      },
    );
    await sendVerificationEmail(user._id.toString(), user.email, token);
  }
  return { message: recoveryResponseMessage };
}

export function getCurrentUser(user: {
  id: string;
  fullName: string;
  role: UserRole;
}): UserPublicProfile {
  return {
    id: user.id,
    fullName: user.fullName,
    role: user.role,
    departmentName: null,
  };
}
