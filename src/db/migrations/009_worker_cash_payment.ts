import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // 1. Worker Wallets (1:1 with worker users; locked via SELECT ... FOR UPDATE)
  await db.schema
    .createTable("worker_wallets")
    .ifNotExists()
    .addColumn("worker_id", "uuid", (col) =>
      col.primaryKey().references("users.id").onDelete("restrict"),
    )
    .addColumn("balance_kopeks", "bigint", (col) => col.notNull().defaultTo(0))
    .addColumn(
      "debt_limit_kopeks",
      "bigint",
      (col) => col.notNull().defaultTo(-300000), // -3,000.00 RUB default debt cap
    )
    .addColumn("can_accept_cash", "boolean", (col) =>
      col.notNull().defaultTo(true),
    )
    .addColumn("manual_cash_ban", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("debt_blocked_at", "timestamptz")
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`NOW()`),
    )
    .addCheckConstraint(
      "chk_debt_limit_non_positive",
      sql`debt_limit_kopeks <= 0`,
    )
    .execute();

  await sql`
    CREATE INDEX IF NOT EXISTS idx_worker_wallets_debt
    ON worker_wallets (balance_kopeks)
    WHERE balance_kopeks < 0
  `.execute(db);

  // 2. Append-Only Worker Wallet Ledger (Immutable audit trail)
  await db.schema
    .createTable("worker_wallet_ledger")
    .ifNotExists()
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("worker_id", "uuid", (col) =>
      col.notNull().references("worker_wallets.worker_id").onDelete("restrict"),
    )
    .addColumn("job_id", "uuid", (col) =>
      col.references("jobs.id").onDelete("set null"),
    )
    .addColumn("entry_type", "text", (col) => col.notNull())
    .addColumn("amount_kopeks", "bigint", (col) => col.notNull())
    .addColumn("balance_before_kopeks", "bigint", (col) => col.notNull())
    .addColumn("balance_after_kopeks", "bigint", (col) => col.notNull())
    .addColumn("idempotency_key", "text", (col) => col.notNull().unique())
    .addColumn("created_by", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("note", "text")
    .addColumn("metadata", "jsonb", (col) =>
      col.notNull().defaultTo(sql`'{}'::jsonb`),
    )
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`NOW()`),
    )
    .addCheckConstraint(
      "chk_wallet_ledger_entry_type",
      sql`entry_type IN (
        'CASH_COMMISSION_DEBIT',
        'CARD_EARNING_CREDIT',
        'DEBT_SETTLEMENT',
        'PAYOUT_WITHDRAWAL',
        'DISPUTE_REVERSAL',
        'ADMIN_ADJUSTMENT'
      )`,
    )
    .addCheckConstraint(
      "chk_wallet_ledger_amount_nonzero",
      sql`amount_kopeks <> 0`,
    )
    .addCheckConstraint(
      "chk_ledger_math",
      sql`balance_before_kopeks + amount_kopeks = balance_after_kopeks`,
    )
    .execute();

  await sql`
    CREATE INDEX IF NOT EXISTS idx_wallet_ledger_worker_created
    ON worker_wallet_ledger (worker_id, created_at DESC)
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_wallet_ledger_job
    ON worker_wallet_ledger (job_id)
    WHERE job_id IS NOT NULL
  `.execute(db);

  // 3. Cash Payment Columns on Jobs (aligned 1:1 with PaymentMethod & PaymentStatus)
  await sql`
    ALTER TABLE jobs
      ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'CARD'
        CHECK (payment_method IN ('CARD', 'CASH', 'BANK')),
      ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (payment_status IN (
          'PENDING',
          'AUTHORIZED',
          'CAPTURED',
          'FAILED',
          'CANCELED',
          'PARTIALLY_REFUNDED',
          'REFUNDED',
          'PAID',
          'CASH_DUE',
          'CASH_CONFIRMED',
          'DISPUTED'
        )),
      ADD COLUMN IF NOT EXISTS total_amount_kopeks BIGINT NOT NULL DEFAULT 0
        CHECK (total_amount_kopeks >= 0),
      ADD COLUMN IF NOT EXISTS platform_commission_kopeks BIGINT NOT NULL DEFAULT 0
        CHECK (platform_commission_kopeks >= 0),
      ADD COLUMN IF NOT EXISTS worker_cash_confirmed_at TIMESTAMPTZ NULL,
      ADD COLUMN IF NOT EXISTS customer_cash_confirmed_at TIMESTAMPTZ NULL,
      ADD COLUMN IF NOT EXISTS cash_dispute_reason TEXT NULL
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_jobs_cash_disputed
    ON jobs (updated_at DESC)
    WHERE payment_status = 'DISPUTED'
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_jobs_cash_disputed`.execute(db);

  await sql`
    ALTER TABLE jobs
      DROP COLUMN IF EXISTS cash_dispute_reason,
      DROP COLUMN IF EXISTS customer_cash_confirmed_at,
      DROP COLUMN IF EXISTS worker_cash_confirmed_at,
      DROP COLUMN IF EXISTS platform_commission_kopeks,
      DROP COLUMN IF EXISTS total_amount_kopeks,
      DROP COLUMN IF EXISTS payment_status,
      DROP COLUMN IF EXISTS payment_method
  `.execute(db);

  await db.schema.dropTable("worker_wallet_ledger").ifExists().execute();
  await db.schema.dropTable("worker_wallets").ifExists().execute();
}
