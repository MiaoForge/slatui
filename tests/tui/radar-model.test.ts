import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import {
  recordConferenceChange,
  setSyncMeta,
  upsertCatalogEntry,
  watchConference,
} from "../../src/core/repos/conferences.ts";
import {
  bindProjectToConference,
  createMilestone,
  updateMilestone,
} from "../../src/core/repos/milestones.ts";
import { archiveNode, createNode } from "../../src/core/repos/nodes.ts";
import { buildRadarModel } from "../../src/tui/state/radar-model.ts";

describe("tui/state/radar-model", () => {
  test("aggregates overdue & multi-stage pipelines, custom milestones, watched confs, and 7d agenda", () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const nowIso = new Date(2026, 11, 19, 10, 0, 0).toISOString();

    try {
      const cvpr = upsertCatalogEntry(db, {
        id: "ccfddl:cvpr27:main",
        source: "ccfddl",
        conf_key: "CVPR",
        title: "CVPR",
        description: "",
        sub: "CV",
        rank_ccf: "A",
        rank_core: "A*",
        rank_thcpl: null,
        year: 2027,
        edition_id: "cvpr27",
        round_key: "main",
        round_label: "",
        timezone: "AoE",
        abstract_at: "2026-12-15T11:59:59.000Z",
        deadline_at: "2026-12-25T11:59:59.000Z",
        rebuttal_at: "2027-02-01T11:59:59.000Z",
        decision_at: null,
        is_tbd: false,
        date_text: "",
        place: "",
        link: "https://cvpr.thecvf.com",
        raw_hash: "h1",
      });
      upsertCatalogEntry(db, {
        id: "ccfddl:neurips27:main",
        source: "ccfddl",
        conf_key: "NeurIPS",
        title: "NeurIPS",
        description: "",
        sub: "AI",
        rank_ccf: "A",
        rank_core: "A*",
        rank_thcpl: null,
        year: 2027,
        edition_id: "neurips27",
        round_key: "main",
        round_label: "",
        timezone: "AoE",
        abstract_at: null,
        deadline_at: null,
        rebuttal_at: null,
        decision_at: null,
        is_tbd: true,
        date_text: "",
        place: "",
        link: "",
        raw_hash: "h2",
      });

      watchConference(db, "NEURIPS");
      recordConferenceChange(db, {
        conf_key: "CVPR",
        catalog_id: cvpr.id,
        change_type: "DEADLINE_MOVED",
        summary: "CVPR 2027: deadline moved +3d",
      });
      setSyncMeta(db, "ccfddl_last_sync_at", nowIso);

      const proj = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "paper1",
        title: "Paper 1",
      });
      createNode(db, {
        node_type: "task",
        parent_id: proj.id,
        title: "Run exp",
        status: "in_progress",
      });
      const bound = bindProjectToConference(db, proj.id, cvpr.id);
      const absMs = bound.milestones.find((m) => m.phase === "abstract");
      const fullMs = bound.milestones.find((m) => m.phase === "full");
      if (absMs) updateMilestone(db, absMs.id, { status: "done" });
      if (fullMs) updateMilestone(db, fullMs.id, { locked: true });

      // Overdue standalone Life milestone (must still appear!)
      createMilestone(db, {
        area_key: "life",
        venue: "Apartment Lease",
        phase: "deadline",
        label: "Renew contract",
        deadline_at: "2026-12-18T12:00:00.000Z",
      });

      // Agenda entries: overdue, today, next 7d defer, and outside window
      createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Overdue PR review",
        due_at: new Date(2026, 11, 18, 18, 0, 0).toISOString(),
      });
      createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Lab meeting",
        scheduled_at: new Date(2026, 11, 19, 14, 0, 0).toISOString(),
        recurrence: "weekly",
      });
      createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Ping landlord",
        defer_until: new Date(2026, 11, 22, 8, 0, 0).toISOString(),
      });
      createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Far future task",
        due_at: new Date(2027, 1, 1, 8, 0, 0).toISOString(),
      });

      const radar = buildRadarModel(db, config, { nowIso });
      expect(radar.lastSyncAt).toBe(nowIso);

      // Overdue Life milestone comes first, then CVPR '27 pipeline
      expect(radar.milestones).toHaveLength(2);
      expect(radar.milestones[0]?.title).toBe("Apartment Lease");
      expect(radar.milestones[0]?.countdown.urgency).toBe("overdue");

      const cvprRow = radar.milestones[1];
      expect(cvprRow?.kind).toBe("pipeline");
      expect(cvprRow?.title).toBe("CVPR '27");
      expect(cvprRow?.pipelineSummary).toContain("Abstract ✓");
      expect(cvprRow?.pipelineSummary).toContain("Full");
      expect(cvprRow?.pipelineSummary).toContain("Rebuttal");
      expect(cvprRow?.anyLocked).toBe(true);
      expect(cvprRow?.remainingTasks).toBe(1);

      // Watched conferences include CVPR (with bound + change) and NEURIPS (TBD)
      const watchedCvpr = radar.watched.find((w) => w.watch.conf_key === "CVPR");
      const watchedNeurips = radar.watched.find((w) => w.watch.conf_key === "NEURIPS");
      expect(watchedCvpr?.bound_project_slugs).toEqual(["@paper1"]);
      expect(watchedCvpr?.unacknowledged_changes).toBe(1);
      expect(watchedNeurips?.catalog?.is_tbd).toBe(true);

      // Agenda includes overdue, today (+weekly), and defer within 7d; excludes far future
      expect(radar.agenda.map((a) => [a.task.title, a.bucket, a.reason])).toEqual([
        ["Overdue PR review", "OVERDUE", "due"],
        ["Lab meeting", "TODAY", "scheduled"],
        ["Ping landlord", "NEXT 7D", "defer"],
      ]);

      // Archived project milestones must be excluded from Radar
      const archivedProj = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "oldpaper",
        title: "Old Paper",
      });
      createMilestone(db, {
        area_key: "research",
        project_id: archivedProj.id,
        venue: "ARCHIVED '26",
        phase: "deadline",
        deadline_at: "2026-12-20T00:00:00.000Z",
      });
      archiveNode(db, archivedProj.id);
      const afterArchive = buildRadarModel(db, config, { nowIso });
      expect(afterArchive.milestones.some((m) => m.title === "ARCHIVED '26")).toBe(false);

      // Multi-stage pipeline: primaryPhaseLabel reflects earliest upcoming phase (Full)
      expect(cvprRow?.primaryPhaseLabel).toBe("Full");
    } finally {
      db.close();
    }
  });
});
