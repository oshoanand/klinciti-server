import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // 1. Ensure `WALLET_TOPUP` is accepted by `worker_wallet_ledger.entry_type`
  //    whether the column uses a Postgres ENUM or a VARCHAR CHECK constraint.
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

      -- Case A: PostgreSQL ENUM type
      IF col_udt IS NOT NULL AND EXISTS (
        SELECT 1 FROM pg_type WHERE typname = col_udt AND typtype = 'e'
      ) THEN
        EXECUTE format(
          'ALTER TYPE %I ADD VALUE IF NOT EXISTS %L',
          col_udt,
          'WALLET_TOPUP'
        );
      ELSE
        -- Case B: CHECK constraint on VARCHAR/TEXT column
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
                'DISPUTE_REVERSAL',
                'MANUAL_ADJUSTMENT'
              )
            );
        END IF;
      END IF;
    END $$;
  `.execute(db);

  // 2. Store exact debt-vs-credit breakdown on `worker_wallet_topups` for audit & receipts
  await sql`
    ALTER TABLE worker_wallet_topups
    ADD COLUMN IF NOT EXISTS debt_deducted_kopeks INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS net_credited_kopeks INTEGER NOT NULL DEFAULT 0
  `.execute(db);

  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'worker_wallet_topups_split_non_negative'
      ) THEN
        ALTER TABLE worker_wallet_topups
        ADD CONSTRAINT worker_wallet_topups_split_non_negative
        CHECK (
          debt_deducted_kopeks >= 0
          AND net_credited_kopeks >= 0
          AND (debt_deducted_kopeks + net_credited_kopeks) <= amount_kopeks
        );
      END IF;
    END $$;
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE worker_wallet_topups
    DROP CONSTRAINT IF EXISTS worker_wallet_topups_split_non_negative,
    DROP COLUMN IF EXISTS debt_deducted_kopeks,
    DROP COLUMN IF EXISTS net_credited_kopeks
  `.execute(db);
}
