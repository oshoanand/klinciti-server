import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // ==========================================================================
  // 1. ADMIN-CONFIGURED MULTI-VISIT CLEANING PACKAGES
  // ==========================================================================
  await db.schema
    .createTable("cleaning_packages")
    .ifNotExists()
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("category_id", "uuid", (col) =>
      col.notNull().references("categories.id").onDelete("restrict"),
    )
    .addColumn("city", "text")
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("description", "text")
    .addColumn("badge_text", "text")
    .addColumn("period_type", "text", (col) => col.notNull())
    .addColumn("period_days", "integer", (col) => col.notNull())
    .addColumn("total_visits", "integer", (col) => col.notNull())
    .addColumn("base_price_kopeks", "bigint", (col) => col.notNull())
    .addColumn("discounted_price_kopeks", "bigint", (col) => col.notNull())
    .addColumn("commission_bps", "integer", (col) =>
      col.notNull().defaultTo(1500),
    )
    .addColumn("service_scope", "jsonb", (col) =>
      col.notNull().defaultTo(sql`'[]'::jsonb`),
    )
    .addColumn("default_weekdays", sql`smallint[]`, (col) =>
      col.notNull().defaultTo(sql`ARRAY[1, 3, 5]::smallint[]`),
    )
    .addColumn("allowed_time_slots", sql`text[]`, (col) =>
      col
        .notNull()
        .defaultTo(
          sql`ARRAY['09:00-12:00', '13:00-16:00', '17:00-20:00']::text[]`,
        ),
    )
    .addColumn("reschedule_cutoff_hours", "integer", (col) =>
      col.notNull().defaultTo(12),
    )
    .addColumn("max_reschedules", "integer", (col) =>
      col.notNull().defaultTo(2),
    )
    .addColumn("auto_accept_hours", "integer", (col) =>
      col.notNull().defaultTo(24),
    )
    .addColumn("sla_unassigned_alert_hours", "integer", (col) =>
      col.notNull().defaultTo(24),
    )
    .addColumn("is_featured", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("is_active", "boolean", (col) => col.notNull().defaultTo(true))
    .addColumn("sort_order", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("created_by", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("updated_by", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint(
      "chk_cleaning_packages_period_type",
      sql`period_type IN ('WEEKLY', 'MONTHLY')`,
    )
    .addCheckConstraint(
      "chk_cleaning_packages_period_days",
      sql`period_days BETWEEN 7 AND 45`,
    )
    .addCheckConstraint(
      "chk_cleaning_packages_total_visits",
      sql`total_visits BETWEEN 2 AND 31`,
    )
    .addCheckConstraint(
      "chk_cleaning_packages_prices",
      sql`base_price_kopeks > 0 AND discounted_price_kopeks > 0 AND discounted_price_kopeks <= base_price_kopeks`,
    )
    .addCheckConstraint(
      "chk_cleaning_packages_commission_bps",
      sql`commission_bps BETWEEN 0 AND 5000`,
    )
    .addCheckConstraint(
      "chk_cleaning_packages_rules",
      sql`reschedule_cutoff_hours BETWEEN 1 AND 72 AND max_reschedules BETWEEN 0 AND 10 AND auto_accept_hours BETWEEN 2 AND 72 AND sla_unassigned_alert_hours BETWEEN 2 AND 72`,
    )
    .execute();

  await sql`
    CREATE INDEX IF NOT EXISTS idx_cleaning_packages_active
      ON cleaning_packages (is_active, period_type, sort_order)
      WHERE is_active = TRUE
  `.execute(db);

  // ==========================================================================
  // 2. PURCHASED CUSTOMER CLEANING PACKAGE ORDERS (STRICTLY CARD-ONLY)
  // ==========================================================================
  await db.schema
    .createTable("customer_cleaning_orders")
    .ifNotExists()
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("package_id", "uuid", (col) =>
      col.notNull().references("cleaning_packages.id").onDelete("restrict"),
    )
    .addColumn("customer_id", "uuid", (col) =>
      col.notNull().references("users.id").onDelete("restrict"),
    )
    .addColumn("preferred_worker_id", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("payment_method", "text", (col) =>
      col.notNull().defaultTo("CARD"),
    )
    .addColumn("status", "text", (col) =>
      col.notNull().defaultTo("PENDING_PAYMENT"),
    )
    .addColumn("order_id", "text", (col) => col.notNull().unique())
    .addColumn("tbank_payment_id", "text", (col) => col.unique())
    .addColumn("tbank_deal_id", "text")
    .addColumn("payment_url", "text")
    .addColumn("saved_card_id", "uuid", (col) =>
      col.references("saved_payment_methods.id").onDelete("set null"),
    )
    .addColumn("idempotency_key", "text", (col) => col.notNull().unique())
    .addColumn("package_name", "text", (col) => col.notNull())
    .addColumn("period_type", "text", (col) => col.notNull())
    .addColumn("total_visits", "integer", (col) => col.notNull())
    .addColumn("base_price_kopeks", "bigint", (col) => col.notNull())
    .addColumn("paid_amount_kopeks", "bigint", (col) => col.notNull())
    .addColumn("total_commission_kopeks", "bigint", (col) => col.notNull())
    .addColumn("total_worker_pool_kopeks", "bigint", (col) => col.notNull())
    .addColumn("commission_bps", "integer", (col) => col.notNull())
    .addColumn("refunded_amount_kopeks", "bigint", (col) =>
      col.notNull().defaultTo(0),
    )
    .addColumn("city", "text", (col) => col.notNull())
    .addColumn("pickup_address", "text", (col) => col.notNull())
    .addColumn("customer_notes", "text")
    .addColumn("selected_weekdays", sql`smallint[]`, (col) => col.notNull())
    .addColumn("preferred_time_slot", "text", (col) => col.notNull())
    .addColumn("start_date", "date", (col) => col.notNull())
    .addColumn("valid_until", "date", (col) => col.notNull())
    .addColumn("reschedule_cutoff_hours", "integer", (col) => col.notNull())
    .addColumn("max_reschedules", "integer", (col) => col.notNull())
    .addColumn("auto_accept_hours", "integer", (col) => col.notNull())
    .addColumn("paid_at", "timestamptz")
    .addColumn("roster_generated_at", "timestamptz")
    .addColumn("deal_closed_at", "timestamptz")
    .addColumn("cancelled_at", "timestamptz")
    .addColumn("cancel_reason", "text")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint(
      "chk_cleaning_orders_card_only",
      sql`payment_method = 'CARD'`,
    )
    .addCheckConstraint(
      "chk_cleaning_orders_status",
      sql`status IN ('PENDING_PAYMENT', 'ACTIVE', 'COMPLETED', 'PARTIALLY_REFUNDED', 'CANCELLED', 'PAYMENT_FAILED')`,
    )
    .addCheckConstraint(
      "chk_cleaning_orders_amounts",
      sql`base_price_kopeks > 0 AND paid_amount_kopeks > 0 AND total_commission_kopeks >= 0 AND total_worker_pool_kopeks > 0 AND refunded_amount_kopeks >= 0`,
    )
    .execute();

  await sql`
    CREATE INDEX IF NOT EXISTS idx_cleaning_orders_customer
      ON customer_cleaning_orders (customer_id, status, created_at DESC)
  `.execute(db);

  // ==========================================================================
  // 3. CLEANING ROSTER VISITS (SCHEDULE + PER-VISIT ESCROW E2C PAYOUT STATE)
  // ==========================================================================
  await db.schema
    .createTable("cleaning_roster_visits")
    .ifNotExists()
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("cleaning_order_id", "uuid", (col) =>
      col
        .notNull()
        .references("customer_cleaning_orders.id")
        .onDelete("cascade"),
    )
    .addColumn("visit_number", "integer", (col) => col.notNull())
    .addColumn("scheduled_date", "date", (col) => col.notNull())
    .addColumn("time_slot", "text", (col) => col.notNull())
    .addColumn("scheduled_start_at", "timestamptz", (col) => col.notNull())
    .addColumn("service_checklist", "jsonb", (col) =>
      col.notNull().defaultTo(sql`'[]'::jsonb`),
    )
    .addColumn("worker_id", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("job_id", "uuid", (col) =>
      col.references("jobs.id").onDelete("set null"),
    )
    .addColumn("status", "text", (col) => col.notNull().defaultTo("SCHEDULED"))
    .addColumn("gross_kopeks", "bigint", (col) => col.notNull())
    .addColumn("commission_kopeks", "bigint", (col) => col.notNull())
    .addColumn("worker_net_kopeks", "bigint", (col) => col.notNull())
    .addColumn("payout_status", "text", (col) =>
      col.notNull().defaultTo("PENDING"),
    )
    .addColumn("payout_tx_id", "text")
    .addColumn("is_final_deal_payout", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("debt_offset_kopeks", "bigint", (col) =>
      col.notNull().defaultTo(0),
    )
    .addColumn("actual_payout_kopeks", "bigint")
    .addColumn("payout_attempt_count", "integer", (col) =>
      col.notNull().defaultTo(0),
    )
    .addColumn("error_code", "text")
    .addColumn("error_message", "text")
    .addColumn("completion_photos", sql`text[]`)
    .addColumn("completion_comment", "text")
    .addColumn("completed_at", "timestamptz")
    .addColumn("customer_accepted_at", "timestamptz")
    .addColumn("dispute_reason", "text")
    .addColumn("reschedule_count", "integer", (col) =>
      col.notNull().defaultTo(0),
    )
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("uq_roster_order_visit", [
      "cleaning_order_id",
      "visit_number",
    ])
    .addCheckConstraint(
      "chk_roster_visits_visit_number",
      sql`visit_number >= 1`,
    )
    .addCheckConstraint(
      "chk_roster_visits_status",
      sql`status IN ('SCHEDULED', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_APPROVAL', 'COMPLETED', 'DISPUTED', 'CANCELLED', 'REFUNDED')`,
    )
    .addCheckConstraint(
      "chk_roster_visits_payout_status",
      sql`payout_status IN ('PENDING', 'AWAITING_CARD', 'PROCESSING', 'PAID_OUT', 'FAILED', 'CANCELLED')`,
    )
    .addCheckConstraint(
      "chk_roster_visits_amounts",
      sql`gross_kopeks > 0 AND commission_kopeks >= 0 AND worker_net_kopeks > 0 AND debt_offset_kopeks >= 0`,
    )
    .execute();

  await sql`
    CREATE INDEX IF NOT EXISTS idx_roster_visits_schedule
      ON cleaning_roster_visits (scheduled_start_at, status)
      WHERE status IN ('SCHEDULED', 'ASSIGNED', 'AWAITING_APPROVAL')
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_roster_visits_worker
      ON cleaning_roster_visits (worker_id, scheduled_date)
      WHERE worker_id IS NOT NULL
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_roster_visits_payout_tx
      ON cleaning_roster_visits (payout_tx_id)
      WHERE payout_tx_id IS NOT NULL
  `.execute(db);

  // ==========================================================================
  // 4. IDEMPOTENT ROSTER NOTIFICATION AUDIT LOG
  // ==========================================================================
  await db.schema
    .createTable("roster_notification_logs")
    .ifNotExists()
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("cleaning_order_id", "uuid", (col) =>
      col
        .notNull()
        .references("customer_cleaning_orders.id")
        .onDelete("cascade"),
    )
    .addColumn("visit_id", "uuid", (col) =>
      col.references("cleaning_roster_visits.id").onDelete("cascade"),
    )
    .addColumn("recipient_role", "text", (col) => col.notNull())
    .addColumn("recipient_user_id", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("event_type", "text", (col) => col.notNull())
    .addColumn("dedupe_key", "text", (col) => col.notNull().unique())
    .addColumn("sent_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint(
      "chk_roster_notif_recipient_role",
      sql`recipient_role IN ('CUSTOMER', 'WORKER', 'ADMIN')`,
    )
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("roster_notification_logs").ifExists().execute();
  await db.schema.dropTable("cleaning_roster_visits").ifExists().execute();
  await db.schema.dropTable("customer_cleaning_orders").ifExists().execute();
  await db.schema.dropTable("cleaning_packages").ifExists().execute();
}
