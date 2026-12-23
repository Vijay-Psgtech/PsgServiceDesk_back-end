import mongoose from "mongoose";
import { config } from "../config/api-config.js";
import { logger } from "../lib/logger.js";

let connectionAttempt: Promise<typeof mongoose> | undefined;

mongoose.connection.on("connected", () => {
  logger.info({ database: config.MONGODB_DB }, "MongoDB connected");
});
mongoose.connection.on("disconnected", () => {
  logger.warn("MongoDB disconnected");
});
mongoose.connection.on("error", (error) => {
  logger.error({ err: error }, "MongoDB connection error");
});

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function connectDatabase(): Promise<typeof mongoose> {
  if (mongoose.connection.readyState === 1) return mongoose;
  if (connectionAttempt) return connectionAttempt;

  connectionAttempt = connectWithRetry();
  try {
    return await connectionAttempt;
  } finally {
    connectionAttempt = undefined;
  }
}

async function connectWithRetry(): Promise<typeof mongoose> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= config.DB_CONNECT_MAX_ATTEMPTS; attempt += 1) {
    try {
      await mongoose.connect(config.MONGODB_URI, {
        dbName: config.MONGODB_DB,
        autoIndex: config.NODE_ENV !== "production",
        serverSelectionTimeoutMS: config.DB_SERVER_SELECTION_TIMEOUT_MS,
      });
      return mongoose;
    } catch (error) {
      lastError = error;
      logger.error(
        { err: error, attempt, maxAttempts: config.DB_CONNECT_MAX_ATTEMPTS },
        "MongoDB connection attempt failed",
      );
      if (attempt === config.DB_CONNECT_MAX_ATTEMPTS) break;

      const exponentialDelay = config.DB_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      await delay(Math.min(exponentialDelay, config.DB_RETRY_MAX_DELAY_MS));
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("MongoDB connection failed after all retry attempts.");
}

export function isDatabaseReady(): boolean {
  return mongoose.connection.readyState === 1;
}

export function getDatabaseConnectionState(): "connected" | "disconnected" {
  return isDatabaseReady() ? "connected" : "disconnected";
}

export async function disconnectDatabase(): Promise<void> {
  if (mongoose.connection.readyState === 0) return;
  await mongoose.disconnect();
  logger.info("MongoDB disconnected cleanly");
}
