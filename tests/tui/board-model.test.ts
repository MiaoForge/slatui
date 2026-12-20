import { describe, expect, test } from "bun:test";
import { DEFAULT_AREAS } from "../../src/config/schema.ts";
import type { BoardTaskItem } from "../../src/core/types.ts";
import {
  buildAreaBoardColumns,
  buildAreaDisplayBlocks,
  buildStatusBoardColumns,
  clampSelection,
  getAdjacentStatus,
  getBoardLayoutMode,
  getNextCycleStatus,
  getVisibleColumnWindow,
  truncateDisplay,
} from "../../src/tui/state/board-model.ts";

function makeCard(overrides: Partial<BoardTaskItem> = {}): BoardTaskItem {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    seq_id: overrides.seq_id ?? 1,
    area_key: overrides.area_key ?? "research",
    parent_id: overrides.parent_id ?? null,
    node_type: "task",
    slug: null,
    title: overrides.title ?? "Task",
    notes: "",
    kind: overrides.kind ?? "exp",
    status: overrides.status ?? "backlog",
    priority: overrides.priority ?? "med",
    privacy: "private",
    external_ref: null,
    blocker_note: null,
    waiting_since: null,
    defer_until: null,
    due_at: overrides.due_at ?? null,
    scheduled_at: null,
    recurrence: null,
    tags: [],
    links: [],
    sort_order: overrides.sort_order ?? 100,
    started_at: null,
    completed_at: null,
    archived_at: null,
    created_at: "2026-12-19T00:00:00.000Z",
    updated_at: "2026-12-19T00:00:00.000Z",
    project_id: overrides.project_id ?? null,
    project_slug: overrides.project_slug ?? null,
    project_title: overrides.project_title ?? null,
    stage_id: overrides.stage_id ?? null,
    stage_title: overrides.stage_title ?? null,
    stage_sort_order: overrides.stage_sort_order ?? null,
    project_deadline_at: overrides.project_deadline_at ?? null,
    project_milestone_label: overrides.project_milestone_label ?? null,
    project_tasks_done: overrides.project_tasks_done ?? 0,
    project_tasks_total: overrides.project_tasks_total ?? 0,
    checklist_done: overrides.checklist_done ?? 0,
    checklist_total: overrides.checklist_total ?? 0,
    blocker_count: overrides.blocker_count ?? 0,
  };
}

describe("tui/state/board-model", () => {
  test("computes responsive breakpoints", () => {
    expect(getBoardLayoutMode(140, 130, 90)).toBe("wide");
    expect(getBoardLayoutMode(130, 130, 90)).toBe("wide");
    expect(getBoardLayoutMode(129, 130, 90)).toBe("medium");
    expect(getBoardLayoutMode(90, 130, 90)).toBe("medium");
    expect(getBoardLayoutMode(89, 130, 90)).toBe("narrow");
  });

  test("truncates CJK and ASCII strings by terminal display width", () => {
    expect(truncateDisplay("hello", 10)).toBe("hello");
    expect(truncateDisplay("hello world", 6)).toBe("hello…");
    // Each CJK char has width 2: "补消"(4) + "…"(1) = 5 <= 6
    const cjk = truncateDisplay("补消融实验图表", 6);
    expect(Bun.stringWidth(cjk)).toBeLessThanOrEqual(6);
    expect(cjk.endsWith("…")).toBe(true);
    expect(truncateDisplay("abc", 0)).toBe("");
  });

  test("groups and sorts Area columns with fallback extra area, done folding, and deferred counts", () => {
    const now = new Date("2026-12-19T00:00:00.000Z");
    const cards: BoardTaskItem[] = [
      makeCard({
        seq_id: 1,
        area_key: "research",
        status: "backlog",
        priority: "low",
        title: "Todo low",
      }),
      makeCard({
        seq_id: 2,
        area_key: "research",
        status: "waiting",
        priority: "med",
        title: "Wait",
      }),
      makeCard({
        seq_id: 3,
        area_key: "research",
        status: "in_progress",
        priority: "high",
        title: "WIP high",
        due_at: "2026-12-21T00:00:00.000Z",
      }),
      makeCard({ seq_id: 4, area_key: "research", status: "done", title: "Finished" }),
      makeCard({
        seq_id: 5,
        area_key: "research",
        status: "in_progress",
        priority: "urgent",
        title: "WIP urgent",
      }),
      makeCard({ seq_id: 6, area_key: "custom", status: "backlog", title: "Extra area" }),
    ];

    const collapsed = buildAreaBoardColumns(cards, DEFAULT_AREAS, {
      showDone: false,
      deferredByArea: { research: 2 },
      now,
    });

    expect(collapsed.map((c) => c.key)).toEqual(["research", "oss", "life", "custom"]);
    const res = collapsed[0];
    expect(res?.cards.map((c) => c.seq_id)).toEqual([5, 3, 2, 1]);
    expect(res?.doneCount).toBe(1);
    expect(res?.deferredCount).toBe(2);

    const projectCards: BoardTaskItem[] = [
      makeCard({
        seq_id: 10,
        project_id: "p1",
        project_slug: "icml-2027",
        project_title: "ICML 2027",
        stage_id: "s2",
        stage_title: "写作阶段",
        stage_sort_order: 20,
        project_deadline_at: "2027-01-28T15:59:59.000Z",
        project_milestone_label: "ICML 2027",
        project_tasks_done: 1,
        project_tasks_total: 3,
      }),
      makeCard({
        seq_id: 11,
        project_id: "p1",
        project_slug: "icml-2027",
        project_title: "ICML 2027",
        stage_id: "s1",
        stage_title: "实验阶段",
        stage_sort_order: 10,
        project_deadline_at: "2027-01-28T15:59:59.000Z",
        project_milestone_label: "ICML 2027",
        project_tasks_done: 1,
        project_tasks_total: 3,
      }),
    ];
    const blocks = buildAreaDisplayBlocks(projectCards);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe("project");
    if (blocks[0]?.kind === "project") {
      expect(blocks[0].stages.map((s) => s.stageTitle)).toEqual(["实验阶段", "写作阶段"]);
      expect(blocks[0].cards.map((c) => c.seq_id)).toEqual([11, 10]);
      expect(blocks[0].startRowIndex).toBe(0);
    }
    const projCols = buildAreaBoardColumns(projectCards, DEFAULT_AREAS, {
      showDone: false,
      deferredByArea: {},
      now,
    });
    expect(projCols[0]?.summary).toBe("DDL 41d");
    expect(res?.summary).toContain("2 WIP");
    expect(res?.summary).toContain("1 WAIT");
    expect(res?.summary).toContain("due 2d");
    expect(res?.footerSummary).toContain("✓ Done (1) [D]");
    expect(res?.footerSummary).toContain("2 deferred");

    const expanded = buildAreaBoardColumns(cards, DEFAULT_AREAS, {
      showDone: true,
      deferredByArea: {},
      now,
    });
    expect(expanded[0]?.cards.map((c) => c.seq_id)).toEqual([5, 3, 2, 1, 4]);
  });

  test("groups Status columns and handles medium sliding window and status transitions", () => {
    const cards: BoardTaskItem[] = [
      makeCard({ seq_id: 1, status: "done", priority: "med" }),
      makeCard({ seq_id: 2, status: "backlog", priority: "urgent" }),
      makeCard({ seq_id: 3, status: "backlog", priority: "low" }),
      makeCard({ seq_id: 4, status: "in_progress", priority: "high" }),
    ];

    const cols = buildStatusBoardColumns(cards);
    expect(cols.map((c) => c.key)).toEqual(["backlog", "in_progress", "waiting", "done"]);
    expect(cols[0]?.cards.map((c) => c.seq_id)).toEqual([2, 3]);
    expect(cols[1]?.cards.map((c) => c.seq_id)).toEqual([4]);
    expect(cols[3]?.cards.map((c) => c.seq_id)).toEqual([1]);

    expect(getVisibleColumnWindow(4, 0, 3)).toEqual({
      startIndex: 0,
      endIndex: 3,
      hiddenLeft: 0,
      hiddenRight: 1,
    });
    expect(getVisibleColumnWindow(4, 3, 3)).toEqual({
      startIndex: 1,
      endIndex: 4,
      hiddenLeft: 1,
      hiddenRight: 0,
    });

    expect(clampSelection(-2, 3)).toBe(0);
    expect(clampSelection(9, 3)).toBe(2);
    expect(getAdjacentStatus("backlog", -1)).toBe("backlog");
    expect(getAdjacentStatus("backlog", 1)).toBe("in_progress");
    expect(getNextCycleStatus("backlog")).toBe("in_progress");
    expect(getNextCycleStatus("done")).toBe("backlog");
  });
});
