import { Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // ========================================================
  // 1. PAYMENTS: SAFE DEAL (NOMINAL ACCOUNT), PAYOUTS & B2B INVOICES
  // ========================================================
  await sql`
    ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS deal_id varchar(64),
      ADD COLUMN IF NOT EXISTS commission_rate_bps integer NOT NULL DEFAULT 1000,
      ADD COLUMN IF NOT EXISTS payout_status varchar(50) NOT NULL DEFAULT 'NOT_INITIATED',
      ADD COLUMN IF NOT EXISTS payout_tx_id varchar(255),
      ADD COLUMN IF NOT EXISTS payout_card_id varchar(64),
      ADD COLUMN IF NOT EXISTS payout_blocked boolean NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS payout_block_reason text,
      ADD COLUMN IF NOT EXISTS payout_scheduled_for timestamptz,
      ADD COLUMN IF NOT EXISTS invoice_number varchar(64),
      ADD COLUMN IF NOT EXISTS invoice_id varchar(64),
      ADD COLUMN IF NOT EXISTS invoice_pdf_url text,
      ADD COLUMN IF NOT EXISTS payer_legal_type varchar(10),
      ADD COLUMN IF NOT EXISTS payer_name varchar(255),
      ADD COLUMN IF NOT EXISTS payer_inn varchar(12),
      ADD COLUMN IF NOT EXISTS payer_kpp varchar(9),
      ADD COLUMN IF NOT EXISTS idempotency_key varchar(128);
  `.execute(db);

  await sql`
    ALTER TABLE payments
      ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC',
      ALTER COLUMN updated_at TYPE timestamptz USING updated_at AT TIME ZONE 'UTC',
      DROP CONSTRAINT IF EXISTS payments_job_id_fkey,
      ADD CONSTRAINT payments_job_id_fkey
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE RESTRICT,
      DROP CONSTRAINT IF EXISTS payments_customer_id_fkey,
      ADD CONSTRAINT payments_customer_id_fkey
        FOREIGN KEY (customer_id) REFERENCES users(id) ON DELETE RESTRICT,
      DROP CONSTRAINT IF EXISTS chk_payments_amounts_non_negative,
      ADD CONSTRAINT chk_payments_amounts_non_negative
        CHECK (amount > 0 AND platform_fee >= 0 AND net_amount >= 0),
      DROP CONSTRAINT IF EXISTS chk_payments_payer_legal_type,
      ADD CONSTRAINT chk_payments_payer_legal_type
        CHECK (payer_legal_type IS NULL OR payer_legal_type IN ('IP', 'OOO')),
      DROP CONSTRAINT IF EXISTS chk_payments_payout_status,
      ADD CONSTRAINT chk_payments_payout_status
        CHECK (payout_status IN ('NOT_INITIATED', 'SCHEDULED', 'BLOCKED', 'PROCESSING', 'PAID_OUT', 'FAILED'));
  `.execute(db);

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
    CREATE INDEX IF NOT EXISTS idx_payments_deal_id
      ON payments (deal_id) WHERE deal_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_payments_status ON payments (status);
    CREATE INDEX IF NOT EXISTS idx_payments_scheduled_payouts
      ON payments (payout_scheduled_for)
      WHERE status = 'PAID' AND payout_status = 'SCHEDULED' AND payout_blocked = FALSE;
  `.execute(db);

  // ========================================================
  // 2. PAYMENT TRANSACTIONS (IMMUTABLE FINANCIAL LEDGER)
  // ========================================================
  await sql`
    ALTER TABLE payment_transactions
      ADD COLUMN IF NOT EXISTS idempotency_key varchar(128),
      ADD COLUMN IF NOT EXISTS error_code varchar(100),
      ADD COLUMN IF NOT EXISTS error_message text,
      ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC',
      DROP CONSTRAINT IF EXISTS payment_transactions_payment_id_fkey,
      ADD CONSTRAINT payment_transactions_payment_id_fkey
        FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE RESTRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_tx_idempotency_key
      ON payment_transactions (idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_payment_tx_payment_id
      ON payment_transactions (payment_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_payment_tx_provider_tx_id
      ON payment_transactions (provider_tx_id) WHERE provider_tx_id IS NOT NULL;
  `.execute(db);

  // ========================================================
  // 3. REFUNDS (PROTECTED AUDIT TRAIL)
  // ========================================================
  await sql`
    ALTER TABLE refunds
      ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC',
      ALTER COLUMN updated_at TYPE timestamptz USING updated_at AT TIME ZONE 'UTC',
      DROP CONSTRAINT IF EXISTS refunds_payment_id_fkey,
      ADD CONSTRAINT refunds_payment_id_fkey
        FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE RESTRICT,
      DROP CONSTRAINT IF EXISTS chk_refunds_amount_positive,
      ADD CONSTRAINT chk_refunds_amount_positive CHECK (amount > 0);

    CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_provider_refund_id
      ON refunds (provider_refund_id) WHERE provider_refund_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_refunds_payment_id ON refunds (payment_id);
  `.execute(db);

  // ========================================================
  // 4. SAVED PAYMENT METHODS (CUSTOMERS & WORKERS)
  // ========================================================
  await sql`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'saved_payment_methods' AND column_name = 'customer_id'
      ) THEN
        ALTER TABLE saved_payment_methods RENAME COLUMN customer_id TO user_id;
      END IF;
    END $$;
  `.execute(db);

  await sql`
    ALTER TABLE saved_payment_methods
      ADD COLUMN IF NOT EXISTS role_context varchar(20) NOT NULL DEFAULT 'CUSTOMER',
      ADD COLUMN IF NOT EXISTS provider_customer_key varchar(100) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
      ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC',
      DROP CONSTRAINT IF EXISTS chk_saved_pm_role_context,
      ADD CONSTRAINT chk_saved_pm_role_context CHECK (role_context IN ('CUSTOMER', 'WORKER'));

    CREATE UNIQUE INDEX IF NOT EXISTS uq_saved_pm_user_role_token
      ON saved_payment_methods (user_id, role_context, provider, token);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_saved_pm_single_default
      ON saved_payment_methods (user_id, role_context)
      WHERE is_default = TRUE AND is_active = TRUE;
    CREATE INDEX IF NOT EXISTS idx_saved_pm_user_role_active
      ON saved_payment_methods (user_id, role_context)
      WHERE is_active = TRUE;
  `.execute(db);

  // ========================================================
  // 5. PLATFORM FINANCE SETTINGS (SINGLETON PAYOUT CYCLE CONFIG)
  // ========================================================
  await db.schema
    .createTable("platform_finance_settings")
    .ifNotExists()
    .addColumn("id", "integer", (col) => col.primaryKey().defaultTo(1))
    .addColumn("payout_cycle", "varchar(20)", (col) =>
      col.notNull().defaultTo("DAILY"),
    )
    .addColumn("payout_day_of_week", "integer", (col) =>
      col.notNull().defaultTo(5),
    )
    .addColumn("payout_day_of_month", "integer", (col) =>
      col.notNull().defaultTo(1),
    )
    .addColumn("payout_hour_msk", "integer", (col) =>
      col.notNull().defaultTo(12),
    )
    .addColumn("min_payout_hold_hours", "integer", (col) =>
      col.notNull().defaultTo(24),
    )
    .addColumn("default_commission_bps", "integer", (col) =>
      col.notNull().defaultTo(1000),
    )
    .addColumn("auto_payouts_enabled", "boolean", (col) =>
      col.notNull().defaultTo(true),
    )
    .addColumn("updated_by", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await sql`
    ALTER TABLE platform_finance_settings
      DROP CONSTRAINT IF EXISTS chk_finance_settings_singleton,
      ADD CONSTRAINT chk_finance_settings_singleton CHECK (id = 1),
      DROP CONSTRAINT IF EXISTS chk_finance_payout_cycle,
      ADD CONSTRAINT chk_finance_payout_cycle CHECK (
        payout_cycle IN ('INSTANT', 'DAILY', 'WEEKLY', 'BIWEEKLY', 'MONTHLY')
      ),
      DROP CONSTRAINT IF EXISTS chk_finance_day_of_week,
      ADD CONSTRAINT chk_finance_day_of_week CHECK (payout_day_of_week BETWEEN 1 AND 7),
      DROP CONSTRAINT IF EXISTS chk_finance_day_of_month,
      ADD CONSTRAINT chk_finance_day_of_month CHECK (payout_day_of_month BETWEEN 1 AND 28),
      DROP CONSTRAINT IF EXISTS chk_finance_hour_msk,
      ADD CONSTRAINT chk_finance_hour_msk CHECK (payout_hour_msk BETWEEN 0 AND 23),
      DROP CONSTRAINT IF EXISTS chk_finance_hold_hours,
      ADD CONSTRAINT chk_finance_hold_hours CHECK (min_payout_hold_hours >= 0),
      DROP CONSTRAINT IF EXISTS chk_finance_commission_bps,
      ADD CONSTRAINT chk_finance_commission_bps CHECK (default_commission_bps BETWEEN 0 AND 5000);

    INSERT INTO platform_finance_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
  `.execute(db);

  // ========================================================
  // 6. WORKERS: PAYOUT BLOCKING & CUSTOM PAYOUT CYCLE
  // ========================================================
  await sql`
    ALTER TABLE workers
      ADD COLUMN IF NOT EXISTS payout_blocked boolean NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS payout_block_reason text,
      ADD COLUMN IF NOT EXISTS payout_blocked_at timestamptz,
      ADD COLUMN IF NOT EXISTS payout_blocked_by uuid REFERENCES users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS custom_payout_cycle varchar(20),
      DROP CONSTRAINT IF EXISTS chk_workers_custom_payout_cycle,
      ADD CONSTRAINT chk_workers_custom_payout_cycle CHECK (
        custom_payout_cycle IS NULL OR
        custom_payout_cycle IN ('INSTANT', 'DAILY', 'WEEKLY', 'BIWEEKLY', 'MONTHLY')
      );
  `.execute(db);

  // ========================================================
  // 7. NOTIFICATIONS, LOGS & FCM INDEXES
  // ========================================================
  // Safely expand native PostgreSQL ENUMs if used for `notifications.type` or `notification_logs.target_type`
  await sql`
    DO $$
    DECLARE
      notif_type_enum text;
      target_type_enum text;
    BEGIN
      SELECT t.typname INTO notif_type_enum
      FROM pg_attribute a
      JOIN pg_class c ON a.attrelid = c.oid
      JOIN pg_type t ON a.atttypid = t.oid
      WHERE c.relname = 'notifications' AND a.attname = 'type' AND t.typtype = 'e';

      IF notif_type_enum IS NOT NULL THEN
        EXECUTE format('ALTER TYPE %I ADD VALUE IF NOT EXISTS %L', notif_type_enum, 'WARNING');
      END IF;

      SELECT t.typname INTO target_type_enum
      FROM pg_attribute a
      JOIN pg_class c ON a.attrelid = c.oid
      JOIN pg_type t ON a.atttypid = t.oid
      WHERE c.relname = 'notification_logs' AND a.attname = 'target_type' AND t.typtype = 'e';

      IF target_type_enum IS NOT NULL THEN
        EXECUTE format('ALTER TYPE %I ADD VALUE IF NOT EXISTS %L', target_type_enum, 'token');
        EXECUTE format('ALTER TYPE %I ADD VALUE IF NOT EXISTS %L', target_type_enum, 'topic');
      END IF;
    END $$;
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_notifications_user_read_created
      ON notifications (user_id, is_read, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_notification_logs_target_sent
      ON notification_logs (target, sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_users_fcm_token
      ON users (fcm_token) WHERE fcm_token IS NOT NULL;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // 7. Drop notification & FCM indexes (PostgreSQL does not support dropping ENUM values in place)
  await sql`
    DROP INDEX IF EXISTS idx_users_fcm_token;
    DROP INDEX IF EXISTS idx_notification_logs_target_sent;
    DROP INDEX IF EXISTS idx_notifications_user_read_created;
  `.execute(db);

  // 6. Revert workers payout controls
  await sql`
    ALTER TABLE workers
      DROP CONSTRAINT IF EXISTS chk_workers_custom_payout_cycle,
      DROP COLUMN IF EXISTS custom_payout_cycle,
      DROP COLUMN IF EXISTS payout_blocked_by,
      DROP COLUMN IF EXISTS payout_blocked_at,
      DROP COLUMN IF EXISTS payout_block_reason,
      DROP COLUMN IF EXISTS payout_blocked;
  `.execute(db);

  // 5. Drop platform_finance_settings
  await db.schema.dropTable("platform_finance_settings").ifExists().execute();

  // 4. Revert saved_payment_methods
  await sql`
    DROP INDEX IF EXISTS idx_saved_pm_user_role_active;
    DROP INDEX IF EXISTS uq_saved_pm_single_default;
    DROP INDEX IF EXISTS uq_saved_pm_user_role_token;
    ALTER TABLE saved_payment_methods
      DROP CONSTRAINT IF EXISTS chk_saved_pm_role_context,
      DROP COLUMN IF EXISTS updated_at,
      DROP COLUMN IF EXISTS is_active,
      DROP COLUMN IF EXISTS provider_customer_key,
      DROP COLUMN IF EXISTS role_context;

    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'saved_payment_methods' AND column_name = 'user_id'
      ) THEN
        ALTER TABLE saved_payment_methods RENAME COLUMN user_id TO customer_id;
      END IF;
    END $$;
  `.execute(db);

  // 3. Revert refunds indexes & checks
  await sql`
    DROP INDEX IF EXISTS idx_refunds_payment_id;
    DROP INDEX IF EXISTS uq_refunds_provider_refund_id;
    ALTER TABLE refunds DROP CONSTRAINT IF EXISTS chk_refunds_amount_positive;
  `.execute(db);

  // 2. Revert payment_transactions
  await sql`
    DROP INDEX IF EXISTS idx_payment_tx_provider_tx_id;
    DROP INDEX IF EXISTS idx_payment_tx_payment_id;
    DROP INDEX IF EXISTS uq_payment_tx_idempotency_key;
    ALTER TABLE payment_transactions
      DROP COLUMN IF EXISTS error_message,
      DROP COLUMN IF EXISTS error_code,
      DROP COLUMN IF EXISTS idempotency_key;
  `.execute(db);

  // 1. Revert payments
  await sql`
    DROP INDEX IF EXISTS idx_payments_scheduled_payouts;
    DROP INDEX IF EXISTS idx_payments_status;
    DROP INDEX IF EXISTS idx_payments_deal_id;
    DROP INDEX IF EXISTS idx_payments_worker_id;
    DROP INDEX IF EXISTS idx_payments_customer_id;
    DROP INDEX IF EXISTS idx_payments_job_id;
    DROP INDEX IF EXISTS uq_payments_idempotency_key;
    DROP INDEX IF EXISTS uq_payments_invoice_number;
    DROP INDEX IF EXISTS uq_payments_payout_tx_id;
    DROP INDEX IF EXISTS uq_payments_provider_tx_id;

    ALTER TABLE payments
      DROP CONSTRAINT IF EXISTS chk_payments_payout_status,
      DROP CONSTRAINT IF EXISTS chk_payments_payer_legal_type,
      DROP CONSTRAINT IF EXISTS chk_payments_amounts_non_negative,
      DROP COLUMN IF EXISTS idempotency_key,
      DROP COLUMN IF EXISTS payer_kpp,
      DROP COLUMN IF EXISTS payer_inn,
      DROP COLUMN IF EXISTS payer_name,
      DROP COLUMN IF EXISTS payer_legal_type,
      DROP COLUMN IF EXISTS invoice_pdf_url,
      DROP COLUMN IF EXISTS invoice_id,
      DROP COLUMN IF EXISTS invoice_number,
      DROP COLUMN IF EXISTS payout_scheduled_for,
      DROP COLUMN IF EXISTS payout_block_reason,
      DROP COLUMN IF EXISTS payout_blocked,
      DROP COLUMN IF EXISTS payout_card_id,
      DROP COLUMN IF EXISTS payout_tx_id,
      DROP COLUMN IF EXISTS payout_status,
      DROP COLUMN IF EXISTS commission_rate_bps,
      DROP COLUMN IF EXISTS deal_id;
  `.execute(db);
}
