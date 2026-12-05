import { Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // 1. Aggregate rating columns on workers and users (customers)
  await sql`
    ALTER TABLE workers
      ADD COLUMN IF NOT EXISTS rating NUMERIC(3,2) NOT NULL DEFAULT 5.00,
      ADD COLUMN IF NOT EXISTS reviews_count INTEGER NOT NULL DEFAULT 0;
  `.execute(db);

  await sql`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS customer_rating NUMERIC(3,2) NOT NULL DEFAULT 5.00,
      ADD COLUMN IF NOT EXISTS customer_reviews_count INTEGER NOT NULL DEFAULT 0;
  `.execute(db);

  // 2. Singleton Global Review System Settings (full Admin runtime control)
  await sql`
    CREATE TABLE IF NOT EXISTS review_settings (
      id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      is_enabled BOOLEAN NOT NULL DEFAULT true,
      allow_customer_to_worker BOOLEAN NOT NULL DEFAULT true,
      allow_worker_to_customer BOOLEAN NOT NULL DEFAULT true,
      require_full_payment BOOLEAN NOT NULL DEFAULT true,
      double_blind_enabled BOOLEAN NOT NULL DEFAULT true,
      pre_moderation_enabled BOOLEAN NOT NULL DEFAULT false,
      review_window_days SMALLINT NOT NULL DEFAULT 14 CHECK (review_window_days BETWEEN 1 AND 90),
      auto_flag_max_rating SMALLINT NOT NULL DEFAULT 2 CHECK (auto_flag_max_rating BETWEEN 1 AND 4),
      require_comment_on_low_rating BOOLEAN NOT NULL DEFAULT true,
      allow_worker_reply BOOLEAN NOT NULL DEFAULT true,
      allow_appeals BOOLEAN NOT NULL DEFAULT true,
      updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `.execute(db);

  await sql`
    INSERT INTO review_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
  `.execute(db);

  // 3. Full Two-Sided Job Reviews Table
  await sql`
    CREATE TABLE IF NOT EXISTS job_reviews (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      reviewer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reviewee_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      direction TEXT NOT NULL
        CHECK (direction IN ('CUSTOMER_TO_WORKER', 'WORKER_TO_CUSTOMER')),
      rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
      tags TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
      comment TEXT,

      -- Publication & Double-Blind Lifecycle
      status TEXT NOT NULL DEFAULT 'PUBLISHED'
        CHECK (status IN ('PENDING_MODERATION', 'PUBLISHED', 'HIDDEN', 'REJECTED')),
      is_revealed BOOLEAN NOT NULL DEFAULT true,
      reveal_at TIMESTAMPTZ,
      exclude_from_rating BOOLEAN NOT NULL DEFAULT false,
      is_flagged BOOLEAN NOT NULL DEFAULT false,
      is_pinned BOOLEAN NOT NULL DEFAULT false,

      -- Worker Public Reply (Avito/Profi style)
      reply_text TEXT,
      replied_at TIMESTAMPTZ,
      reply_hidden BOOLEAN NOT NULL DEFAULT false,

      -- Review Appeal Workflow (Avito style)
      appeal_status TEXT NOT NULL DEFAULT 'NONE'
        CHECK (appeal_status IN ('NONE', 'PENDING', 'UPHELD', 'DISMISSED')),
      appeal_reason TEXT,
      appeal_details TEXT,
      appealed_by UUID REFERENCES users(id) ON DELETE SET NULL,
      appealed_at TIMESTAMPTZ,
      appeal_resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
      appeal_resolved_at TIMESTAMPTZ,
      appeal_resolution_note TEXT,

      -- Admin Moderation Metadata
      admin_note TEXT,
      moderated_by UUID REFERENCES users(id) ON DELETE SET NULL,
      moderated_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

      CONSTRAINT chk_job_reviews_no_self_review CHECK (reviewer_id <> reviewee_id),
      CONSTRAINT uq_job_reviews_job_direction UNIQUE (job_id, direction)
    );
  `.execute(db);

  // 4. Immutable Moderation Audit Trail
  await sql`
    CREATE TABLE IF NOT EXISTS review_audit_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      review_id UUID REFERENCES job_reviews(id) ON DELETE SET NULL,
      actor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `.execute(db);

  // 5. High-Performance Indexes
  await sql`
    CREATE INDEX IF NOT EXISTS idx_job_reviews_public_feed
      ON job_reviews (reviewee_id, direction, is_pinned DESC, created_at DESC)
      WHERE status = 'PUBLISHED' AND is_revealed = true;
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_job_reviews_blind_release
      ON job_reviews (reveal_at)
      WHERE is_revealed = false AND status = 'PUBLISHED';
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_job_reviews_admin_queue
      ON job_reviews (status, appeal_status, is_flagged, created_at DESC);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS review_audit_logs;`.execute(db);
  await sql`DROP TABLE IF EXISTS job_reviews;`.execute(db);
  await sql`DROP TABLE IF EXISTS review_settings;`.execute(db);
}
