const bcrypt = require("bcryptjs");
const { z } = require("zod");
const ticketService = require("../services/ticket.service");
const leaveService = require("../services/leave.service");
const {
  connectDb,
  getDb,
  nextId,
  closeDb,
  withInstitution,
  listInstitutions,
} = require("./index");

const initialAdminSchema = z.object({
  empId: z
    .string()
    .trim()
    .min(3)
    .max(32)
    .regex(/^[A-Za-z0-9._-]+$/),
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  password: z.string().min(12).max(128),
});

const initialAdminEnvKeys = {
  empId: "INITIAL_ADMIN_EMP_ID",
  name: "INITIAL_ADMIN_NAME",
  email: "INITIAL_ADMIN_EMAIL",
  password: "INITIAL_ADMIN_PASSWORD",
};

function readInitialAdminConfig(env = process.env) {
  const missing = Object.values(initialAdminEnvKeys).filter(
    (key) => typeof env[key] !== "string" || env[key].trim() === "",
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing required initial administrator settings: ${missing.join(", ")}. ` +
        "Set them in Back end/api/.env before running pnpm seed.",
    );
  }

  const result = initialAdminSchema.safeParse({
    empId: env[initialAdminEnvKeys.empId],
    name: env[initialAdminEnvKeys.name],
    email: env[initialAdminEnvKeys.email],
    password: env[initialAdminEnvKeys.password],
  });
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid initial administrator settings: ${details}`);
  }
  return result.data;
}

function readDemoUsersConfig(env = process.env) {
  const enabled = env.DEMO_USERS_ENABLED;
  if (enabled === undefined || enabled === "false") return null;
  if (enabled !== "true") {
    throw new Error('DEMO_USERS_ENABLED must be either "true" or "false".');
  }
  if ((env.NODE_ENV || "development") !== "development") {
    throw new Error("Demo users can only be seeded when NODE_ENV=development.");
  }

  const result = z.string().min(12).max(128).safeParse(env.DEMO_USERS_PASSWORD);
  if (!result.success) {
    throw new Error("DEMO_USERS_PASSWORD must be between 12 and 128 characters.");
  }
  return { password: result.data };
}

function assertInitialAdminRole(existingUser, institutionId) {
  if (existingUser && existingUser.role !== "admin") {
    throw new Error(
      `The configured initial administrator ID already belongs to a non-admin account in institution "${institutionId}". ` +
        "Seed will not promote an existing account or change its password. Use a new administrator ID.",
    );
  }
}

function assertDemoUserRole(existingUser, demoUser, institutionId) {
  if (existingUser && existingUser.role !== demoUser.role) {
    throw new Error(
      `Demo account "${demoUser.empId}" in institution "${institutionId}" already has role "${existingUser.role}". ` +
        "Seed will not change existing accounts.",
    );
  }
}

const departments = [
  "IT Services",
  "Electrical",
  "Civil & Maintenance",
  "Housekeeping",
  "Hostel Office",
  "Transport",
  "Library",
  "Laboratory Support",
];

const categories = {
  "IT & Network": [
    ["Wi-Fi / network issue", "IT Services"],
    ["Computer or printer repair", "IT Services"],
    ["Software installation", "IT Services"],
  ],
  Electrical: [
    ["Light or fan repair", "Electrical"],
    ["Power outage", "Electrical"],
    ["AC service", "Electrical"],
  ],
  "Civil & Furniture": [
    ["Furniture repair", "Civil & Maintenance"],
    ["Plumbing", "Civil & Maintenance"],
    ["Door / window repair", "Civil & Maintenance"],
  ],
  Cleaning: [
    ["Classroom cleaning", "Housekeeping"],
    ["Washroom cleaning", "Housekeeping"],
  ],
  Hostel: [
    ["Room maintenance", "Hostel Office"],
    ["Mess complaint", "Hostel Office"],
  ],
  Transport: [["Bus route issue", "Transport"]],
};

const demoAccounts = [
  {
    empId: "DEMO-ADMIN",
    empIdNormalized: "demo-admin",
    name: "Demo Administrator",
    email: "demo.admin@example.test",
    role: "admin",
    departmentId: null,
  },
  {
    empId: "DEMO-AGENT",
    empIdNormalized: "demo-agent",
    name: "Demo Agent",
    email: "demo.agent@example.test",
    role: "agent",
    departmentId: null,
  },
  {
    empId: "DEMO-REQUESTER",
    empIdNormalized: "demo-requester",
    name: "Demo Requester",
    email: "demo.requester@example.test",
    role: "user",
    departmentId: null,
  },
];

async function seedDemoUsers(
  db,
  demoUsers,
  departmentIds,
  institutionId,
  nextUserId = () => nextId("users"),
) {
  const users = db.collection("users");
  const institutionDemoAccounts = demoAccounts.map((demoUser) => ({
    ...demoUser,
    departmentId:
      demoUser.role === "agent" ? departmentIds.get("IT Services") : null,
  }));
  for (const demoUser of institutionDemoAccounts) {
    const existingDemoUser = await users.findOne({
      empIdNormalized: demoUser.empIdNormalized,
    });
    assertDemoUserRole(existingDemoUser, demoUser, institutionId);
    if (!existingDemoUser) {
      await users.insertOne({
        _id: await nextUserId(),
        ...demoUser,
        passwordHash: await bcrypt.hash(demoUsers.password, 12),
      });
    } else if (
      !existingDemoUser.passwordHash ||
      !(await bcrypt.compare(demoUsers.password, existingDemoUser.passwordHash))
    ) {
      await users.updateOne(
        { _id: existingDemoUser._id },
        { $set: { passwordHash: await bcrypt.hash(demoUsers.password, 12) } },
      );
    }
  }
}

async function seedDemoTickets(db, institutionId) {
  const requester = await db.collection("users").findOne({ empIdNormalized: "demo-requester" });
  const administrator = await db.collection("users").findOne({ empIdNormalized: "demo-admin" });
  if (!requester || !administrator) throw new Error("Demo accounts must exist before demo tickets are seeded.");

  const examples = [
    { serviceName: "Computer or printer repair", asset: "Library printer", description: "[DEMO] Library printer shows a paper jam after the tray was cleared.", priority: "medium", status: "open" },
    { serviceName: "Wi-Fi / network issue", asset: "Classroom Wi-Fi", description: "[DEMO] Wi-Fi access point in room A-204 disconnects during classes.", priority: "high", status: "in_progress" },
    { serviceName: "Software installation", asset: "Lab workstation", description: "[DEMO] Install the approved statistics package on a lab workstation.", priority: "low", status: "waiting" },
  ];

  for (const example of examples) {
    const existing = await db.collection("tickets").findOne({
      createdById: requester._id,
      description: example.description,
    });
    if (existing) continue;
    const service = await db.collection("services").findOne({ name: example.serviceName });
    if (!service) throw new Error(`Demo service not found: ${example.serviceName}`);
    const ticketId = await ticketService.create(
      requester,
      {
        categoryId: service.categoryId,
        serviceId: service._id,
        departmentId: service.departmentId,
        asset: example.asset,
        description: example.description,
        priority: example.priority,
      },
      [],
      institutionId,
    );
    if (example.status !== "open") {
      await ticketService.updateStatus(administrator, ticketId, "in_progress");
      if (example.status === "waiting") {
        await ticketService.updateStatus(administrator, ticketId, "waiting", "requester");
      }
    }
  }
}

async function seedDemoModuleData(db, institutionId) {
  const requester = await db.collection("users").findOne({ empIdNormalized: "demo-requester" });
  const agent = await db.collection("users").findOne({ empIdNormalized: "demo-agent" });
  const administrator = await db.collection("users").findOne({ empIdNormalized: "demo-admin" });
  const sampleTicket = await db.collection("tickets").findOne({
    createdById: requester._id,
    description: "[DEMO] Library printer shows a paper jam after the tray was cleared.",
  });
  if (!sampleTicket) throw new Error("Demo sample tickets must exist before module data is seeded.");

  const sampleComment = "[DEMO] The support team has acknowledged this request and is tracking the next step.";
  if (!(await db.collection("comments").findOne({ ticketId: sampleTicket._id, body: sampleComment }))) {
    await ticketService.addComment(agent, sampleTicket._id, sampleComment);
  }

  const linkNote = "[DEMO] Facilities inspection requested for the sample ticket.";
  if (!(await db.collection("ticketLinks").findOne({ sourceTicketId: sampleTicket._id, note: linkNote }))) {
    const category = await db.collection("categories").findOne({ name: "Electrical" });
    const service = category
      ? await db.collection("services").findOne({ categoryId: category._id, name: "Light or fan repair" })
      : null;
    if (!category || !service) throw new Error("Demo linked-ticket catalog entries are missing.");
    await ticketService.createLinkedTicket(administrator, sampleTicket._id, {
      categoryId: category._id,
      serviceId: service._id,
      departmentId: service.departmentId,
      asset: "Library printer power outlet",
      description: "[DEMO] Facilities should inspect the outlet used by the library printer.",
      priority: "medium",
      note: linkNote,
    });
  }

  const leaveKey = "demo-pending-agent-leave";
  if (!(await db.collection("leaves").findOne({ demoDataKey: leaveKey }))) {
    const startDate = new Date();
    startDate.setUTCDate(startDate.getUTCDate() + 7);
    const endDate = new Date(startDate);
    endDate.setUTCDate(endDate.getUTCDate() + 1);
    const leave = await leaveService.createLeave(agent, {
      startDate: startDate.toISOString().slice(0, 10),
      endDate: endDate.toISOString().slice(0, 10),
    });
    await db.collection("leaves").updateOne(
      { _id: leave.id },
      { $set: { demoDataKey: leaveKey } },
    );
  }

  const resetKey = "demo-password-reset-request";
  if (!(await db.collection("passwordResetRequests").findOne({ demoDataKey: resetKey }))) {
    await db.collection("passwordResetRequests").insertOne({
      _id: await nextId("passwordResetRequests"),
      empIdNormalized: "demo-requester",
      status: "pending",
      createdAt: new Date(),
      demoDataKey: resetKey,
    });
  }

  const sessionKey = "demo-completed-work-session";
  if (!(await db.collection("workSessions").findOne({ demoDataKey: sessionKey }))) {
    const stoppedAt = new Date(Date.now() - 10 * 60_000);
    const startedAt = new Date(stoppedAt.getTime() - 35 * 60_000);
    const sessionId = await nextId("workSessions");
    await db.collection("workSessions").insertOne({
      _id: sessionId,
      userId: agent._id,
      ticketId: sampleTicket._id,
      ticketCode: sampleTicket.code,
      startedAt,
      stoppedAt,
      status: "completed",
      reviewStatus: "pending",
      demoDataKey: sessionKey,
    });
    await db.collection("auditLogs").insertOne({
      _id: await nextId("auditLogs"),
      actorUserId: agent._id,
      actorName: agent.name,
      action: "work_session.stopped",
      entityType: "work_session",
      entityId: sessionId,
      details: { ticketId: sampleTicket._id, ticketCode: sampleTicket.code, demo: true },
      createdAt: stoppedAt,
    });
  }
}

async function seed() {
  const admin = readInitialAdminConfig();
  const demoUsers = readDemoUsersConfig();

  if (
    demoUsers &&
    demoAccounts.some(
      ({ empIdNormalized }) => empIdNormalized === admin.empId.toLowerCase(),
    )
  ) {
    throw new Error(
      "INITIAL_ADMIN_EMP_ID must not match a reserved demo account ID.",
    );
  }

  await connectDb();
  const empIdNormalized = admin.empId.toLowerCase();

  for (const institution of listInstitutions()) {
    await withInstitution(institution.id, async () => {
      const db = getDb();
      const departmentIds = new Map();

      for (const name of departments) {  
        let department = await db.collection("departments").findOne({ name });
        if (!department) {
          department = { _id: await nextId("departments"), name };
          await db.collection("departments").insertOne(department);
        }
        departmentIds.set(name, department._id);
      }
 
      for (const [categoryName, services] of Object.entries(categories)) {
        let category = await db
          .collection("categories")       
          .findOne({ name: categoryName });
        if (!category) {
          category = { _id: await nextId("categories"), name: categoryName };
          await db.collection("categories").insertOne(category);
        }

        for (const [serviceName, departmentName] of services) {
          const departmentId = departmentIds.get(departmentName);
          const existing = await db.collection("services").findOne({
            name: serviceName,
            categoryId: category._id,
          });
          if (!existing) {
            await db.collection("services").insertOne({
              _id: await nextId("services"),
              name: serviceName,
              categoryId: category._id,
              departmentId,
            });
          }
        }
      }

      const priorities = db.collection("ticketOptions");
      if (!(await priorities.findOne({ _id: "priorities" }))) {
        await priorities.insertOne({ _id: "priorities", values: ["low", "medium", "high", "critical"] });
      }

      const existingAdmin = await db.collection("users").findOne({
        empIdNormalized,
      });
      assertInitialAdminRole(existingAdmin, institution.id);
      if (!existingAdmin) {
        await db.collection("users").insertOne({
          _id: await nextId("users"),
          empId: admin.empId,
          empIdNormalized,
          name: admin.name,
          email: admin.email,
          passwordHash: await bcrypt.hash(admin.password, 12),
          role: "admin",
          departmentId: null,
        });
      }

      if (demoUsers) {
        await seedDemoUsers(
          db,
          demoUsers,
          departmentIds,
          institution.id,
          () => nextId("users"),
        );
        await seedDemoTickets(db, institution.id);
        await seedDemoModuleData(db, institution.id);
      }
    });
  }
}

if (require.main === module) {
  seed()
    .then(async () => {
      console.log("MongoDB seed complete.");
      console.log(
        "Initial administrator created in each institution if the employee ID was not already present.",
      );
      if (readDemoUsersConfig()) {
        console.log(
          "Opt-in development demo accounts created in each institution if their employee IDs were not already present.",
        );
      }
    })
    .catch((error) => {
      console.error("MongoDB seed failed:", error);
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}

module.exports = {
  seed,
  readInitialAdminConfig,
  readDemoUsersConfig,
  assertInitialAdminRole,
  assertDemoUserRole,
  seedDemoUsers,
  seedDemoTickets,
  seedDemoModuleData,
};
