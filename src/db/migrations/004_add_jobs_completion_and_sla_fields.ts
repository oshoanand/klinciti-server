import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE jobs
      ADD COLUMN IF NOT EXISTS completion_photos TEXT[] DEFAULT '{}'::TEXT[],
      ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ NULL,
      ADD COLUMN IF NOT EXISTS last_broadcast_at TIMESTAMPTZ NULL;
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE jobs
      DROP COLUMN IF EXISTS completion_photos,
      DROP COLUMN IF EXISTS completed_at,
      DROP COLUMN IF EXISTS last_broadcast_at;
  `.execute(db);
}
