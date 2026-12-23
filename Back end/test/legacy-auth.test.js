const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const test = require("node:test");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");

const env = require("../src/config/env");
const dbModule = require("../src/db");

function matches(document, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = document[key];
    if (expected && typeof expected === "object" && "$gt" in expected) return actual > expected.$gt;
    return actual === expected;
  });
}

class Collection {
  constructor(documents = []) { this.documents = documents; }
  async findOne(filter) { return this.documents.find((document) => matches(document, filter)) ?? null; }
  async updateOne(filter, update) {
    const document = this.documents.find((item) => matches(item, filter));
    if (!document) return { matchedCount: 0 };
    Object.assign(document, update.$set ?? {});
    for (const [key, value] of Object.entries(update.$inc ?? {})) document[key] = (document[key] ?? 0) + value;
    for (const key of Object.keys(update.$unset ?? {})) delete document[key];
    return { matchedCount: 1 };
  }
  async insertOne(document) { this.documents.push(document); }
}

test("browser login uses an HttpOnly cookie and cookie auth hydrates the session", async () => {
  const passwordHash = await bcrypt.hash("valid-password-123", 4);
  const user = { _id: 3, empId: "E003", empIdNormalized: "e003", name: "Example User", role: "user", passwordHash };
  const collections = { users: new Collection([user]), departments: new Collection() };
  dbModule.getDb = () => ({ collection: (name) => collections[name] ?? (collections[name] = new Collection()) });
  const controller = require("../src/controllers/auth.controller");
  let cookie;
  let body;
  await controller.login(
    { body: { empId: "E003", password: "valid-password-123" }, headers: { origin: "http://localhost:8081" }, institution: { id: "default" } },
    { cookie: (_name, value, options) => { cookie = { value, options }; }, json: (value) => { body = value; } },
  );
  assert.ok(cookie.value);
  assert.equal(cookie.options.httpOnly, true);
  assert.equal(body.token, undefined);

  const { authenticate } = require("../src/middleware/auth");
  const req = { headers: { cookie: `sd_session=${cookie.value}` }, institution: { id: "default" } };
  let authError;
  await authenticate(req, {}, (error) => { authError = error; });
  assert.equal(authError, undefined);
  assert.equal(req.user._id, user._id);
});

test("active password recovery sends a hashed, expiring one-time token and consumes it", async () => {
  const user = { _id: 9, empIdNormalized: "e009", email: "person@example.test", passwordHash: "old" };
  const users = new Collection([user]);
  const resetRequests = new Collection();
  dbModule.getDb = () => ({ collection: (name) => name === "users" ? users : resetRequests });
  dbModule.nextId = async () => 100;
  const originalSmtp = env.SMTP_URL;
  const originalPublicUrl = env.AUTH_PUBLIC_URL;
  const originalCreateTransport = nodemailer.createTransport;
  const originalConsoleError = console.error;
  let sentMail;
  let mailError;
  env.SMTP_URL = "smtp://unit.test";
  env.AUTH_PUBLIC_URL = "https://desk.example.test";
  nodemailer.createTransport = () => ({ sendMail: async (message) => { sentMail = message; } });
  console.error = (...args) => { mailError = args; };
  try {
    delete require.cache[require.resolve("../src/controllers/auth.controller")];
    const controller = require("../src/controllers/auth.controller");
    let response;
    await controller.requestPasswordReset({ body: { empId: "E009" } }, {
      status: () => ({ json: (value) => { response = value; } }),
    });
    assert.match(response.message, /If the account exists/);
    assert.ok(sentMail?.text, `password reset email should be sent when SMTP is configured (${mailError?.join(" ") ?? "no mail error"})`);
    const resetUrl = new URL(sentMail.text.match(/https:\/\/[^\s]+/)[0]);
    const token = resetUrl.searchParams.get("token");
    assert.ok(token);
    assert.equal(user.passwordResetTokenHash, createHash("sha256").update(token).digest("hex"));
    assert.ok(user.passwordResetExpiresAt > new Date());

    let resetResponse;
    const resetReq = { body: { token, password: "new-secure-password-123" } };
    const resetRes = { json: (value) => { resetResponse = value; } };
    await controller.resetPassword(resetReq, resetRes);
    assert.match(resetResponse.message, /Password updated/);
    assert.equal(user.passwordResetTokenHash, undefined);
    assert.equal(user.tokenVersion, 1);
    assert.equal(await bcrypt.compare(resetReq.body.password, user.passwordHash), true);
    await assert.rejects(controller.resetPassword(resetReq, resetRes), (error) => error.status === 401);
  } finally {
    env.SMTP_URL = originalSmtp;
    env.AUTH_PUBLIC_URL = originalPublicUrl;
    nodemailer.createTransport = originalCreateTransport;
    console.error = originalConsoleError;
  }
});
