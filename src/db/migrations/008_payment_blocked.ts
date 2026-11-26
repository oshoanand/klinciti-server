import { Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS payout_blocked BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS payout_block_reason TEXT,
      ADD COLUMN IF NOT EXISTS payout_scheduled_for TIMESTAMPTZ;
  `.execute(db);

  // Partial index so the 15-minute payout scheduler scans only eligible due payouts
  await sql`
    CREATE INDEX IF NOT EXISTS idx_payments_due_payouts
      ON payments (payout_scheduled_for)
      WHERE status = 'PAID'
        AND payout_status = 'SCHEDULED'
        AND payout_blocked = FALSE;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS idx_payments_due_payouts;
  `.execute(db);

  await sql`
    ALTER TABLE payments
      DROP COLUMN IF EXISTS payout_scheduled_for,
      DROP COLUMN IF EXISTS payout_block_reason,
      DROP COLUMN IF EXISTS payout_blocked;
  `.execute(db);
}
