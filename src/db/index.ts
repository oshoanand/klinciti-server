import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import type { GarbageDisposerDatabase } from "./types.js";
import { config } from "../config/env.js";

const { dbDirectUrl, dbName } = config;

if (!dbName || !dbDirectUrl) {
  throw new Error(
    "Missing database name configuration DB_NAME or DB_DIRECT_URL.",
  );
}
const dbUrl = `${dbDirectUrl}/${dbName}`;
const { Pool } = pg;

// Export the long-lived Kysely instance with the strict UserDatabase type
export const db = new Kysely<GarbageDisposerDatabase>({
  dialect: new PostgresDialect({
    pool: new Pool({
      connectionString: dbUrl,
      max: 10, // Adjust based on your load
    }),
  }),
});
