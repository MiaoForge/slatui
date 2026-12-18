import { describe, expect, test } from "bun:test";
import { openDatabase } from "../../src/core/db.ts";
import { addChecklistItem, getChecklistProgress } from "../../src/core/repos/checklists.ts";
import {
  isConferenceWatched,
  upsertCatalogEntry,
  watchConference,
} from "../../src/core/repos/conferences.ts";
import {
  bindProjectToConference,
  createMilestone,
  listMilestones,
  listProjectSubmissions,
  retargetProjectConference,
  syncBoundMilestonesForCatalog,
  updateMilestone,
} from "../../src/core/repos/milestones.ts";
import { createNode, listBoardTasks } from "../../src/core/repos/nodes.ts";

describe("core/repos/milestones & conference binding", () => {
  test("supports standalone cross-area milestones without a project", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const lease = createMilestone(db, {
        area_key: "life",
        venue: "Apartment Lease",
        phase: "deadline",
        label: "Renew contract",
        deadline_at: "2026-12-21T15:59:59.000Z",
      });
      expect(lease.area_key).toBe("life");
      expect(lease.project_id).toBeNull();
      expect(lease.source).toBe("custom");
      expect(lease.locked).toBe(false);

      const list = listMilestones(db, { areaKey: "life", upcomingOnly: true });
      expect(list.map((m) => m.id)).toEqual([lease.id]);
    } finally {
      db.close();
    }
  });

  test("protects locked milestones during upstream sync and preserves tasks on retarget", () => {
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

      const iccv = upsertCatalogEntry(db, {
        id: "ccfddl:iccv27:main",
        source: "ccfddl",
        conf_key: "ICCV",
        title: "ICCV",
        description: "",
        sub: "CV",
        rank_ccf: "A",
        rank_core: "A*",
        rank_thcpl: null,
        year: 2027,
        edition_id: "iccv27",
        round_key: "main",
        round_label: "",
        timezone: "AoE",
        abstract_at: null,
        deadline_at: "2027-03-08T11:59:59.000Z",
        rebuttal_at: null,
        decision_at: null,
        is_tbd: false,
        date_text: "",
        place: "",
        link: "",
        raw_hash: "h2",
      });

      const project = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "sparsegs",
        title: "SparseGS",
      });
      const task = createNode(db, {
        node_type: "task",
        parent_id: project.id,
        title: "Run ablation",
        kind: "exp",
      });
      addChecklistItem(db, task.id, "Check GPU logs");

      // Pre-configure watch flags; bind/retarget must preserve them
      watchConference(db, "CVPR", { pinned: true, notify_on_change: false });

      // Bind project to CVPR '27
      const bound = bindProjectToConference(db, project.id, cvpr.id);
      expect(isConferenceWatched(db, "CVPR")).toBe(true);
      expect(bound.milestones.map((m) => m.phase)).toEqual(["abstract", "full"]);

      // Calling watchConference again without opts must NOT clobber pinned / notify_on_change
      const refreshedWatch = watchConference(db, "CVPR");
      expect(refreshedWatch.pinned).toBe(true);
      expect(refreshedWatch.notify_on_change).toBe(false);

      // Second bind fails and guides toward retarget
      expect(() => bindProjectToConference(db, project.id, iccv.id)).toThrow(
        "retargetProjectConference",
      );

      // User edits "abstract" milestone -> auto-locked
      const absMs = bound.milestones.find((m) => m.phase === "abstract");
      if (!absMs) throw new Error("expected abstract milestone");
      const lockedAbs = updateMilestone(db, absMs.id, {
        deadline_at: "2026-11-05T11:59:59.000Z",
      });
      expect(lockedAbs.locked).toBe(true);

      // Add a custom milestone to ensure retarget keeps it untouched
      const customMs = createMilestone(db, {
        area_key: "research",
        project_id: project.id,
        venue: "Internal Dry-Run",
        phase: "custom",
        deadline_at: "2026-11-01T11:59:59.000Z",
      });

      // Upstream updates CVPR abstract + full + adds rebuttal
      const updatedCvpr = upsertCatalogEntry(db, {
        ...cvpr,
        abstract_at: "2026-11-10T11:59:59.000Z",
        deadline_at: "2026-11-18T11:59:59.000Z",
        rebuttal_at: "2027-01-20T11:59:59.000Z",
        raw_hash: "h3",
      });
      const syncRes = syncBoundMilestonesForCatalog(db, updatedCvpr);
      expect(syncRes.skippedLocked).toBe(1);
      expect(syncRes.updated).toBe(1);
      expect(syncRes.created).toBe(1);

      const afterSync = listMilestones(db, { projectId: project.id });
      // Locked abstract stays at user override
      expect(afterSync.find((m) => m.id === absMs.id)?.deadline_at).toBe(
        "2026-11-05T11:59:59.000Z",
      );
      // Unlocked full updates cleanly
      expect(afterSync.find((m) => m.phase === "full")?.deadline_at).toBe(
        "2026-11-18T11:59:59.000Z",
      );
      // New rebuttal phase backfilled
      expect(afterSync.find((m) => m.phase === "rebuttal")?.deadline_at).toBe(
        "2027-01-20T11:59:59.000Z",
      );

      // Retarget to ICCV '27
      const retargeted = retargetProjectConference(db, project.id, iccv.id, {
        previousStatus: "withdrawn",
        note: "Need more ablations",
      });
      expect(retargeted.previousSubmission?.status).toBe("withdrawn");
      expect(retargeted.previousSubmission?.is_active).toBe(false);
      // All 3 upcoming CVPR conference milestones (including locked abstract) get skipped
      expect(retargeted.skippedMilestoneCount).toBe(3);
      expect(retargeted.milestones.map((m) => m.venue)).toEqual(["ICCV '27"]);

      // Submission history preserved
      expect(listProjectSubmissions(db, project.id)).toHaveLength(2);
      // Locked old conference milestone is skipped; custom milestone stays upcoming
      const afterRetarget = listMilestones(db, { projectId: project.id });
      expect(afterRetarget.find((m) => m.id === absMs.id)?.status).toBe("skipped");
      expect(afterRetarget.find((m) => m.id === customMs.id)?.status).toBe("upcoming");
      // Project tasks & checklists preserved intact
      expect(listBoardTasks(db, { scopeNodeId: project.id }).map((t) => t.id)).toEqual([task.id]);
      expect(getChecklistProgress(db, task.id)).toEqual({ done: 0, total: 1 });
    } finally {
      db.close();
    }
  });
});
