import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { addChecklistItem, toggleChecklistItem } from "../../src/core/repos/checklists.ts";
import { upsertCatalogEntry } from "../../src/core/repos/conferences.ts";
import { bindProjectToConference, createMilestone } from "../../src/core/repos/milestones.ts";
import { createNode, moveNodeStatus, undoLastActivity } from "../../src/core/repos/nodes.ts";
import { buildExportSnapshot, formatExportMarkdown } from "../../src/core/services/export.ts";
import {
  buildReport,
  formatReportMarkdown,
  parseSinceWindow,
} from "../../src/core/services/report.ts";

describe("core/services/report & export", () => {
  test("parseSinceWindow subtracts duration backwards from now", () => {
    const now = new Date("2026-12-19T12:00:00.000Z");
    expect(parseSinceWindow("7d", now)).toBe("2026-12-12T12:00:00.000Z");
    expect(parseSinceWindow("24h", now)).toBe("2026-12-18T12:00:00.000Z");
    expect(parseSinceWindow("2w", now)).toBe("2026-12-05T12:00:00.000Z");
    expect(() => parseSinceWindow("bogus", now)).toThrow();
  });

  test("report strictly isolates areas and excludes undone completions", () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const proj = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "cvpr27",
        title: "CVPR 27",
      });
      const resDone = createNode(db, {
        node_type: "task",
        parent_id: proj.id,
        title: "Baseline eval",
        kind: "exp",
      });
      moveNodeStatus(db, resDone.id, "done");

      // Directly created as done (action = "create", no "done" activity log) must still appear
      createNode(db, {
        node_type: "task",
        parent_id: proj.id,
        title: "Direct done task",
        kind: "paper",
        status: "done",
      });

      const resUndone = createNode(db, {
        node_type: "task",
        parent_id: proj.id,
        title: "Reverted task",
        kind: "paper",
      });
      moveNodeStatus(db, resUndone.id, "done");
      undoLastActivity(db);

      const resWip = createNode(db, {
        node_type: "task",
        parent_id: proj.id,
        title: "Ablations",
        kind: "exp",
        status: "in_progress",
        due_at: new Date(2026, 11, 25, 18, 0, 0).toISOString(),
        scheduled_at: new Date(2026, 11, 21, 15, 0, 0).toISOString(),
      });
      const item = addChecklistItem(db, resWip.id, "Seed 0");
      toggleChecklistItem(db, item.id);

      createNode(db, {
        node_type: "task",
        parent_id: proj.id,
        title: "Wait GPU",
        status: "waiting",
        blocker_note: "Queue full",
      });

      // Life & OSS records that must NEVER leak into --area research
      const lifeTask = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Pay rent",
      });
      moveNodeStatus(db, lifeTask.id, "done");
      createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Merge LLVM PR",
        status: "in_progress",
      });
      createMilestone(db, {
        area_key: "research",
        project_id: proj.id,
        venue: "CVPR '27",
        phase: "full",
        deadline_at: "2026-12-25T11:59:59.000Z",
      });

      const report = buildReport(db, config, { since: "7d", areaKey: "research" });
      expect(report.completed.map((t) => t.title).sort()).toEqual([
        "Baseline eval",
        "Direct done task",
      ]);
      expect(report.in_progress.map((t) => t.title)).toEqual(["Ablations"]);
      expect(report.in_progress[0]?.checklist_done).toBe(1);
      expect(report.waiting.map((t) => t.title)).toEqual(["Wait GPU"]);

      const md = formatReportMarkdown(report, config);
      expect(md).toContain("Baseline eval");
      expect(md).toContain("Queue full");
      expect(md).toContain("at: 2026-12-21 15:00");
      expect(md).toContain("due: 2026-12-25");
      expect(md).not.toContain("Pay rent");
      expect(md).not.toContain("Merge LLVM PR");
      expect(md).not.toContain("Reverted task");

      // Local date window uses local calendar date instead of UTC .slice(0, 10)
      const localNow = new Date(2026, 11, 19, 1, 30, 0);
      const localReport = buildReport(db, config, {
        since: "7d",
        nowIso: localNow.toISOString(),
      });
      const localMd = formatReportMarkdown(localReport, config);
      expect(localMd).toContain("`2026-12-12` to `2026-12-19`");
    } finally {
      db.close();
    }
  });

  test("export builds complete JSON and Markdown snapshots", () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const task = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Fix CLI bug",
        kind: "pr",
        external_ref: "MiaoForge/slatui#1",
      });
      addChecklistItem(db, task.id, "Add regression test");
      createMilestone(db, {
        area_key: "oss",
        venue: "slatui v0.1",
        phase: "release",
        deadline_at: "2027-01-08T00:00:00.000Z",
      });

      const snap = buildExportSnapshot(db, config, { areaKey: "oss" });
      expect(snap.schema_version).toBe(1);
      expect(snap.areas.map((a) => a.key)).toEqual(["oss"]);
      expect(snap.nodes).toHaveLength(1);
      expect(snap.nodes[0]?.checklists).toHaveLength(1);
      expect(snap.milestones).toHaveLength(1);

      const md = formatExportMarkdown(snap);
      expect(md).toContain("Fix CLI bug");
      expect(md).toContain("Add regression test");
      expect(md).toContain("slatui v0.1");

      // Exporting --area oss must NOT leak private research project slugs in watched_conferences
      const secretProj = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "secret-paper",
        title: "Secret Paper",
        privacy: "private",
      });
      const cat = upsertCatalogEntry(db, {
        id: "ccfddl:cvpr27:main",
        source: "ccfddl",
        conf_key: "CVPR",
        title: "CVPR",
        description: "",
        sub: "CV",
        rank_ccf: "A",
        rank_core: null,
        rank_thcpl: null,
        year: 2027,
        edition_id: "cvpr27",
        round_key: "main",
        round_label: "",
        timezone: "AoE",
        abstract_at: null,
        deadline_at: "2027-11-15T11:59:59.000Z",
        rebuttal_at: null,
        decision_at: null,
        is_tbd: false,
        date_text: "",
        place: "",
        link: "",
        raw_hash: "h1",
      });
      bindProjectToConference(db, secretProj.id, cat.id);

      const ossSnap = buildExportSnapshot(db, config, { areaKey: "oss" });
      const cvprEntry = ossSnap.watched_conferences.find((w) => w.watch.conf_key === "CVPR");
      expect(cvprEntry?.bound_project_slugs).toEqual([]);
      expect(JSON.stringify(ossSnap)).not.toContain("@secret-paper");
    } finally {
      db.close();
    }
  });
});
