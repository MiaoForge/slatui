import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { upsertCatalogEntry } from "../../src/core/repos/conferences.ts";
import { bindProjectToConference } from "../../src/core/repos/milestones.ts";
import { archiveNode, createNode } from "../../src/core/repos/nodes.ts";
import {
  buildMiniProgressBar,
  buildTreeModel,
  flattenTree,
  getTreeLeftAction,
  getTreeRightAction,
} from "../../src/tui/state/tree-model.ts";

describe("tui/state/tree-model", () => {
  test("builds recursive Area -> Project -> Stage -> Task tree including standalone tasks and bound milestones", () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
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
        abstract_at: "2026-11-08T11:59:59.000Z",
        deadline_at: "2026-11-15T11:59:59.000Z",
        rebuttal_at: null,
        decision_at: null,
        is_tbd: false,
        date_text: "",
        place: "",
        link: "",
        raw_hash: "h1",
      });

      const proj = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "sparsegs",
        title: "SparseGS",
      });
      bindProjectToConference(db, proj.id, cvpr.id);

      const stage = createNode(db, {
        node_type: "stage",
        parent_id: proj.id,
        title: "Experiments",
      });
      createNode(db, {
        node_type: "task",
        parent_id: stage.id,
        title: "Baseline",
        status: "done",
      });
      createNode(db, {
        node_type: "task",
        parent_id: stage.id,
        title: "Ablation",
        status: "in_progress",
      });
      createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Renew lease",
        status: "backlog",
        defer_until: "2099-01-01T00:00:00.000Z",
      });

      const roots = buildTreeModel(db, config, { nowIso: "2026-11-01T00:00:00.000Z" });
      expect(roots.map((r) => r.areaKey)).toEqual(["research", "oss", "life"]);

      const resArea = roots[0];
      expect(resArea?.projectCount).toBe(1);
      expect(resArea?.stats).toEqual({ done: 1, total: 2, wip: 1, waiting: 0, deferred: 0 });

      const projItem = resArea?.children[0];
      expect(projItem?.activeSubmission?.venue_label).toBe("CVPR '27");
      expect(projItem?.nextMilestone?.phase).toBe("abstract");
      expect(projItem?.children[0]?.children.map((c) => c.label)).toEqual(["Baseline", "Ablation"]);

      const lifeArea = roots[2];
      expect(lifeArea?.children.map((c) => c.label)).toEqual(["Renew lease"]);
      expect(lifeArea?.stats.deferred).toBe(1);

      // Flatten + collapse/expand + parent/child navigation
      const expandedRows = flattenTree(roots, new Set());
      // research, proj, stage, Baseline, Ablation, oss, life, Renew lease
      expect(expandedRows).toHaveLength(8);
      expect(getTreeLeftAction(expandedRows, 2)).toEqual({ action: "collapse", id: stage.id });
      expect(getTreeRightAction(expandedRows, 1)).toEqual({ action: "focus", index: 2 });

      const collapsedRows = flattenTree(roots, new Set([stage.id]));
      expect(collapsedRows).toHaveLength(6);
      expect(getTreeRightAction(collapsedRows, 2)).toEqual({ action: "expand", id: stage.id });
      expect(getTreeLeftAction(collapsedRows, 2)).toEqual({ action: "focus", index: 1 });

      expect(buildMiniProgressBar(1, 2, 6)).toBe("███░░░");
      expect(buildMiniProgressBar(0, 0, 4)).toBe("░░░░");

      // Archived project's milestone must not leak into Area.nextMilestone
      archiveNode(db, proj.id);
      const afterArchive = buildTreeModel(db, config, { nowIso: "2026-11-01T00:00:00.000Z" });
      expect(afterArchive[0]?.nextMilestone).toBeNull();
      expect(afterArchive[0]?.milestones).toEqual([]);
    } finally {
      db.close();
    }
  });
});
