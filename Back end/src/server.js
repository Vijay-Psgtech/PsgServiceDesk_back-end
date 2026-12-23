const env = require("./config/env");
const app = require("./app");
const { connectDb, closeDb, withInstitution } = require("./db");
const { processLeaveSchedules } = require("./services/leave.service");
const { processResolutionSla } = require("./services/ticket.service");
const { stopExpiredWorkSessions } = require("./controllers/work-session.controller");
const { dispatchQueuedPushes } = require("./services/notification.service");
const { attachRealtime, broadcastInvalidation } = require("./services/realtime.service");
const { runWithJobLease } = require("./services/job-lock.service");

async function start() {
  await connectDb();
  const processInstitutionLeaveSchedules = async () => {
    for (const institution of env.institutions) {
      await withInstitution(institution.id, async () => {
        await runWithJobLease("legacy.leave-schedules", async () => {
          await processLeaveSchedules();
          await dispatchQueuedPushes();
          broadcastInvalidation(institution.id);
        });
      });
    }
  };
  const processInstitutionResolutionSla = async () => {
    for (const institution of env.institutions) {
      await withInstitution(institution.id, async () => {
        await runWithJobLease("legacy.resolution-sla", async () => {
          const result = await processResolutionSla();
          if (result.breached > 0 || result.atRisk > 0) {
            broadcastInvalidation(institution.id);
            await dispatchQueuedPushes();
          }
        });
      });
    }
  };
  const processInstitutionWorkSessions = async () => {
    for (const institution of env.institutions) {
      await withInstitution(institution.id, async () => {
        await runWithJobLease("legacy.work-session-auto-stop", async () => {
          const result = await stopExpiredWorkSessions();
          if (result.modifiedCount > 0) broadcastInvalidation(institution.id);
        });
      });
    }
  };
  await processInstitutionLeaveSchedules();
  await processInstitutionResolutionSla();
  await processInstitutionWorkSessions();
  const server = app.listen(env.PORT, "0.0.0.0", () => {
    console.log(`Service Desk API running on http://0.0.0.0:${env.PORT}`);
  });
  const realtime = attachRealtime(server);
  let leaveSchedule;
  const scheduleLeaveRun = (delay) => {
    leaveSchedule = setTimeout(async () => {
      try {
        await processInstitutionLeaveSchedules();
        scheduleNextLeaveRun();
      } catch (error) {
        console.error("Could not process resolver leave schedules:", error);
        scheduleLeaveRun(60_000);
      }
    }, delay);
  };
  const scheduleNextLeaveRun = () => scheduleLeaveRun(60_000);
  scheduleNextLeaveRun();

  let resolutionSlaSchedule;
  const scheduleResolutionSlaRun = (delay = env.TICKET_SLA_CHECK_INTERVAL_MS) => {
    resolutionSlaSchedule = setTimeout(async () => {
      try {
        await processInstitutionResolutionSla();
        scheduleResolutionSlaRun();
      } catch (error) {
        console.error("Could not process ticket resolution deadlines:", error);
        scheduleResolutionSlaRun(env.TICKET_SLA_CHECK_INTERVAL_MS);
      }
    }, delay);
  };
  scheduleResolutionSlaRun();

  let workSessionSchedule;
  const scheduleWorkSessionRun = (delay = 60_000) => {
    workSessionSchedule = setTimeout(async () => {
      try {
        await processInstitutionWorkSessions();
        scheduleWorkSessionRun();
      } catch (error) {
        console.error("Could not auto-stop expired work sessions:", error);
        scheduleWorkSessionRun(60_000);
      }
    }, delay);
  };
  scheduleWorkSessionRun();

  const shutdown = () => {
    clearTimeout(leaveSchedule);
    clearTimeout(resolutionSlaSchedule);
    clearTimeout(workSessionSchedule);
    realtime.close();
    server.close(() => {
      void closeDb().then(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start().catch((error) => {
  console.error("Could not start the Service Desk API:", error);
  process.exit(1);
});
