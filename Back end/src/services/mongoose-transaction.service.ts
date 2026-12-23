import mongoose, { type ClientSession } from "mongoose";
import { logger } from "../lib/logger.js";

let transactionFallbackLogged = false;

function isStandaloneTransactionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return (
    code === 20 &&
    /transaction numbers are only allowed on a replica set member or mongos/i.test(error.message)
  );
}

export async function withMongooseTransaction<T>(
  operation: (session?: ClientSession) => Promise<T>,
): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let result!: T;
    try {
      await session.withTransaction(async () => {
        result = await operation(session);
      });
      return result;
    } catch (error) {
      if (!isStandaloneTransactionError(error)) throw error;
      if (!transactionFallbackLogged) {
        logger.warn(
          "MongoDB transactions are unavailable; executing domain writes without transaction atomicity",
        );
        transactionFallbackLogged = true;
      }
      return operation();
    }
  } finally {
    await session.endSession();
  }
}
