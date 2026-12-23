const jwt = require("jsonwebtoken");
const env = require("../config/env");
const { getDb } = require("../db");
const { unauthorized, forbidden } = require("../utils/errors");

function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: env.NODE_ENV === "production" ? "none" : "lax",
    path: "/",
  };
}

function readSessionCookie(req) {
  const part = (req.headers.cookie ?? "")
    .split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith("sd_session="));
  if (!part) return null;
  try {
    return decodeURIComponent(part.slice("sd_session=".length));
  } catch {
    return null;
  }
}

function browserSessionCsrfGuard(req, _res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (req.headers.authorization?.startsWith("Bearer ") || !readSessionCookie(req)) return next();
  const origin = req.headers.origin;
  if (!origin) return next(forbidden("Browser session requests require an Origin header."));
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return next(forbidden("Browser session origin is invalid."));
  }
  const allowed = env.NODE_ENV === "production"
    ? env.corsOrigins.includes(parsedOrigin.origin)
    : parsedOrigin.hostname === req.hostname;
  return allowed ? next() : next(forbidden("Browser session origin is not allowed."));
}

async function authenticate(req, _res, next) {
  const header = req.headers.authorization || "";
  const cookieToken = readSessionCookie(req);
  const token = header.startsWith("Bearer ") ? header.slice(7) : cookieToken;
  if (!token) return next(unauthorized());

  let payload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET);
  } catch {
    return next(unauthorized("Your session has expired. Sign in again."));
  }

  const requestInstitutionId =
    req.institution?.id ??
    (env.institutions.length === 1 ? env.DEFAULT_INSTITUTION : null);
  const tokenInstitutionId =
    payload.institutionId ??
    (env.institutions.length === 1 ? requestInstitutionId : null);
  if (
    !requestInstitutionId ||
    tokenInstitutionId !== requestInstitutionId
  ) {
    return next(unauthorized("Your session belongs to a different institution. Sign in again."));
  }

  const userId = Number(payload.sub);
  if (!Number.isSafeInteger(userId) || userId < 1) {
    return next(unauthorized("Your session is invalid. Sign in again."));
  }
  const user = await getDb()
    .collection("users")
    .findOne({ _id: userId }, { projection: { passwordHash: 0 } });
  if (!user) return next(unauthorized("Account no longer exists"));
  if ((payload.tokenVersion ?? 0) !== (user.tokenVersion ?? 0)) {
    return next(unauthorized("Your session has expired. Sign in again."));
  }
  req.user = user;
  return next();
}

const requireRole =
  (...roles) =>
  (req, _res, next) =>
    roles.includes(req.user.role) ? next() : next(forbidden());

module.exports = { authenticate, requireRole, sessionCookieOptions, browserSessionCsrfGuard };
 
