import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import {
  applyCardYaml,
  CardConflictError,
  checkCardYaml,
  exportCardYaml,
  parseCardYaml,
} from "../../src/core/card-yaml.ts";
import { openDatabase } from "../../src/core/db.ts";
import { listRecentActivity } from "../../src/core/repos/activity.ts";
import {
  addChecklistItem,
  listChecklists,
  toggleChecklistItem,
} from "../../src/core/repos/checklists.ts";
import { addDependency } from "../../src/core/repos/deps.ts";
import { createNode, getNodeById, getNodeDetail, updateNode } from "../../src/core/repos/nodes.ts";

function runCli(args: string[], dataDir: string) {
  const proc = Bun.spawnSync([process.execPath, "run", "src/cli/index.ts", ...args], {
    env: {
      ...process.env,
      TZ: "UTC",
      SLATUI_DATA_DIR: dataDir,
      SLATUI_CONFIG: join(dataDir, "missing-config.toml"),
      SLATUI_CACHE_DIR: join(dataDir, "cache"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function withDatabase<T>(dbPath: string, fn: (db: ReturnType<typeof openDatabase>) => T): T {
  const db = openDatabase({ dbPath });
  try {
    return fn(db);
  } finally {
    // Force-finalize prepared statements so Windows releases SQLite file locks before rmSync.
    db.close(true);
  }
}

describe("core/card-yaml & slt card CLI", () => {
  test("real CLI export -> edit -> check -> apply preserves checklist IDs, updates fields, and no-op adds zero logs", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-card-cli-"));
    try {
      const dbPath = join(dir, "slatui.db");
      const { task, step1, step2 } = withDatabase(dbPath, (db) => {
        const proj = createNode(db, {
          area_key: "research",
          node_type: "project",
          slug: "atlas",
          title: "Atlas Paper",
        });
        const blocker = createNode(db, {
          area_key: "research",
          parent_id: proj.id,
          node_type: "task",
          title: "Finish baseline",
        });
        const task = createNode(db, {
          area_key: "research",
          parent_id: proj.id,
          node_type: "task",
          kind: "paper",
          priority: "high",
          title: "Write method",
          notes: "Initial notes",
          tags: ["cvpr"],
          links: [{ label: "Draft", kind: "doc", target: "https://example.com/draft" }],
        });
        addDependency(db, task.id, blocker.id);
        const step1 = addChecklistItem(db, task.id, "Outline", true);
        const step2 = addChecklistItem(db, task.id, "Draft equations", false);
        return { task, step1, step2 };
      });

      const yamlPath = join(dir, "card.yaml");
      const exp = runCli(["card", "export", `#${task.seq_id}`, "-o", yamlPath], dir);
      expect(exp.code).toBe(0);
      if (process.platform !== "win32") {
        expect(statSync(yamlPath).mode & 0o077).toBe(0);
      }

      // Explicit -o must refuse overwriting an existing file.
      const overwrite = runCli(["card", "export", `#${task.seq_id}`, "-o", yamlPath], dir);
      expect(overwrite.code).not.toBe(0);
      expect(overwrite.stderr).toContain("Refusing to overwrite");

      // Unchanged file is a valid no-op with zero new activity logs.
      const logsBefore = withDatabase(
        dbPath,
        (beforeDb) => listRecentActivity(beforeDb, { limit: 100 }).length,
      );
      const noopApply = runCli(["card", "apply", yamlPath], dir);
      expect(noopApply.code).toBe(0);
      expect(noopApply.stdout).toContain("No changes to apply");
      withDatabase(dbPath, (afterNoopDb) => {
        expect(listRecentActivity(afterNoopDb, { limit: 100 }).length).toBe(logsBefore);
      });

      // Edit fields, reorder & rename step2 (keeping id), remove step1, add new step without id.
      const doc = parse(readFileSync(yamlPath, "utf8")) as Record<string, unknown>;
      doc.title = "Write method section";
      doc.status = "waiting";
      doc.blocker_note = "Awaiting advisor review";
      doc.due_at = "2027-01-15 17:00";
      doc.notes = "Updated notes\nSecond line";
      doc.checklist = [
        { title: "Add ablation table", done: false },
        { id: step2.id, title: "Polish equations", done: true },
      ];
      const editedYaml = stringify(doc);
      writeFileSync(yamlPath, editedYaml, "utf8");

      const checked = runCli(["card", "check", yamlPath], dir);
      expect(checked.code).toBe(0);
      expect(checked.stdout).toContain(`OK #${task.seq_id}`);

      const applied = runCli(["card", "apply", yamlPath], dir);
      expect(applied.code).toBe(0);
      // Edited YAML file must never be overwritten by check/apply.
      expect(readFileSync(yamlPath, "utf8")).toBe(editedYaml);

      withDatabase(dbPath, (verifyDb) => {
        const updated = getNodeById(verifyDb, task.id);
        expect(updated?.title).toBe("Write method section");
        expect(updated?.status).toBe("waiting");
        expect(updated?.blocker_note).toBe("Awaiting advisor review");
        expect(updated?.due_at).toBe("2027-01-15T17:00:00.000Z");
        expect(updated?.notes).toBe("Updated notes\nSecond line");
        const items = listChecklists(verifyDb, task.id);
        expect(items.map((c) => ({ title: c.title, done: c.done }))).toEqual([
          { title: "Add ablation table", done: false },
          { title: "Polish equations", done: true },
        ]);
        expect(items[1]?.id).toBe(step2.id);
        expect(items.some((c) => c.id === step1.id)).toBe(false);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects concurrent body & checklist-only conflicts and rejects invalid/readonly/cross-card edits", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const otherDb = openDatabase({ dbPath: ":memory:" });
    try {
      const card = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Original",
        privacy: "public",
      });
      const step = addChecklistItem(db, card.id, "Check CI", false);
      const foreignCard = createNode(otherDb, {
        area_key: "oss",
        node_type: "task",
        title: "Foreign",
      });

      const { doc, yaml } = exportCardYaml(db, `#${card.seq_id}`);
      expect(parseCardYaml(yaml).node_id).toBe(card.id);

      // Unknown field & missing field rejected strictly.
      expect(() => parseCardYaml(`${yaml}\nextra_field: 1\n`)).toThrow(/Invalid card YAML/);
      const missingField = { ...doc } as Record<string, unknown>;
      delete missingField.notes;
      expect(() => parseCardYaml(stringify(missingField))).toThrow(/Invalid card YAML/);

      // Duplicate YAML key rejected.
      expect(() => parseCardYaml(`${yaml}\ntitle: Dup\n`)).toThrow(/Failed to parse card YAML/);

      // Read-only field edits rejected.
      expect(() =>
        checkCardYaml(db, {
          ...doc,
          readonly: { ...doc.readonly, privacy: "private" },
        }),
      ).toThrow(/Read-only fields/);

      // Foreign/wrong node_id rejected.
      expect(() => checkCardYaml(db, { ...doc, node_id: foreignCard.id })).toThrow(
        /not found in the current database/,
      );

      // Invalid timestamp & foreign checklist id rejected.
      expect(() => checkCardYaml(db, { ...doc, due_at: "2027-02-30" })).toThrow(/Invalid date/);
      expect(() =>
        checkCardYaml(db, {
          ...doc,
          checklist: [{ id: "wrong-id", title: "Bad", done: false }],
        }),
      ).toThrow(/does not belong to card/);

      // Concurrent checklist-only edit changes revision digest and aborts apply safely.
      toggleChecklistItem(db, step.id);
      expect(() => applyCardYaml(db, { ...doc, title: "Stale edit" })).toThrow(CardConflictError);
      expect(getNodeById(db, card.id)?.title).toBe("Original");

      // Re-export, then concurrent body edit also triggers CardConflictError.
      const fresh = exportCardYaml(db, `#${card.seq_id}`).doc;
      updateNode(db, card.id, { notes: "Concurrent note" });
      expect(() => applyCardYaml(db, { ...fresh, title: "Another stale edit" })).toThrow(
        /Export the latest version to a different path/,
      );
      expect(getNodeDetail(db, card.id)?.node.notes).toBe("Concurrent note");
    } finally {
      db.close();
      otherDb.close();
    }
  });

  test("recurring done clones updated checklist (reset), rejects ambiguous/date-only scheduled_at, preserves spaced tags, and checks revision before readonly", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-card-recur-"));
    try {
      const dbPath = join(dir, "slatui.db");
      const { card, step } = withDatabase(dbPath, (db) => {
        const card = createNode(db, {
          area_key: "life",
          node_type: "task",
          title: "Weekly review",
          recurrence: "weekly",
          due_at: "2027-01-10T12:00:00.000Z",
          tags: [" spaced ", ""],
        });
        const step = addChecklistItem(db, card.id, "Old step", false);
        return { card, step };
      });

      // Per-subcommand --help exits 0 instead of reading "--help" as a file path.
      for (const sub of ["export", "check", "apply"]) {
        const helpRes = runCli(["card", sub, "--help"], dir);
        expect(helpRes.code).toBe(0);
        expect(helpRes.stdout).toContain(`slt card ${sub}`);
      }

      // Preserve leading/trailing spaces in output/input file paths.
      const spacedPath = join(dir, " card.yaml ");
      expect(runCli(["card", "export", `#${card.seq_id}`, "-o", spacedPath], dir).code).toBe(0);
      expect(runCli(["card", "check", spacedPath], dir).stdout).toContain("no changes");

      const yamlPath = join(dir, "weekly.yaml");
      expect(runCli(["card", "export", `#${card.seq_id}`, "-o", yamlPath], dir).code).toBe(0);
      // Unedited spaced & pre-existing empty tags stay a valid no-op.
      expect(runCli(["card", "check", yamlPath], dir).stdout).toContain("no changes");

      const doc = parse(readFileSync(yamlPath, "utf8")) as Record<string, unknown>;
      // Adding a new empty/whitespace tag is rejected.
      const badTagPath = join(dir, "bad-tag.yaml");
      writeFileSync(badTagPath, stringify({ ...doc, tags: [" spaced ", "", "   "] }), "utf8");
      expect(runCli(["card", "check", badTagPath], dir).code).not.toBe(0);
      // Reject relative, clock-only, and date-only scheduled_at.
      for (const bad of ["tomorrow", "15:00", "2h", "2027-01-15"]) {
        const badPath = join(dir, "bad.yaml");
        writeFileSync(badPath, stringify({ ...doc, scheduled_at: bad }), "utf8");
        expect(runCli(["card", "check", badPath], dir).code).not.toBe(0);
      }

      // Edit checklist AND mark done in one YAML apply -> spawned card inherits updated checklist with done=false.
      doc.status = "done";
      doc.checklist = [
        { id: step.id, title: "Updated step", done: true },
        { title: "New step", done: true },
      ];
      writeFileSync(yamlPath, stringify(doc), "utf8");
      const applied = runCli(["card", "apply", yamlPath], dir);
      expect(applied.code).toBe(0);
      const match = /Spawned next recurrence #(\d+)/.exec(applied.stdout);
      expect(match?.[1]).toBeDefined();

      withDatabase(dbPath, (verifyDb) => {
        const spawnedRow = verifyDb
          .query<{ id: string }, [number]>("SELECT id FROM nodes WHERE seq_id = ?1")
          .get(Number(match?.[1]));
        expect(spawnedRow).not.toBeNull();
        const spawnedItems = listChecklists(verifyDb, spawnedRow?.id ?? "");
        expect(spawnedItems.map((c) => ({ title: c.title, done: c.done }))).toEqual([
          { title: "Updated step", done: false },
          { title: "New step", done: false },
        ]);

        // Concurrent readonly change reports CardConflictError (not "Read-only fields").
        const other = createNode(verifyDb, {
          area_key: "oss",
          node_type: "task",
          title: "Pub",
          privacy: "public",
        });
        const stale = exportCardYaml(verifyDb, `#${other.seq_id}`).doc;
        updateNode(verifyDb, other.id, { privacy: "private" });
        expect(() => checkCardYaml(verifyDb, stale)).toThrow(CardConflictError);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
