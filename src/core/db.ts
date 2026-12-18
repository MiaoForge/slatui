import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { MIGRATIONS } from "./migrations/index.ts";

export interface OpenDatabaseOptions {
  /** File path or ":memory:" for isolated tests */
  dbPath: string;
}

export function openDatabase(options: OpenDatabaseOptions): Database {
  const { dbPath } = options;

  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath, { create: true });

  // Enable multi-process safety and referential integrity
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");

  runMigrations(db);
  return db;
}

export function runMigrations(db: Database): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .query<{ version: number }, []>("SELECT version FROM schema_migrations")
    .all();
  const applied = new Set(appliedRows.map((row) => row.version));

  const insertMigration = db.prepare<
    void,
    [number, string, string]
  >(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
  );

  const applyOne = db.transaction((version: number, name: string, sql: string) => {
    db.exec(sql);
    insertMigration.run(version, name, new Date().toISOString());
  });

  let latestVersion = 0;
  for (const migration of MIGRATIONS) {
    latestVersion = Math.max(latestVersion, migration.version);
    if (!applied.has(migration.version)) {
      applyOne(migration.version, migration.name, migration.sql);
    }
  }

  return latestVersion;
}

export function getSchemaVersion(db: Database): number {
  const row = db
    .query<{ version: number | null }, []>(
      "SELECT MAX(version) AS version FROM schema_migrations",
    )
    .get();
  return row?.version ?? 0;
}

export function getDataVersion(db: Database): number {
  const row = db
    .query<{ data_version: number }, []>("PRAGMA data_version;")
    .get();
  return row?.data_version ?? 0;
}
