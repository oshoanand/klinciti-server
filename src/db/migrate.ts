import * as path from "path";
import { promises as fs } from "fs";
import { Pool } from "pg";
import { Kysely, PostgresDialect } from "kysely";
import { Migrator, MigrationResult } from "kysely/migration";
import { pathToFileURL, fileURLToPath } from "url";
import { config } from "../config/env.js";

const { dbDirectUrl, dbName } = config;

// Standard ESM methodology for __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

if (!dbName || !dbDirectUrl) {
  throw new Error(
    "Missing database name configuration DB_NAME or DB_DIRECT_URL.",
  );
}

async function runMigrations() {
  // Using DB_DIRECT_URL to bypass the connection pooler for schema changes
  const dbUrl = `${dbDirectUrl}/${dbName}`;

  const db = new Kysely({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: dbUrl }),
    }),
  });

  const migrator = new Migrator({
    db,
    provider: {
      // Custom Provider: Converts paths to file:/// URLs for strict ESM support (fixes Windows issues)
      async getMigrations() {
        const migrations: Record<string, any> = {};
        const migrationFolder = path.join(__dirname, "migrations");

        let files: string[] = [];
        try {
          files = await fs.readdir(migrationFolder);
        } catch (err) {
          console.error(
            `❌ Could not read migrations folder at ${migrationFolder}`,
          );
          process.exit(1);
        }

        for (const file of files) {
          if (file.endsWith(".ts") || file.endsWith(".js")) {
            const filePath = path.join(migrationFolder, file);

            // Critical fix for ESM compatibility across all operating systems
            const fileUrl = pathToFileURL(filePath).href;

            const migration = await import(fileUrl);
            const migrationKey = file.substring(0, file.lastIndexOf("."));
            migrations[migrationKey] = migration;
          }
        }
        return migrations;
      },
    },
  });

  // Check arguments to see if we are rolling back
  const args = process.argv.slice(2);
  const isDown = args.includes("down");

  let error: unknown;
  let results: MigrationResult[] | undefined;

  if (isDown) {
    console.log("Rolling back the latest migration...");
    const res = await migrator.migrateDown();
    error = res.error;
    results = res.results;
  } else {
    console.log("Migrating to the latest schema...");
    const res = await migrator.migrateToLatest();
    error = res.error;
    results = res.results;
  }

  results?.forEach((it: MigrationResult) => {
    if (it.status === "Success") {
      console.log(
        `✅ Migration "${it.migrationName}" was executed successfully (${isDown ? "down" : "up"})`,
      );
    } else if (it.status === "Error") {
      console.error(`❌ Failed to execute migration "${it.migrationName}"`);
    }
  });

  if (error) {
    console.error("❌ Failed to migrate");
    console.error(error);
    process.exit(1);
  } else if (!results || results.length === 0) {
    console.log("✅ Database is already up to date.");
  }

  await db.destroy();
}

runMigrations();
