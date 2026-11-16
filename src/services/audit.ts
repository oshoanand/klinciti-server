import { db } from "../db/index.js";

export async function logAuditEvent(
  eventType: string,
  payload: Record<string, any>,
): Promise<void> {
  try {
    await db
      .insertInto("audit_logs")
      .values({
        event_type: eventType,
        payload: JSON.stringify(payload), // Ensure object is stringified for JSON/JSONB column
      })
      .execute();
  } catch (error) {
    // We log the error but DO NOT throw it.
    // Audit logging failure should not crash the main user transaction.
    console.error(`[Audit Log Error] Failed to log ${eventType}:`, error);
  }
}
