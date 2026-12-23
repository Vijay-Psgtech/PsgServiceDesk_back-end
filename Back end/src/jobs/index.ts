import mongoose from "mongoose";
import { config } from "../config/api-config.js";
import { logger } from "../lib/logger.js";
import { runSlaSweepJob } from "./sla-sweep.job.js";
import { runTicketAutoCloseJob } from "./ticket-auto-close.job.js";

export interface BackgroundJobs {
  stop: () => Promise<void>;
}

export async function startBackgroundJobs(): Promise<BackgroundJobs> {
  const database = mongoose.connection.db;
  if (!database) throw new Error("Cannot start background jobs before MongoDB is connected.");
  const [{ Agenda, backoffStrategies }, { MongoBackend }] = await Promise.all([
    import("agenda"),
    import("@agendajs/mongo-backend"),
  ]);

  const agenda = new Agenda({
    backend: new MongoBackend({ mongo: database, collection: "agendaJobs" }),
    name: `service-desk-${process.pid}`,
    processEvery: Math.min(config.SLA_SWEEP_INTERVAL_MS, 5000),
    defaultConcurrency: 1,
    maxConcurrency: 1,
    defaultLockLifetime: Math.max(config.SLA_SWEEP_INTERVAL_MS * 3, 60000),
    logging: true,
  });

  agenda.on("error", (error) => logger.error({ err: error }, "Agenda worker error"));
  agenda.on("retry", (job, details) => {
    logger.warn(
      { job: job.attrs.name, attempt: details.attempt, delayMs: details.delay },
      "Background job retry scheduled",
    );
  });
  agenda.on("retry exhausted", (error, job) => {
    logger.error({ err: error, job: job.attrs.name }, "Background job retries exhausted");
  });

  const retryBackoff = backoffStrategies.exponential({
    delay: 1000,
    factor: 2,
    maxDelay: 60000,
    maxRetries: 5,
    jitter: 0.2,
  });
  agenda.define(
    "service-desk.sla-sweep",
    async () => {
      await runSlaSweepJob();
    },
    { concurrency: 1, backoff: retryBackoff },
  );
  agenda.define(
    "service-desk.ticket-auto-close",
    async () => {
      await runTicketAutoCloseJob();
    },
    { concurrency: 1, backoff: retryBackoff },
  );

  await agenda.start();
  await agenda.every(
    config.SLA_SWEEP_INTERVAL_MS,
    "service-desk.sla-sweep",
    undefined,
    { skipImmediate: true },
  );
  await agenda.every(
    config.SLA_SWEEP_INTERVAL_MS,
    "service-desk.ticket-auto-close",
    undefined,
    { skipImmediate: true },
  );
  logger.info(
    { intervalMs: config.SLA_SWEEP_INTERVAL_MS },
    "Background jobs started",
  );

  return {
    async stop() {
      await agenda.drain();
      await agenda.stop(false);
      logger.info("Background jobs stopped");
    },
  };
}
