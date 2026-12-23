import type { BackgroundJobs } from "./jobs/index.js";
import { startBackgroundJobs } from "./jobs/index.js";
import { logger } from "./lib/logger.js";
import { connectDatabase, disconnectDatabase } from "./services/database.service.js";

let jobs: BackgroundJobs | undefined;
let shutdownPromise: Promise<void> | undefined;

async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    logger.info({ reason }, "Worker shutdown started");
    try {
      await jobs?.stop();
    } catch (error) {
      logger.error({ err: error }, "Background jobs did not stop cleanly");
      process.exitCode = 1;
    }
    try {
      await disconnectDatabase();
    } catch (error) {
      logger.error({ err: error }, "Worker MongoDB disconnect failed");
      process.exitCode = 1;
    }
    const currentExitCode = typeof process.exitCode === "number" ? process.exitCode : 0;
    process.exitCode = Math.max(currentExitCode, exitCode);
    logger.info({ exitCode: process.exitCode }, "Worker shutdown complete");
  })();
  return shutdownPromise;
}

async function startWorker(): Promise<void> {
  await connectDatabase();
  jobs = await startBackgroundJobs();
  logger.info("Background worker is ready");

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("unhandledRejection", (reason: unknown) => {
    logger.fatal({ err: reason }, "Worker unhandled promise rejection");
    void shutdown("unhandledRejection", 1);
  });
  process.once("uncaughtException", (error: Error) => {
    logger.fatal({ err: error }, "Worker uncaught exception");
    void shutdown("uncaughtException", 1);
  });
}

void startWorker().catch(async (error: unknown) => {
  logger.fatal({ err: error }, "Worker startup failed");
  try {
    await disconnectDatabase();
  } catch (disconnectError) {
    logger.error({ err: disconnectError }, "Worker disconnect failed after startup error");
  }
  process.exitCode = 1;
});
