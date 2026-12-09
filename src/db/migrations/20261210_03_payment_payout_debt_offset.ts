import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // 1. Track exact debt offset and net card payout per Safe Deal payment
  await sql`
    ALTER TABLE payments
    ADD COLUMN IF NOT EXISTS debt_offset_kopeks INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS actual_payout_kopeks INTEGER,
    ADD COLUMN IF NOT EXISTS payout_attempt_count INTEGER NOT NULL DEFAULT 0
  `.execute(db);

  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'payments_payout_offset_non_negative'
      ) THEN
        ALTER TABLE payments
        ADD CONSTRAINT payments_payout_offset_non_negative
        CHECK (
          debt_offset_kopeks >= 0
          AND (actual_payout_kopeks IS NULL OR actual_payout_kopeks >= 0)
          AND payout_attempt_count >= 0
        );
      END IF;
    END $$;
  `.execute(db);

  // 2. Allow `PAYOUT_OFFSET_REVERSAL` in `worker_wallet_ledger.entry_type`
  await sql`
    DO $$
    DECLARE
      col_udt TEXT;
      chk_name TEXT;
    BEGIN
      SELECT udt_name INTO col_udt
      FROM information_schema.columns
      WHERE table_name = 'worker_wallet_ledger'
        AND column_name = 'entry_type'
      LIMIT 1;

      IF col_udt IS NOT NULL AND EXISTS (
        SELECT 1 FROM pg_type WHERE typname = col_udt AND typtype = 'e'
      ) THEN
        EXECUTE format(
          'ALTER TYPE %I ADD VALUE IF NOT EXISTS %L',
          col_udt,
          'PAYOUT_OFFSET_REVERSAL'
        );
      ELSE
        SELECT conname INTO chk_name
        FROM pg_constraint
        WHERE conrelid = 'worker_wallet_ledger'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%entry_type%'
        LIMIT 1;

        IF chk_name IS NOT NULL THEN
          EXECUTE format(
            'ALTER TABLE worker_wallet_ledger DROP CONSTRAINT %I',
            chk_name
          );
          ALTER TABLE worker_wallet_ledger
            ADD CONSTRAINT worker_wallet_ledger_entry_type_check
            CHECK (
              entry_type IN (
                'CASH_COMMISSION_DEBIT',
                'DEBT_SETTLEMENT',
                'WALLET_TOPUP',
                'ONLINE_OFFSET',
                'PAYOUT_OFFSET',
                'PAYOUT_OFFSET_REVERSAL',
                'DISPUTE_REVERSAL',
                'MANUAL_ADJUSTMENT'
              )
            );
        END IF;
      END IF;
    END $$;
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE payments
    DROP CONSTRAINT IF EXISTS payments_payout_offset_non_negative,
    DROP COLUMN IF EXISTS debt_offset_kopeks,
    DROP COLUMN IF EXISTS actual_payout_kopeks,
    DROP COLUMN IF EXISTS payout_attempt_count
  `.execute(db);
}
