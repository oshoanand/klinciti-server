import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // Add legal status and Russian banking details to the workers table
  await sql`
    ALTER TABLE workers
      ADD COLUMN IF NOT EXISTS legal_type VARCHAR(50) DEFAULT 'SELF_EMPLOYED',
      ADD COLUMN IF NOT EXISTS inn VARCHAR(12),
      ADD COLUMN IF NOT EXISTS company_name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS bank_name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS bank_bik VARCHAR(9),
      ADD COLUMN IF NOT EXISTS checking_account VARCHAR(20),
      ADD COLUMN IF NOT EXISTS correspondent_account VARCHAR(20);
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  // Rollback migration
  await sql`
    ALTER TABLE workers
      DROP COLUMN IF EXISTS legal_type,
      DROP COLUMN IF EXISTS inn,
      DROP COLUMN IF EXISTS company_name,
      DROP COLUMN IF EXISTS bank_name,
      DROP COLUMN IF EXISTS bank_bik,
      DROP COLUMN IF EXISTS checking_account,
      DROP COLUMN IF EXISTS correspondent_account;
  `.execute(db);
}
