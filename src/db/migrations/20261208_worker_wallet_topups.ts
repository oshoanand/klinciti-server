import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // 1. Add nullable `rebill_id` to `saved_payment_methods` so EACQ CardId (`token`)
  //    and recurring `RebillId` are stored cleanly without colliding on RemoveCard vs Charge.
  await sql`
    ALTER TABLE saved_payment_methods
    ADD COLUMN IF NOT EXISTS rebill_id VARCHAR(128) NULL
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_saved_payment_methods_rebill_id
    ON saved_payment_methods (rebill_id)
    WHERE rebill_id IS NOT NULL
  `.execute(db);

  // 2. Create `worker_wallet_topups` table for idempotent worker wallet top-ups via T-Bank Acquiring
  await db.schema
    .createTable("worker_wallet_topups")
    .ifNotExists()
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("worker_id", "uuid", (col) =>
      col.notNull().references("users.id").onDelete("cascade"),
    )
    .addColumn("amount_kopeks", "integer", (col) =>
      col.notNull().check(sql`amount_kopeks > 0`),
    )
    .addColumn("provider", "varchar(32)", (col) =>
      col.notNull().defaultTo("TINKOFF_EACQ"),
    )
    .addColumn("provider_tx_id", "varchar(128)", (col) =>
      col.notNull().unique(),
    )
    .addColumn("order_id", "varchar(128)", (col) => col.notNull().unique())
    .addColumn("saved_card_id", "uuid", (col) =>
      col.references("saved_payment_methods.id").onDelete("set null"),
    )
    .addColumn("payment_url", "text")
    .addColumn("save_card", "boolean", (col) => col.notNull().defaultTo(false))
    .addColumn("status", "varchar(24)", (col) =>
      col
        .notNull()
        .defaultTo("PENDING")
        .check(sql`status IN ('PENDING', 'CONFIRMED', 'FAILED', 'CANCELED')`),
    )
    .addColumn("idempotency_key", "varchar(128)", (col) =>
      col.notNull().unique(),
    )
    .addColumn("error_code", "varchar(64)")
    .addColumn("error_message", "text")
    .addColumn("paid_at", "timestamptz")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`NOW()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`NOW()`),
    )
    .execute();

  // 3. Indexes for worker history queries, pending reconciliation, and webhook lookups
  await db.schema
    .createIndex("idx_worker_wallet_topups_worker_created")
    .ifNotExists()
    .on("worker_wallet_topups")
    .columns(["worker_id", "created_at"])
    .execute();

  await db.schema
    .createIndex("idx_worker_wallet_topups_status")
    .ifNotExists()
    .on("worker_wallet_topups")
    .column("status")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("worker_wallet_topups").ifExists().execute();

  await sql`
    DROP INDEX IF EXISTS idx_saved_payment_methods_rebill_id
  `.execute(db);

  await sql`
    ALTER TABLE saved_payment_methods
    DROP COLUMN IF EXISTS rebill_id
  `.execute(db);
}
