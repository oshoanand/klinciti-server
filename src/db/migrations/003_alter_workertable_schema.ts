import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // 1. Add optional `description` column and convert `experience` from text[] to text
  await sql`
    ALTER TABLE workers
      ADD COLUMN IF NOT EXISTS description TEXT NULL,
      ALTER COLUMN experience TYPE TEXT USING (
        CASE
          WHEN experience IS NULL THEN NULL
          ELSE array_to_string(experience, ', ')
        END
      );
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  // Rollback: remove `description` and convert `experience` back to text[]
  await sql`
    ALTER TABLE workers
      DROP COLUMN IF EXISTS description,
      ALTER COLUMN experience TYPE TEXT[] USING (
        CASE
          WHEN experience IS NULL OR btrim(experience) = '' THEN NULL
          ELSE ARRAY[experience]
        END
      );
  `.execute(db);
}
