import { getDatabaseConnectionState, isDatabaseReady } from "./database.service.js";

export function getReadiness() {
  const ready = isDatabaseReady();
  return {
    ready,
    database: getDatabaseConnectionState(),
  };
}
