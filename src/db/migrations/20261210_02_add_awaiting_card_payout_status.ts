import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // Support either PostgreSQL ENUM or VARCHAR CHECK constraint on payments.payout_status
  await sql`
    DO $$
    DECLARE
      col_udt TEXT;
      chk_name TEXT;
    BEGIN
      SELECT udt_name INTO col_udt
      FROM information_schema.columns
      WHERE table_name = 'payments'
        AND column_name = 'payout_status'
      LIMIT 1;

      IF col_udt IS NOT NULL AND EXISTS (
        SELECT 1 FROM pg_type WHERE typname = col_udt AND typtype = 'e'
      ) THEN
        EXECUTE format(
          'ALTER TYPE %I ADD VALUE IF NOT EXISTS %L',
          col_udt,
          'AWAITING_CARD'
        );
      ELSE
        SELECT conname INTO chk_name
        FROM pg_constraint
        WHERE conrelid = 'payments'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%payout_status%'
        LIMIT 1;

        IF chk_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE payments DROP CONSTRAINT %I', chk_name);
          ALTER TABLE payments
            ADD CONSTRAINT payments_payout_status_check
            CHECK (
              payout_status IN (
                'NOT_INITIATED',
                'AWAITING_CARD',
                'PROCESSING',
                'PAID_OUT',
                'FAILED'
              )
            );
        END IF;
      END IF;
    END $$;
  `.execute(db);

  // Fast index for worker payout-wallet balance & self-service withdrawals
  await sql`
    CREATE INDEX IF NOT EXISTS idx_payments_worker_held_payouts
    ON payments (worker_id, payout_status, created_at)
    WHERE status = 'PAID' AND deal_id IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS idx_payments_worker_held_payouts
  `.execute(db);
}
