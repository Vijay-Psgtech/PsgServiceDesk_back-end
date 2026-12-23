import { logger } from "../lib/logger.js";
import { runSlaSweep } from "../services/sla-monitoring.service.js";

export async function runSlaSweepJob(now?: Date) {
  const result = await runSlaSweep({ now });
  logger.info({ job: "sla-sweep", ...result }, "SLA sweep completed");
  return result;
}
