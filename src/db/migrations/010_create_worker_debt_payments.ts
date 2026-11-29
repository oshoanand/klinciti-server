import { Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("worker_debt_payments")
    .ifNotExists()
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("worker_id", "uuid", (col) =>
      col.notNull().references("users.id").onDelete("cascade"),
    )
    .addColumn("order_id", "varchar(64)", (col) => col.notNull().unique())
    .addColumn("tbank_payment_id", "varchar(64)")
    .addColumn("amount_kopeks", "integer", (col) =>
      col.notNull().check(sql`amount_kopeks > 0`),
    )
    .addColumn("card_id", "varchar(128)")
    .addColumn("save_card", "boolean", (col) => col.notNull().defaultTo(false))
    .addColumn("status", "varchar(32)", (col) =>
      col
        .notNull()
        .defaultTo("NEW")
        .check(
          sql`status IN ('NEW', 'AUTHORIZED', 'CONFIRMED', 'FAILED', 'CANCELED')`,
        ),
    )
    .addColumn("payment_url", "text")
    .addColumn("error_code", "varchar(32)")
    .addColumn("error_message", "text")
    .addColumn("paid_at", "timestamptz")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await sql`
    CREATE INDEX IF NOT EXISTS idx_worker_debt_payments_worker_id
    ON worker_debt_payments (worker_id, created_at DESC)
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_worker_debt_payments_tbank_id
    ON worker_debt_payments (tbank_payment_id)
    WHERE tbank_payment_id IS NOT NULL
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_worker_debt_payments_status
    ON worker_debt_payments (status)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("worker_debt_payments").ifExists().execute();
}
