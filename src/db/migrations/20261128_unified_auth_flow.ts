import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // Detect whether users.id is UUID or TEXT so FKs match your exact existing schema
  const idColResult = await sql<{ udt_name: string }>`
    SELECT udt_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'users'
      AND column_name = 'id'
    LIMIT 1
  `.execute(db);

  const isUuidId = idColResult.rows[0]?.udt_name === "uuid";
  const idColumnType = isUuidId ? "UUID" : "TEXT";
  const idDefaultExpr = isUuidId
    ? "gen_random_uuid()"
    : "gen_random_uuid()::text";

  // ------------------------------------------------------------------
  // 1. USERS: Add multi-role capability array (users.roles) + backfill
  // ------------------------------------------------------------------
  await sql`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS roles TEXT[] NOT NULL DEFAULT ARRAY['CUSTOMER']::TEXT[];
  `.execute(db);

  // Every existing WORKER also receives CUSTOMER capability
  await sql`
    UPDATE users  
SET roles = CASE
  WHEN role::TEXT IN ('CUSTOMER', 'WORKER', 'ADMINISTRATOR', 'SUPPORT')
    THEN ARRAY[role::TEXT]::TEXT[]
  ELSE ARRAY['CUSTOMER']::TEXT[]
END;
  `.execute(db);

  await sql`
    ALTER TABLE users
    DROP CONSTRAINT IF EXISTS chk_users_roles_non_empty;
  `.execute(db);

  await sql`
    ALTER TABLE users
    ADD CONSTRAINT chk_users_roles_non_empty
    CHECK (cardinality(roles) > 0);
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_users_roles_gin
    ON users USING GIN (roles);
  `.execute(db);

  // ------------------------------------------------------------------
  // 2. CUSTOMERS & WORKERS: Ensure 1:1 user_id uniqueness + worker onboarding flags
  // ------------------------------------------------------------------
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_user_id
    ON customers (user_id);
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_workers_user_id
    ON workers (user_id);
  `.execute(db);

  await sql`
    ALTER TABLE workers
    ADD COLUMN IF NOT EXISTS onboarding_completed BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS onboarding_completed_at TIMESTAMPTZ NULL;
  `.execute(db);

  // Backfill onboarding_completed from existing moderation_status
  await sql`
    UPDATE workers
    SET
      onboarding_completed = (moderation_status::TEXT <> 'INCOMPLETE'),
      onboarding_completed_at = CASE
        WHEN moderation_status::TEXT <> 'INCOMPLETE' AND onboarding_completed_at IS NULL
        THEN NOW()
        ELSE onboarding_completed_at
      END;
  `.execute(db);

  // ------------------------------------------------------------------
  // 3. USER_FCM_TOKENS: App-scoped push tokens (Customer vs Worker app)
  // ------------------------------------------------------------------
  await sql`
    CREATE TABLE IF NOT EXISTS user_fcm_tokens (
      id ${sql.raw(idColumnType)} PRIMARY KEY DEFAULT ${sql.raw(idDefaultExpr)},
      user_id ${sql.raw(idColumnType)} NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      app_context TEXT NOT NULL CHECK (app_context IN ('CUSTOMER', 'WORKER', 'ADMINISTRATOR')),
      token TEXT NOT NULL,
      platform TEXT NULL CHECK (platform IS NULL OR platform IN ('android', 'ios', 'web')),
      device_id TEXT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_user_fcm_tokens_user_app_token
    ON user_fcm_tokens (user_id, app_context, token);
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_user_fcm_tokens_lookup
    ON user_fcm_tokens (user_id, app_context)
    WHERE is_active = TRUE;
  `.execute(db);

  // Backfill existing users.fcm_token into user_fcm_tokens
  await sql`
    INSERT INTO user_fcm_tokens (user_id, app_context, token)
    SELECT
      id,
      CASE
        WHEN role::TEXT = 'WORKER' THEN 'WORKER'
        WHEN role::TEXT = 'ADMINISTRATOR' THEN 'ADMINISTRATOR'
        ELSE 'CUSTOMER'
      END,
      btrim(fcm_token)
    FROM users
    WHERE fcm_token IS NOT NULL AND btrim(fcm_token) <> ''
    ON CONFLICT (user_id, app_context, token) DO NOTHING;
  `.execute(db);

  // ------------------------------------------------------------------
  // 4. NOTIFICATIONS: Add app_context to separate Customer/Worker inboxes
  // ------------------------------------------------------------------
  await sql`
    ALTER TABLE notifications
    ADD COLUMN IF NOT EXISTS app_context TEXT NULL;
  `.execute(db);

  await sql`
    ALTER TABLE notifications
    DROP CONSTRAINT IF EXISTS chk_notifications_app_context;
  `.execute(db);

  await sql`
    ALTER TABLE notifications
    ADD CONSTRAINT chk_notifications_app_context
    CHECK (app_context IS NULL OR app_context IN ('CUSTOMER', 'WORKER', 'ADMINISTRATOR'));
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_notifications_user_app_unread
    ON notifications (user_id, app_context, is_read, created_at DESC);
  `.execute(db);

  // ------------------------------------------------------------------
  // 5. JOBS: Anti-fraud guard preventing self-assignment by dual-role users
  // ------------------------------------------------------------------
  await sql`
    ALTER TABLE jobs
    DROP CONSTRAINT IF EXISTS chk_jobs_no_self_assignment;
  `.execute(db);

  await sql`
    ALTER TABLE jobs
    ADD CONSTRAINT chk_jobs_no_self_assignment
    CHECK (worker_id IS NULL OR customer_id <> worker_id);
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE jobs
    DROP CONSTRAINT IF EXISTS chk_jobs_no_self_assignment;
  `.execute(db);

  await sql`
    DROP INDEX IF EXISTS idx_notifications_user_app_unread;
  `.execute(db);

  await sql`
    ALTER TABLE notifications
    DROP CONSTRAINT IF EXISTS chk_notifications_app_context;
  `.execute(db);

  await sql`
    ALTER TABLE notifications
    DROP COLUMN IF EXISTS app_context;
  `.execute(db);

  await sql`
    DROP TABLE IF EXISTS user_fcm_tokens;
  `.execute(db);

  await sql`
    ALTER TABLE workers
    DROP COLUMN IF EXISTS onboarding_completed_at,
    DROP COLUMN IF EXISTS onboarding_completed;
  `.execute(db);

  await sql`
    DROP INDEX IF EXISTS uq_workers_user_id;
  `.execute(db);

  await sql`
    DROP INDEX IF EXISTS uq_customers_user_id;
  `.execute(db);

  await sql`
    DROP INDEX IF EXISTS idx_users_roles_gin;
  `.execute(db);

  await sql`
    ALTER TABLE users
    DROP CONSTRAINT IF EXISTS chk_users_roles_non_empty;
  `.execute(db);

  await sql`
    ALTER TABLE users
    DROP COLUMN IF EXISTS roles;
  `.execute(db);
}
