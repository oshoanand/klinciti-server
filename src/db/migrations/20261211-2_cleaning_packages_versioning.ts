import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("cleaning_packages")
    .addColumn("version", "integer", (col) => col.notNull().defaultTo(1))
    .addColumn("idempotency_key", "text")
    .execute();

  await sql`
    ALTER TABLE cleaning_packages
      ADD CONSTRAINT chk_cleaning_packages_version CHECK (version >= 1)
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_cleaning_packages_idempotency_key
      ON cleaning_packages (idempotency_key)
      WHERE idempotency_key IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS uq_cleaning_packages_idempotency_key
  `.execute(db);

  await sql`
    ALTER TABLE cleaning_packages
      DROP CONSTRAINT IF EXISTS chk_cleaning_packages_version
  `.execute(db);

  await db.schema
    .alterTable("cleaning_packages")
    .dropColumn("idempotency_key")
    .dropColumn("version")
    .execute();
}
