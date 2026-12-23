import { logger } from "../lib/logger.js";
import { autoCloseResolvedTickets } from "../services/ticket-v1.service.js";

export async function runTicketAutoCloseJob(now?: Date) {
  const result = await autoCloseResolvedTickets({ now });
  logger.info({ job: "ticket-auto-close", ...result }, "Ticket auto-close sweep completed");
  return result;
}
