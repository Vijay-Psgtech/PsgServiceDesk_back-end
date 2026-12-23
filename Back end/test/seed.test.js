const assert = require("node:assert/strict");
const test = require("node:test");
const bcrypt = require("bcryptjs");
const {
  assertInitialAdminRole,
  assertDemoUserRole,
  readDemoUsersConfig,
  readInitialAdminConfig,
  seedDemoUsers,
} = require("../src/db/seed");

test("seed reports missing administrator settings before database startup", () => {
  assert.throws(
    () => readInitialAdminConfig({}),
    (error) =>
      error.message.includes("INITIAL_ADMIN_EMP_ID") &&
      error.message.includes("INITIAL_ADMIN_NAME") &&
      error.message.includes("INITIAL_ADMIN_EMAIL") &&
      error.message.includes("INITIAL_ADMIN_PASSWORD"),
  );
});

test("seed validates administrator values without exposing the password", () => {
  const password = "short-pass";
  assert.throws(
    () =>
      readInitialAdminConfig({
        INITIAL_ADMIN_EMP_ID: "ADMIN",
        INITIAL_ADMIN_NAME: "Initial Admin",
        INITIAL_ADMIN_EMAIL: "admin@example.test",
        INITIAL_ADMIN_PASSWORD: password,
      }),
    (error) =>
      error.message.includes("password") &&
      error.message.includes("12") &&
      !error.message.includes(password),
  );
});

test("seed accepts valid administrator settings", () => {
  assert.deepEqual(
    readInitialAdminConfig({
      INITIAL_ADMIN_EMP_ID: " ADMIN-1 ",
      INITIAL_ADMIN_NAME: " Initial Admin ",
      INITIAL_ADMIN_EMAIL: "admin@example.test",
      INITIAL_ADMIN_PASSWORD: "a-unique-password-123",
    }),
    {
      empId: "ADMIN-1",
      name: "Initial Admin",
      email: "admin@example.test",
      password: "a-unique-password-123",
    },
  );
});

test("seed rejects an initial admin ID already assigned to a non-admin", () => {
  assert.throws(
    () => assertInitialAdminRole({ role: "user" }, "institution-1"),
    /non-admin account.*Seed will not promote an existing account/,
  );
  assert.doesNotThrow(() =>
    assertInitialAdminRole({ role: "admin" }, "institution-2"),
  );
  assert.doesNotThrow(() => assertInitialAdminRole(null, "institution-1"));
});

test("demo accounts are disabled unless explicitly enabled", () => {
  assert.equal(readDemoUsersConfig({}), null);
  assert.equal(
    readDemoUsersConfig({
      DEMO_USERS_ENABLED: "false",
      DEMO_USERS_PASSWORD: "test-only-demo-password",
    }),
    null,
  );
});

test("demo accounts require development mode and a valid password", () => {
  const password = "test-only-demo-password";
  assert.deepEqual(
    readDemoUsersConfig({
      NODE_ENV: "development",
      DEMO_USERS_ENABLED: "true",
      DEMO_USERS_PASSWORD: password,
    }),
    { password },
  );
  assert.throws(
    () =>
      readDemoUsersConfig({
        NODE_ENV: "production",
        DEMO_USERS_ENABLED: "true",
        DEMO_USERS_PASSWORD: password,
      }),
    /only be seeded when NODE_ENV=development/,
  );
  assert.throws(
    () =>
      readDemoUsersConfig({
        NODE_ENV: "development",
        DEMO_USERS_ENABLED: "true",
        DEMO_USERS_PASSWORD: "short",
      }),
    (error) =>
      error.message.includes("12 and 128") &&
      !error.message.includes("short"),
  );
});

test("demo seeding does not promote existing accounts", () => {
  assert.throws(
    () =>
      assertDemoUserRole(
        { role: "user" },
        { empId: "DEMO-AGENT", role: "agent" },
        "institution-1",
      ),
    /already has role "user".*will not change existing accounts/,
  );
  assert.doesNotThrow(() =>
    assertDemoUserRole(
      { role: "agent" },
      { empId: "DEMO-AGENT", role: "agent" },
      "institution-1",
    ),
  );
  assert.doesNotThrow(() =>
    assertDemoUserRole(
      null,
      { empId: "DEMO-AGENT", role: "agent" },
      "institution-1",
    ),
  );
});

test("demo seeding creates all roles and syncs the configured demo password", async () => {
  const users = [];
  const collection = {
    findOne: async ({ empIdNormalized }) =>
      users.find((user) => user.empIdNormalized === empIdNormalized) ?? null,
    insertOne: async (user) => users.push(user),
    updateOne: async ({ _id }, update) => {
      const user = users.find((item) => item._id === _id);
      if (user) Object.assign(user, update.$set);
    },
  };
  const db = { collection: () => collection };
  let nextId = 0;
  const password = "test-only-demo-password";

  await seedDemoUsers(
    db,
    { password },
    new Map([["IT Services", 42]]),
    "institution-1",
    async () => ++nextId,
  );

  assert.deepEqual(
    users.map(({ empId, role }) => [empId, role]),
    [
      ["DEMO-ADMIN", "admin"],
      ["DEMO-AGENT", "agent"],
      ["DEMO-REQUESTER", "user"],
    ],
  );
  assert.equal(users[1].departmentId, 42);
  assert.equal(users[2].departmentId, null);
  assert.equal(await bcrypt.compare(password, users[0].passwordHash), true);

  const existingHash = users[0].passwordHash;
  const updatedPassword = "a-different-demo-password";
  await seedDemoUsers(
    db,
    { password: updatedPassword },
    new Map([["IT Services", 43]]),
    "institution-1",
    async () => ++nextId,
  );

  assert.equal(users.length, 3);
  assert.notEqual(users[0].passwordHash, existingHash);
  assert.equal(await bcrypt.compare(updatedPassword, users[0].passwordHash), true);
  assert.equal(users[1].departmentId, 42);
});
