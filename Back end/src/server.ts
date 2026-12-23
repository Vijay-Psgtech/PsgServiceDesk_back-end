import type { Server } from "node:http";
import { config } from "./config/api-config.js";
import { disconnectDatabase, connectDatabase } from "./services/database.service.js";
import { createApp } from "./app-factory.js";
import { logger } from "./lib/logger.js";
import { startBackgroundJobs, type BackgroundJobs } from "./jobs/index.js";

let shutdownPromise: Promise<void> | undefined;
let backgroundJobs: BackgroundJobs | undefined;

async function shutdown(server: Server, reason: string, exitCode = 0): Promise<void> {
  if (shutdownPromise) return shutdownPromise;

  shutdownPromise = (async () => {
    logger.info({ reason }, "Graceful shutdown started");
    try {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          logger.error(
            { timeoutMs: config.SHUTDOWN_TIMEOUT_MS },
            "Shutdown timed out; closing active HTTP connections",
          );
          server.closeAllConnections();
          resolve();
        }, config.SHUTDOWN_TIMEOUT_MS);
        timeout.unref();

        server.close((error) => {
          clearTimeout(timeout);
          if (error) {
            logger.error({ err: error }, "HTTP server close failed");
            process.exitCode = 1;
          }
          resolve();
        });
      });
    } finally {
      try {
        await backgroundJobs?.stop();
      } catch (error) {
        logger.error({ err: error }, "Background jobs shutdown failed");
        process.exitCode = 1;
      }
      try {
        await disconnectDatabase();
      } catch (error) {
        logger.error({ err: error }, "MongoDB disconnect failed");
        process.exitCode = 1;
      }
      const currentExitCode = typeof process.exitCode === "number" ? process.exitCode : 0;
      process.exitCode = Math.max(currentExitCode, exitCode);
      logger.info({ exitCode: process.exitCode }, "Graceful shutdown complete");
    }
  })();

  return shutdownPromise;
}

function installProcessHandlers(server: Server): void {
  const requestShutdown = (reason: string, exitCode = 0) => {
    void shutdown(server, reason, exitCode).catch((error: unknown) => {
      logger.fatal({ err: error, reason }, "Graceful shutdown failed");
      process.exitCode = 1;
    });
  };

  process.once("SIGTERM", () => requestShutdown("SIGTERM"));
  process.once("SIGINT", () => requestShutdown("SIGINT"));
  process.once("unhandledRejection", (reason: unknown) => {
    logger.fatal({ err: reason }, "Unhandled promise rejection");
    requestShutdown("unhandledRejection", 1);
  });
  process.once("uncaughtException", (error: Error) => {
    logger.fatal({ err: error }, "Uncaught exception");
    requestShutdown("uncaughtException", 1);
  });
}

export async function startServer(): Promise<Server> {
  await connectDatabase();
  if (config.RUN_JOBS_IN_API) backgroundJobs = await startBackgroundJobs();

  const server = createApp().listen(config.PORT, "0.0.0.0");
  await new Promise<void>((resolve, reject) => {
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    server.once("listening", onListening);
    server.once("error", onError);
  });

  installProcessHandlers(server);
  logger.info({ port: config.PORT }, "Service Desk API listening");
  return server;
}

void startServer().catch(async (error: unknown) => {
  logger.fatal({ err: error }, "API startup failed");
  try {
    await backgroundJobs?.stop();
  } catch (stopError) {
    logger.error({ err: stopError }, "Background jobs shutdown failed after startup error");
  }
  try {
    await disconnectDatabase();
  } catch (disconnectError) {
    logger.error({ err: disconnectError }, "MongoDB disconnect failed after startup error");
  }
  process.exitCode = 1;
});
