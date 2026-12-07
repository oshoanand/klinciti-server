import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("jobs")
    .addColumn("client_meta", "jsonb")
    .execute();

  // Partial index for fast platform analytics (android / ios / web) with minimal write overhead
  await sql`
    CREATE INDEX IF NOT EXISTS idx_jobs_client_meta_platform
    ON jobs ((client_meta->>'platform'))
    WHERE client_meta IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_jobs_client_meta_platform`.execute(db);
  await db.schema.alterTable("jobs").dropColumn("client_meta").execute();
}
