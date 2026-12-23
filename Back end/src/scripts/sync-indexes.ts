import mongoose from "mongoose";
import "../models/index.js";
import { logger } from "../lib/logger.js";
import { connectDatabase, disconnectDatabase } from "../services/database.service.js";

async function syncIndexes(): Promise<void> {
  await connectDatabase();
  try {
    const modelNames = mongoose.modelNames();
    for (const name of modelNames) {
      await mongoose.model(name).createIndexes();
      logger.info({ model: name }, "Model indexes created");
    }
    logger.info({ modelCount: modelNames.length }, "Index creation complete");
  } finally {
    await disconnectDatabase();
  }
}

void syncIndexes().catch((error: unknown) => {
  logger.fatal({ err: error }, "Index creation failed");
  process.exitCode = 1;
});
