import { describe, expect, test } from "bun:test";
import { openDatabase } from "../../src/core/db.ts";
import {
  addChecklistItem,
  deleteChecklistItem,
  getChecklistProgress,
  toggleChecklistItem,
} from "../../src/core/repos/checklists.ts";
import {
  addDependency,
  countUnresolvedBlockers,
  DependencyCycleError,
} from "../../src/core/repos/deps.ts";
import {
  archiveDoneTasks,
  archiveNode,
  countDeferredTasks,
  createNode,
  getAncestors,
  getNextUpcomingDeadlineSummary,
  getNodeById,
  listBoardTasks,
  moveNodeStatus,
  resolveNodeRef,
  resolveProjectRef,
  undoLastActivity,
  updateNode,
} from "../../src/core/repos/nodes.ts";

describe("core/repos/nodes", () => {
  test("enforces hierarchy invariants and inherits area_key from parent", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const project = createNode(db, {
        area_key: "oss",
        node_type: "project",
        slug: "llvm",
        title: "LLVM Upstream",
        privacy: "public",
      });

      expect(() =>
        createNode(db, {
          node_type: "project",
          parent_id: project.id,
          title: "Nested project",
        }),
      ).toThrow("cannot have a parent_id");

      const stage = createNode(db, {
        area_key: "research", // should be overridden by parent's area_key
        node_type: "stage",
        parent_id: project.id,
        title: "Lexer fixes",
      });
      expect(stage.area_key).toBe("oss");

      const task = createNode(db, {
        node_type: "task",
        parent_id: stage.id,
        title: "Address PR review",
        kind: "pr",
        external_ref: "llvm/llvm-project#91240",
      });
      expect(task.area_key).toBe("oss");

      expect(() =>
        createNode(db, {
          node_type: "task",
          parent_id: task.id,
          title: "Illegal subtask",
        }),
      ).toThrow("cannot be used as a parent");

      expect(getAncestors(db, task.id).map((n) => n.id)).toEqual([project.id, stage.id]);

      // Updating project area cascades to descendants
      updateNode(db, project.id, { area_key: "research" });
      expect(getNodeById(db, stage.id)?.area_key).toBe("research");
      expect(getNodeById(db, task.id)?.area_key).toBe("research");

      // Undoing project area update cascades back to descendants
      const undone = undoLastActivity(db);
      expect(undone?.action).toBe("update");
      expect(getNodeById(db, project.id)?.area_key).toBe("oss");
      expect(getNodeById(db, stage.id)?.area_key).toBe("oss");
      expect(getNodeById(db, task.id)?.area_key).toBe("oss");
    } finally {
      db.close();
    }
  });

  test("board returns only tasks with batched project, stage, checklist, and blocker counts", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const project = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "cvpr27",
        title: "CVPR 27",
      });
      const stage = createNode(db, {
        node_type: "stage",
        parent_id: project.id,
        title: "Experiments",
      });
      const blocker = createNode(db, {
        node_type: "task",
        parent_id: stage.id,
        title: "Run baseline",
        kind: "exp",
      });
      const mainTask = createNode(db, {
        node_type: "task",
        parent_id: stage.id,
        title: "Write ablation table",
        kind: "paper",
      });

      const c1 = addChecklistItem(db, mainTask.id, "Collect PSNR");
      const c2 = addChecklistItem(db, mainTask.id, "Generate LaTeX table");
      toggleChecklistItem(db, c1.id);
      expect(getChecklistProgress(db, mainTask.id)).toEqual({ done: 1, total: 2 });

      addDependency(db, mainTask.id, blocker.id);
      expect(countUnresolvedBlockers(db, mainTask.id)).toBe(1);

      const board = listBoardTasks(db, { scopeNodeId: project.id });
      expect(board.every((item) => item.node_type === "task")).toBe(true);
      expect(board).toHaveLength(2);

      const row = board.find((item) => item.id === mainTask.id);
      expect(row?.project_slug).toBe("cvpr27");
      expect(row?.stage_title).toBe("Experiments");
      expect(row?.checklist_done).toBe(1);
      expect(row?.checklist_total).toBe(2);
      expect(row?.blocker_count).toBe(1);

      moveNodeStatus(db, blocker.id, "done");
      expect(countUnresolvedBlockers(db, mainTask.id)).toBe(0);

      deleteChecklistItem(db, c2.id);
      expect(getChecklistProgress(db, mainTask.id)).toEqual({ done: 1, total: 1 });
    } finally {
      db.close();
    }
  });

  test("detects self-loops and indirect dependency cycles", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const a = createNode(db, { node_type: "task", title: "A" });
      const b = createNode(db, { node_type: "task", title: "B" });
      const c = createNode(db, { node_type: "task", title: "C" });

      expect(() => addDependency(db, a.id, a.id)).toThrow(DependencyCycleError);

      addDependency(db, a.id, b.id);
      addDependency(db, b.id, c.id);
      expect(() => addDependency(db, c.id, a.id)).toThrow(DependencyCycleError);
    } finally {
      db.close();
    }
  });

  test("filters deferred tasks until defer_until arrives", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const task = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Ping collaborator",
        defer_until: "2026-12-22T00:00:00.000Z",
      });

      const before = "2026-12-19T00:00:00.000Z";
      const after = "2026-12-22T00:00:00.000Z";

      expect(listBoardTasks(db, { nowIso: before })).toHaveLength(0);
      expect(countDeferredTasks(db, { areaKey: "life", nowIso: before })).toBe(1);
      expect(
        listBoardTasks(db, { nowIso: before, includeDeferred: true }).map((t) => t.id),
      ).toEqual([task.id]);

      expect(listBoardTasks(db, { nowIso: after }).map((t) => t.id)).toEqual([task.id]);
      expect(countDeferredTasks(db, { areaKey: "life", nowIso: after })).toBe(0);

      // Completing a deferred task early keeps it visible on Board and out of deferred count
      moveNodeStatus(db, task.id, "done");
      expect(listBoardTasks(db, { nowIso: before }).map((t) => t.id)).toEqual([task.id]);
      expect(countDeferredTasks(db, { areaKey: "life", nowIso: before })).toBe(0);
    } finally {
      db.close();
    }
  });

  test("rolls recurring tasks on done and undoes done including spawned task cleanup", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const rent = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Pay utilities",
        kind: "finance",
        due_at: "2026-01-31T10:00:00.000Z",
        recurrence: "monthly",
      });
      const step = addChecklistItem(db, rent.id, "Check meter reading");
      toggleChecklistItem(db, step.id);

      const { node: doneRent, spawnedNode } = moveNodeStatus(db, rent.id, "done");
      expect(doneRent.status).toBe("done");
      expect(spawnedNode).not.toBeNull();
      expect(spawnedNode?.status).toBe("backlog");
      expect(spawnedNode?.due_at).toBe("2026-02-28T10:00:00.000Z");
      expect(getChecklistProgress(db, spawnedNode?.id ?? "")).toEqual({ done: 0, total: 1 });

      // Undo removes spawned task and restores original status
      const undone = undoLastActivity(db);
      expect(undone?.action).toBe("done");
      expect(getNodeById(db, rent.id)?.status).toBe("backlog");
      expect(getNodeById(db, spawnedNode?.id ?? "")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("supports undo across create, update, move, archive, and archive_bulk", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const task = createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Draft intro",
      });
      updateNode(db, task.id, { title: "Draft introduction" });
      expect(getNodeById(db, task.id)?.title).toBe("Draft introduction");
      undoLastActivity(db);
      expect(getNodeById(db, task.id)?.title).toBe("Draft intro");

      moveNodeStatus(db, task.id, "waiting", { blocker_note: "GPU queue" });
      expect(getNodeById(db, task.id)?.status).toBe("waiting");
      expect(getNodeById(db, task.id)?.blocker_note).toBe("GPU queue");
      undoLastActivity(db);
      expect(getNodeById(db, task.id)?.status).toBe("backlog");
      expect(getNodeById(db, task.id)?.blocker_note).toBeNull();

      archiveNode(db, task.id);
      expect(getNodeById(db, task.id)?.archived_at).not.toBeNull();
      undoLastActivity(db);
      expect(getNodeById(db, task.id)?.archived_at).toBeNull();

      moveNodeStatus(db, task.id, "done");
      const bulk = archiveDoneTasks(db, { areaKey: "research" });
      expect(bulk.archivedCount).toBe(1);
      expect(getNodeById(db, task.id)?.archived_at).not.toBeNull();
      undoLastActivity(db);
      expect(getNodeById(db, task.id)?.archived_at).toBeNull();
      undoLastActivity(db); // undo done
      undoLastActivity(db); // undo create
      expect(getNodeById(db, task.id)).toBeNull();
      expect(undoLastActivity(db)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("summarizes earliest upcoming deadline across milestones and task due_at", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const proj = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "cvpr27",
        title: "CVPR 27",
      });
      createNode(db, {
        node_type: "task",
        parent_id: proj.id,
        title: "Finish eval",
        due_at: "2026-12-28T12:00:00.000Z",
      });

      const dueSummary = getNextUpcomingDeadlineSummary(db);
      expect(dueSummary?.source).toBe("node_due");
      expect(dueSummary?.label).toBe("Finish eval");

      db.prepare(
        `INSERT INTO milestones (id, area_key, project_id, venue, phase, label, deadline_at, timezone, source, locked, status, created_at, updated_at)
         VALUES ('ms-1', 'research', ?1, 'CVPR ''27', 'full', 'Full Paper', '2026-12-25T11:59:59.000Z', 'AoE', 'conference', 0, 'upcoming', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')`,
      ).run(proj.id);

      const msSummary = getNextUpcomingDeadlineSummary(db);
      expect(msSummary?.source).toBe("milestone");
      expect(msSummary?.label).toBe("CVPR '27 Full Paper");
      expect(msSummary?.remaining_tasks).toBe(1);
    } finally {
      db.close();
    }
  });

  test("listBoardTasks populates project milestone deadline, task progress counts, and stage_sort_order", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const proj = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "icml-2027",
        title: "ICML 2027",
      });
      const stageExp = createNode(db, {
        node_type: "stage",
        parent_id: proj.id,
        title: "实验阶段",
        sort_order: 10,
      });
      const stageWrite = createNode(db, {
        node_type: "stage",
        parent_id: proj.id,
        title: "写作阶段",
        sort_order: 20,
      });
      createNode(db, {
        node_type: "task",
        parent_id: stageExp.id,
        title: "完成消融实验",
        kind: "exp",
        status: "done",
      });
      createNode(db, {
        node_type: "task",
        parent_id: stageWrite.id,
        title: "完善 Method 章节",
        kind: "paper",
        status: "backlog",
      });
      db.prepare(
        `INSERT INTO milestones (id, area_key, project_id, venue, phase, label, deadline_at, timezone, source, locked, status, created_at, updated_at)
         VALUES
           ('ms-early', 'research', ?1, 'ICML 2027', 'full', 'Full Paper', '2027-01-28T15:59:59.000Z', 'AoE', 'conference', 0, 'upcoming', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z'),
           ('ms-late', 'research', ?1, 'ICML 2027', 'rebuttal', 'Rebuttal', '2027-03-20T15:59:59.000Z', 'AoE', 'conference', 0, 'upcoming', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')`,
      ).run(proj.id);

      const backlogOnly = listBoardTasks(db, { status: "backlog" });
      expect(backlogOnly).toHaveLength(1);
      expect(backlogOnly[0]?.stage_sort_order).toBe(20);
      expect(backlogOnly[0]?.project_deadline_at).toBe("2027-01-28T15:59:59.000Z");
      expect(backlogOnly[0]?.project_milestone_label).toBe("ICML 2027");
      expect(backlogOnly[0]?.project_tasks_done).toBe(1);
      expect(backlogOnly[0]?.project_tasks_total).toBe(2);

      const allTasks = listBoardTasks(db);
      const expTask = allTasks.find((t) => t.title === "完成消融实验");
      expect(expTask?.stage_sort_order).toBe(10);
      expect(expTask?.project_tasks_done).toBe(1);
      expect(expTask?.project_tasks_total).toBe(2);
    } finally {
      db.close();
    }
  });

  test("resolveNodeRef and resolveProjectRef strip leading @ on slugs", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const proj = createNode(db, {
        area_key: "oss",
        node_type: "project",
        slug: "slatui",
        title: "Slatui",
      });
      expect(resolveNodeRef(db, "@slatui")?.id).toBe(proj.id);
      expect(resolveNodeRef(db, "slatui")?.id).toBe(proj.id);
      expect(resolveProjectRef(db, "@slatui")?.id).toBe(proj.id);
      expect(resolveNodeRef(db, "@nonexistent")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("archiveNode soft-archives project subtree and undo restores only newly archived descendants", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const proj = createNode(db, {
        area_key: "research",
        node_type: "project",
        slug: "sub-proj",
        title: "Subtree Project",
      });
      const stage = createNode(db, {
        node_type: "stage",
        parent_id: proj.id,
        title: "Experiments",
      });
      const activeTask = createNode(db, {
        node_type: "task",
        parent_id: stage.id,
        title: "Active child",
      });
      const alreadyArchived = createNode(db, {
        node_type: "task",
        parent_id: stage.id,
        title: "Previously archived child",
      });
      archiveNode(db, alreadyArchived.id);
      const prevArchivedAt = getNodeById(db, alreadyArchived.id)?.archived_at;
      expect(prevArchivedAt).not.toBeNull();

      archiveNode(db, proj.id);
      expect(getNodeById(db, proj.id)?.archived_at).not.toBeNull();
      expect(getNodeById(db, stage.id)?.archived_at).not.toBeNull();
      expect(getNodeById(db, activeTask.id)?.archived_at).not.toBeNull();
      expect(listBoardTasks(db)).toHaveLength(0);

      const undone = undoLastActivity(db);
      expect(undone?.action).toBe("archive");
      expect(getNodeById(db, proj.id)?.archived_at).toBeNull();
      expect(getNodeById(db, stage.id)?.archived_at).toBeNull();
      expect(getNodeById(db, activeTask.id)?.archived_at).toBeNull();
      // Pre-archived child stays archived
      expect(getNodeById(db, alreadyArchived.id)?.archived_at).toBe(prevArchivedAt);
    } finally {
      db.close();
    }
  });
});
