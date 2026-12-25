import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getDataVersion,
  getSchemaVersion,
  openDatabase,
  runMigrations,
} from "../../src/core/db.ts";

describe("core/db", () => {
  test("initializes all schema tables idempotently in memory", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      expect(getSchemaVersion(db)).toBe(1);

      // Re-running migrations is a no-op
      expect(runMigrations(db)).toBe(1);

      const tables = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((r) => r.name);

      expect(tables).toEqual([
        "activity_logs",
        "checklists",
        "conference_catalog",
        "conference_changes",
        "conference_watches",
        "inbox_drafts",
        "milestones",
        "node_dependencies",
        "nodes",
        "notification_logs",
        "project_submissions",
        "schema_migrations",
        "sync_meta",
      ]);

      const fk = db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys;").get();
      expect(fk?.foreign_keys).toBe(1);
      const timeout = db.query<{ timeout: number }, []>("PRAGMA busy_timeout;").get();
      expect(timeout?.timeout).toBe(5000);
      const journal = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode;").get();
      expect(journal?.journal_mode.toLowerCase()).toBe("memory");
    } finally {
      db.close();
    }
  });

  test("enables WAL mode and detects cross-connection writes via data_version", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-db-test-"));
    const dbPath = join(dir, "slatui.db");

    try {
      const dbA = openDatabase({ dbPath });
      const dbB = openDatabase({ dbPath });

      try {
        const journal = dbA
          .query<{ journal_mode: string }, []>("PRAGMA journal_mode;")
          .get()?.journal_mode;
        expect(journal?.toLowerCase()).toBe("wal");
        const timeout = dbA.query<{ timeout: number }, []>("PRAGMA busy_timeout;").get();
        expect(timeout?.timeout).toBe(5000);
        const sync = dbA.query<{ synchronous: number }, []>("PRAGMA synchronous;").get();
        expect(sync?.synchronous).toBe(1); // NORMAL
        const fk = dbA.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys;").get();
        expect(fk?.foreign_keys).toBe(1);

        const vBefore = getDataVersion(dbA);
        const now = new Date().toISOString();

        dbB
          .query(
            `INSERT INTO nodes (id, seq_id, node_type, title, created_at, updated_at)
             VALUES (?1, ?2, 'task', ?3, ?4, ?4)`,
          )
          .run("node-1", 1, "Test card", now);

        const vAfter = getDataVersion(dbA);
        expect(vAfter).toBeGreaterThan(vBefore);
      } finally {
        dbA.close(true);
        dbB.close(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
