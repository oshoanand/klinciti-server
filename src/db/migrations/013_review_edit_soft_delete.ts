import { Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // 1. Add edit, soft-delete, and official admin-reply columns
  await sql`
    ALTER TABLE job_reviews
      ADD COLUMN IF NOT EXISTS is_edited BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS admin_reply_text TEXT,
      ADD COLUMN IF NOT EXISTS admin_replied_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS admin_replied_by UUID REFERENCES users(id) ON DELETE SET NULL;
  `.execute(db);

  // 2. Replace rigid UNIQUE constraint with a partial unique index so
  //    soft-deleted rows stay permanently auditable while allowing one active review per side
  await sql`
    ALTER TABLE job_reviews
      DROP CONSTRAINT IF EXISTS uq_job_reviews_job_direction;
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_job_reviews_active_job_direction
      ON job_reviews (job_id, direction)
      WHERE deleted_at IS NULL;
  `.execute(db);

  // 3. Refresh public feed index to exclude soft-deleted rows
  await sql`DROP INDEX IF EXISTS idx_job_reviews_public_feed;`.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_job_reviews_public_feed
      ON job_reviews (reviewee_id, direction, is_pinned DESC, created_at DESC)
      WHERE status = 'PUBLISHED' AND is_revealed = true AND deleted_at IS NULL;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS uq_job_reviews_active_job_direction;`.execute(
    db,
  );
  await sql`
    ALTER TABLE job_reviews
      DROP COLUMN IF EXISTS is_edited,
      DROP COLUMN IF EXISTS edited_at,
      DROP COLUMN IF EXISTS deleted_at,
      DROP COLUMN IF EXISTS deleted_by,
      DROP COLUMN IF EXISTS admin_reply_text,
      DROP COLUMN IF EXISTS admin_replied_at,
      DROP COLUMN IF EXISTS admin_replied_by;
  `.execute(db);
}
