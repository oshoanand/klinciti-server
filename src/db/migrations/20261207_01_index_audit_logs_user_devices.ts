import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // Fast lookup of auth / role / security events for a specific user
  await sql`
    CREATE INDEX IF NOT EXISTS idx_audit_logs_payload_user_id_created
    ON audit_logs ((payload->>'userId'), created_at DESC)
    WHERE payload->>'userId' IS NOT NULL
  `.execute(db);

  // Fast lookup of customer job creation / payment events
  await sql`
    CREATE INDEX IF NOT EXISTS idx_audit_logs_payload_customer_id_created
    ON audit_logs ((payload->>'customerId'), created_at DESC)
    WHERE payload->>'customerId' IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_audit_logs_payload_user_id_created`.execute(
    db,
  );
  await sql`DROP INDEX IF EXISTS idx_audit_logs_payload_customer_id_created`.execute(
    db,
  );
}
