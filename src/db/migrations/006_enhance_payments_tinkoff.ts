import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // ========================================================
  // 1. ENHANCE `payments` FOR SAFE DEAL (NOMINAL ACCOUNT) & B2B INVOICES
  // ========================================================
  await db.schema
    .alterTable("payments")
    // T-Bank Safe Deal (Nominal Account) & Commission Tracking
    .addColumn("deal_id", "varchar(64)") // T-Bank SpAccumulationId
    .addColumn(
      "commission_rate_bps",
      "integer",
      (col) => col.notNull().defaultTo(1000), // 1000 bps = 10.00%
    )
    .addColumn("payout_status", "varchar(50)", (col) =>
      col.notNull().defaultTo("NOT_INITIATED"),
    )
    .addColumn("payout_tx_id", "varchar(255)") // T-Bank E2C PaymentId
    .addColumn("payout_card_id", "varchar(64)") // Worker's linked E2C CardId
    // B2B Invoice fields for IP / OOO customers
    .addColumn("invoice_number", "varchar(64)")
    .addColumn("invoice_id", "varchar(64)")
    .addColumn("invoice_pdf_url", "text")
    .addColumn("payer_legal_type", "varchar(10)") // 'IP' | 'OOO'
    .addColumn("payer_name", "varchar(255)")
    .addColumn("payer_inn", "varchar(12)")
    .addColumn("payer_kpp", "varchar(9)")
    // Idempotency key to prevent duplicate checkout / invoice creation
    .addColumn("idempotency_key", "varchar(128)")
    .execute();

  // Convert timestamps to timestamptz and harden FK delete rules to RESTRICT
  await sql`
    ALTER TABLE payments
      ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC',
      ALTER COLUMN updated_at TYPE timestamptz USING updated_at AT TIME ZONE 'UTC',
      DROP CONSTRAINT IF EXISTS payments_job_id_fkey,
      ADD CONSTRAINT payments_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE RESTRICT,
      DROP CONSTRAINT IF EXISTS payments_customer_id_fkey,
      ADD CONSTRAINT payments_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES users(id) ON DELETE RESTRICT,
      ADD CONSTRAINT chk_payments_amounts_non_negative CHECK (amount > 0 AND platform_fee >= 0 AND net_amount >= 0),
      ADD CONSTRAINT chk_payments_payer_legal_type CHECK (payer_legal_type IS NULL OR payer_legal_type IN ('IP', 'OOO'));
  `.execute(db);

  // Unique & lookup indexes for `payments`
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_provider_tx_id
      ON payments (provider, provider_tx_id) WHERE provider_tx_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_payout_tx_id
      ON payments (payout_tx_id) WHERE payout_tx_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_invoice_number
      ON payments (invoice_number) WHERE invoice_number IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_idempotency_key
      ON payments (idempotency_key) WHERE idempotency_key IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_payments_job_id ON payments (job_id);
    CREATE INDEX IF NOT EXISTS idx_payments_customer_id ON payments (customer_id);
    CREATE INDEX IF NOT EXISTS idx_payments_worker_id ON payments (worker_id);
    CREATE INDEX IF NOT EXISTS idx_payments_deal_id ON payments (deal_id) WHERE deal_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_payments_status ON payments (status);
  `.execute(db);

  // ========================================================
  // 2. ENHANCE `payment_transactions` (IMMUTABLE FINANCIAL LEDGER)
  // ========================================================
  await db.schema
    .alterTable("payment_transactions")
    .addColumn("idempotency_key", "varchar(128)")
    .addColumn("error_code", "varchar(100)")
    .addColumn("error_message", "text")
    .execute();

  await sql`
    ALTER TABLE payment_transactions
      ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC',
      DROP CONSTRAINT IF EXISTS payment_transactions_payment_id_fkey,
      ADD CONSTRAINT payment_transactions_payment_id_fkey
        FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE RESTRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_tx_idempotency_key
      ON payment_transactions (idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_payment_tx_payment_id ON payment_transactions (payment_id);
    CREATE INDEX IF NOT EXISTS idx_payment_tx_provider_tx_id
      ON payment_transactions (provider_tx_id) WHERE provider_tx_id IS NOT NULL;
  `.execute(db);

  // ========================================================
  // 3. ENHANCE `refunds` (PRESERVE AUDIT TRAIL)
  // ========================================================
  await sql`
    ALTER TABLE refunds
      ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC',
      ALTER COLUMN updated_at TYPE timestamptz USING updated_at AT TIME ZONE 'UTC',
      DROP CONSTRAINT IF EXISTS refunds_payment_id_fkey,
      ADD CONSTRAINT refunds_payment_id_fkey
        FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE RESTRICT,
      ADD CONSTRAINT chk_refunds_amount_positive CHECK (amount > 0);

    CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_provider_refund_id
      ON refunds (provider_refund_id) WHERE provider_refund_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_refunds_payment_id ON refunds (payment_id);
  `.execute(db);

  // ========================================================
  // 4. ENHANCE `saved_payment_methods` FOR BOTH CUSTOMERS & WORKERS
  // ========================================================
  // Rename `customer_id` -> `user_id` so both Customers (Acquiring) and Workers (E2C) share one table
  await db.schema
    .alterTable("saved_payment_methods")
    .renameColumn("customer_id", "user_id")
    .execute();

  await db.schema
    .alterTable("saved_payment_methods")
    .addColumn(
      "role_context",
      "varchar(20)",
      (col) => col.notNull().defaultTo("CUSTOMER"), // 'CUSTOMER' | 'WORKER'
    )
    .addColumn(
      "provider_customer_key",
      "varchar(100)",
      (col) => col.notNull().defaultTo(""), // T-Bank CustomerKey (e.g. customer_<uuid> / worker_<uuid>)
    )
    .addColumn("is_active", "boolean", (col) => col.notNull().defaultTo(true))
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await sql`
    ALTER TABLE saved_payment_methods
      ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC',
      ADD CONSTRAINT chk_saved_pm_role_context CHECK (role_context IN ('CUSTOMER', 'WORKER'));

    -- Prevent duplicate card tokens for the same user, role, and provider
    CREATE UNIQUE INDEX IF NOT EXISTS uq_saved_pm_user_role_token
      ON saved_payment_methods (user_id, role_context, provider, token);

    -- Enforce at most ONE default active card per (user_id, role_context)
    CREATE UNIQUE INDEX IF NOT EXISTS uq_saved_pm_single_default
      ON saved_payment_methods (user_id, role_context)
      WHERE is_default = TRUE AND is_active = TRUE;

    CREATE INDEX IF NOT EXISTS idx_saved_pm_user_role_active
      ON saved_payment_methods (user_id, role_context)
      WHERE is_active = TRUE;
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS idx_saved_pm_user_role_active;
    DROP INDEX IF EXISTS uq_saved_pm_single_default;
    DROP INDEX IF EXISTS uq_saved_pm_user_role_token;
    ALTER TABLE saved_payment_methods DROP CONSTRAINT IF EXISTS chk_saved_pm_role_context;
  `.execute(db);

  await db.schema
    .alterTable("saved_payment_methods")
    .dropColumn("role_context")
    .dropColumn("provider_customer_key")
    .dropColumn("is_active")
    .dropColumn("updated_at")
    .execute();

  await db.schema
    .alterTable("saved_payment_methods")
    .renameColumn("user_id", "customer_id")
    .execute();

  await sql`
    DROP INDEX IF EXISTS idx_refunds_payment_id;
    DROP INDEX IF EXISTS uq_refunds_provider_refund_id;
    ALTER TABLE refunds DROP CONSTRAINT IF EXISTS chk_refunds_amount_positive;

    DROP INDEX IF EXISTS idx_payment_tx_provider_tx_id;
    DROP INDEX IF EXISTS idx_payment_tx_payment_id;
    DROP INDEX IF EXISTS uq_payment_tx_idempotency_key;
  `.execute(db);

  await db.schema
    .alterTable("payment_transactions")
    .dropColumn("idempotency_key")
    .dropColumn("error_code")
    .dropColumn("error_message")
    .execute();

  await sql`
    DROP INDEX IF EXISTS idx_payments_status;
    DROP INDEX IF EXISTS idx_payments_deal_id;
    DROP INDEX IF EXISTS idx_payments_worker_id;
    DROP INDEX IF EXISTS idx_payments_customer_id;
    DROP INDEX IF EXISTS idx_payments_job_id;
    DROP INDEX IF EXISTS uq_payments_idempotency_key;
    DROP INDEX IF EXISTS uq_payments_invoice_number;
    DROP INDEX IF EXISTS uq_payments_payout_tx_id;
    DROP INDEX IF EXISTS uq_payments_provider_tx_id;
    ALTER TABLE payments DROP CONSTRAINT IF EXISTS chk_payments_payer_legal_type;
    ALTER TABLE payments DROP CONSTRAINT IF EXISTS chk_payments_amounts_non_negative;
  `.execute(db);

  await db.schema
    .alterTable("payments")
    .dropColumn("deal_id")
    .dropColumn("commission_rate_bps")
    .dropColumn("payout_status")
    .dropColumn("payout_tx_id")
    .dropColumn("payout_card_id")
    .dropColumn("invoice_number")
    .dropColumn("invoice_id")
    .dropColumn("invoice_pdf_url")
    .dropColumn("payer_legal_type")
    .dropColumn("payer_name")
    .dropColumn("payer_inn")
    .dropColumn("payer_kpp")
    .dropColumn("idempotency_key")
    .execute();
}
