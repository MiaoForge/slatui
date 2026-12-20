import type { AreaConfig } from "../../config/schema.ts";
import { formatCountdown } from "../../core/services/time.ts";
import type { BoardLayoutMode, BoardTaskItem, NodePriority, NodeStatus } from "../../core/types.ts";

export const STATUS_COLUMN_ORDER: readonly NodeStatus[] = [
  "backlog",
  "in_progress",
  "waiting",
  "done",
];

const AREA_STATUS_RANK: Record<NodeStatus, number> = {
  in_progress: 0,
  waiting: 1,
  backlog: 2,
  done: 3,
};

const PRIORITY_RANK: Record<NodePriority, number> = {
  urgent: 0,
  high: 1,
  med: 2,
  low: 3,
};

export interface ProjectStageGroup {
  stageId: string | null;
  stageTitle: string | null;
  stageSortOrder: number | null;
  tasks: BoardTaskItem[];
  doneCount: number;
  totalCount: number;
}

export type AreaDisplayBlock =
  | {
      kind: "card";
      card: BoardTaskItem;
      startRowIndex: number;
    }
  | {
      kind: "project";
      projectId: string;
      projectSlug: string | null;
      projectTitle: string;
      deadlineAt: string | null;
      milestoneLabel: string | null;
      tasksDone: number;
      tasksTotal: number;
      stages: ProjectStageGroup[];
      cards: BoardTaskItem[];
      startRowIndex: number;
    };

export interface BoardColumn {
  key: string;
  label: string;
  short: string;
  color: string;
  cards: BoardTaskItem[];
  blocks?: AreaDisplayBlock[];
  activeCount: number;
  doneCount: number;
  deferredCount: number;
  summary: string;
  footerSummary: string;
}

export interface BuildAreaBoardOptions {
  showDone: boolean;
  deferredByArea: Record<string, number>;
  now?: Date;
}

export interface VisibleColumnWindow {
  startIndex: number;
  endIndex: number;
  hiddenLeft: number;
  hiddenRight: number;
}

export function getBoardLayoutMode(
  width: number,
  wideCols: number,
  mediumCols: number,
): BoardLayoutMode {
  if (width >= wideCols) return "wide";
  if (width >= mediumCols) return "medium";
  return "narrow";
}

export function truncateDisplay(text: string, maxCols: number): string {
  if (maxCols <= 0) {
    return "";
  }
  if (Bun.stringWidth(text) <= maxCols) {
    return text;
  }
  if (maxCols === 1) {
    return "…";
  }

  let out = "";
  let width = 0;
  const limit = maxCols - 1;
  for (const ch of text) {
    const chWidth = Bun.stringWidth(ch);
    if (width + chWidth > limit) {
      break;
    }
    out += ch;
    width += chWidth;
  }
  return `${out}…`;
}

export function compareCardsForArea(a: BoardTaskItem, b: BoardTaskItem): number {
  const statusDiff = AREA_STATUS_RANK[a.status] - AREA_STATUS_RANK[b.status];
  if (statusDiff !== 0) return statusDiff;
  return compareCardsCommon(a, b);
}

export function compareCardsCommon(a: BoardTaskItem, b: BoardTaskItem): number {
  const prioDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (prioDiff !== 0) return prioDiff;

  if (a.due_at && b.due_at) {
    const dueDiff = a.due_at.localeCompare(b.due_at);
    if (dueDiff !== 0) return dueDiff;
  } else if (a.due_at && !b.due_at) {
    return -1;
  } else if (!a.due_at && b.due_at) {
    return 1;
  }

  const orderDiff = a.sort_order - b.sort_order;
  if (orderDiff !== 0) return orderDiff;
  return a.seq_id - b.seq_id;
}

function earliestTimestamp(values: ReadonlyArray<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const val of values) {
    if (!val) continue;
    if (!best || val.localeCompare(best) < 0) {
      best = val;
    }
  }
  return best;
}

export function buildAreaDisplayBlocks(cards: readonly BoardTaskItem[]): AreaDisplayBlock[] {
  const standalone: BoardTaskItem[] = [];
  const byProject = new Map<string, BoardTaskItem[]>();

  for (const card of cards) {
    if (card.project_id === null) {
      standalone.push(card);
    } else {
      const list = byProject.get(card.project_id) ?? [];
      list.push(card);
      byProject.set(card.project_id, list);
    }
  }

  const rawBlocks: AreaDisplayBlock[] = [];

  for (const card of standalone) {
    rawBlocks.push({
      kind: "card",
      card,
      startRowIndex: 0,
    });
  }

  for (const [projectId, projectCards] of byProject.entries()) {
    const first = projectCards[0];
    if (!first) continue;

    const byStage = new Map<string, BoardTaskItem[]>();
    for (const card of projectCards) {
      const key = card.stage_id ?? "__unstaged__";
      const list = byStage.get(key) ?? [];
      list.push(card);
      byStage.set(key, list);
    }

    const stages: ProjectStageGroup[] = Array.from(byStage.entries())
      .map(([key, stageTasks]) => {
        const sortedTasks = [...stageTasks].sort(
          (a, b) => a.sort_order - b.sort_order || a.seq_id - b.seq_id,
        );
        const sample = sortedTasks[0];
        const doneCount = sortedTasks.filter((t) => t.status === "done").length;
        return {
          stageId: key === "__unstaged__" ? null : key,
          stageTitle: key === "__unstaged__" ? null : (sample?.stage_title ?? null),
          stageSortOrder: key === "__unstaged__" ? null : (sample?.stage_sort_order ?? null),
          tasks: sortedTasks,
          doneCount,
          totalCount: sortedTasks.length,
        };
      })
      .sort((a, b) => {
        if (a.stageId === null && b.stageId !== null) return 1;
        if (a.stageId !== null && b.stageId === null) return -1;
        const orderA = a.stageSortOrder ?? Number.MAX_SAFE_INTEGER;
        const orderB = b.stageSortOrder ?? Number.MAX_SAFE_INTEGER;
        if (orderA !== orderB) return orderA - orderB;
        return (a.stageTitle ?? "").localeCompare(b.stageTitle ?? "");
      });

    const orderedCards = stages.flatMap((s) => s.tasks);

    rawBlocks.push({
      kind: "project",
      projectId,
      projectSlug: first.project_slug,
      projectTitle: first.project_title ?? first.project_slug ?? "Project",
      deadlineAt: earliestTimestamp(projectCards.map((c) => c.project_deadline_at)),
      milestoneLabel: first.project_milestone_label,
      tasksDone: first.project_tasks_done,
      tasksTotal: first.project_tasks_total,
      stages,
      cards: orderedCards,
      startRowIndex: 0,
    });
  }

  const blockStats = (block: AreaDisplayBlock) => {
    const items = block.kind === "card" ? [block.card] : block.cards;
    let bestStatus = Number.MAX_SAFE_INTEGER;
    let bestPriority = Number.MAX_SAFE_INTEGER;
    let earliestEffDeadline: string | null = null;
    let earliestSeqId = Number.MAX_SAFE_INTEGER;

    for (const item of items) {
      bestStatus = Math.min(bestStatus, AREA_STATUS_RANK[item.status]);
      bestPriority = Math.min(bestPriority, PRIORITY_RANK[item.priority]);
      earliestSeqId = Math.min(earliestSeqId, item.seq_id);
      const eff = item.due_at ?? item.scheduled_at ?? item.project_deadline_at;
      if (eff && (!earliestEffDeadline || eff.localeCompare(earliestEffDeadline) < 0)) {
        earliestEffDeadline = eff;
      }
    }

    return { bestStatus, bestPriority, earliestEffDeadline, earliestSeqId };
  };

  rawBlocks.sort((a, b) => {
    const sa = blockStats(a);
    const sb = blockStats(b);
    if (sa.bestStatus !== sb.bestStatus) return sa.bestStatus - sb.bestStatus;
    if (sa.bestPriority !== sb.bestPriority) return sa.bestPriority - sb.bestPriority;
    if (sa.earliestEffDeadline && sb.earliestEffDeadline) {
      const diff = sa.earliestEffDeadline.localeCompare(sb.earliestEffDeadline);
      if (diff !== 0) return diff;
    } else if (sa.earliestEffDeadline && !sb.earliestEffDeadline) {
      return -1;
    } else if (!sa.earliestEffDeadline && sb.earliestEffDeadline) {
      return 1;
    }
    return sa.earliestSeqId - sb.earliestSeqId;
  });

  let cursor = 0;
  return rawBlocks.map((block) => {
    const startRowIndex = cursor;
    cursor += block.kind === "card" ? 1 : block.cards.length;
    return { ...block, startRowIndex };
  });
}

function summarizeAreaColumn(activeCards: readonly BoardTaskItem[], now: Date): string {
  let wip = 0;
  let waiting = 0;
  let urgent = 0;
  let earliestTaskDate: string | null = null;
  let earliestProjectDdl: string | null = null;

  for (const card of activeCards) {
    if (card.status === "in_progress") wip += 1;
    if (card.status === "waiting") waiting += 1;
    if (card.priority === "urgent") urgent += 1;
    const taskDate = card.due_at ?? card.scheduled_at;
    if (taskDate && (!earliestTaskDate || taskDate.localeCompare(earliestTaskDate) < 0)) {
      earliestTaskDate = taskDate;
    }
    if (
      card.project_deadline_at &&
      (!earliestProjectDdl || card.project_deadline_at.localeCompare(earliestProjectDdl) < 0)
    ) {
      earliestProjectDdl = card.project_deadline_at;
    }
  }

  const parts: string[] = [];
  if (wip > 0) parts.push(`${wip} WIP`);
  if (waiting > 0) parts.push(`${waiting} WAIT`);
  if (urgent > 0) parts.push(`${urgent} !!`);

  if (earliestProjectDdl && (!earliestTaskDate || earliestProjectDdl < earliestTaskDate)) {
    const cd = formatCountdown(earliestProjectDdl, now);
    if (cd.text) {
      parts.push(`DDL ${cd.text}`);
    }
  } else if (earliestTaskDate) {
    const cd = formatCountdown(earliestTaskDate, now);
    if (cd.text) {
      parts.push(`due ${cd.text}`);
    }
  }

  return parts.length > 0 ? parts.join(" · ") : `${activeCards.length} active`;
}

function buildAreaFooter(doneCount: number, deferredCount: number, showDone: boolean): string {
  const parts: string[] = [];
  if (doneCount > 0) {
    parts.push(showDone ? `✓ Done (${doneCount}) [D] hide` : `✓ Done (${doneCount}) [D]`);
  }
  if (deferredCount > 0) {
    parts.push(`${deferredCount} deferred`);
  }
  return parts.join(" · ");
}

export function buildAreaBoardColumns(
  cards: readonly BoardTaskItem[],
  areas: readonly AreaConfig[],
  options: BuildAreaBoardOptions,
): BoardColumn[] {
  const now = options.now ?? new Date();
  const knownKeys = new Set(areas.map((a) => a.key));
  const extraAreas: AreaConfig[] = [];
  const seenExtra = new Set<string>();

  for (const card of cards) {
    if (!knownKeys.has(card.area_key) && !seenExtra.has(card.area_key)) {
      seenExtra.add(card.area_key);
      extraAreas.push({
        key: card.area_key,
        label: card.area_key,
        short: card.area_key.toUpperCase().slice(0, 4),
        color: "#7f849c",
        default_privacy: "private",
      });
    }
  }

  const allAreas = [...areas, ...extraAreas];
  const byArea = new Map<string, BoardTaskItem[]>();
  for (const area of allAreas) {
    byArea.set(area.key, []);
  }
  for (const card of cards) {
    const list = byArea.get(card.area_key);
    if (list) {
      list.push(card);
    }
  }

  return allAreas.map((area) => {
    const groupCards = byArea.get(area.key) ?? [];
    const activeCards = groupCards
      .filter((card) => card.status !== "done")
      .sort(compareCardsForArea);
    const doneCards = groupCards.filter((card) => card.status === "done").sort(compareCardsCommon);
    const visibleCards = options.showDone ? [...activeCards, ...doneCards] : activeCards;
    const blocks = buildAreaDisplayBlocks(visibleCards);
    const orderedCards = blocks.flatMap((block) =>
      block.kind === "card" ? [block.card] : block.cards,
    );
    const deferredCount = options.deferredByArea[area.key] ?? 0;

    return {
      key: area.key,
      label: area.label,
      short: area.short,
      color: area.color,
      cards: orderedCards,
      blocks,
      activeCount: activeCards.length,
      doneCount: doneCards.length,
      deferredCount,
      summary: summarizeAreaColumn(activeCards, now),
      footerSummary: buildAreaFooter(doneCards.length, deferredCount, options.showDone),
    };
  });
}

const STATUS_COLUMN_CONFIG: Record<NodeStatus, { label: string; short: string; color: string }> = {
  backlog: { label: "Backlog", short: "TODO", color: "#a6adc8" },
  in_progress: { label: "In Progress", short: "WIP", color: "#89b4fa" },
  waiting: { label: "Waiting", short: "WAIT", color: "#f9e2af" },
  done: { label: "Done", short: "DONE", color: "#a6e3a1" },
};

export function buildStatusBoardColumns(cards: readonly BoardTaskItem[]): BoardColumn[] {
  const byStatus = new Map<NodeStatus, BoardTaskItem[]>([
    ["backlog", []],
    ["in_progress", []],
    ["waiting", []],
    ["done", []],
  ]);

  for (const card of cards) {
    byStatus.get(card.status)?.push(card);
  }

  return STATUS_COLUMN_ORDER.map((status) => {
    const groupCards = (byStatus.get(status) ?? []).sort(compareCardsCommon);
    const cfg = STATUS_COLUMN_CONFIG[status];
    return {
      key: status,
      label: cfg.label,
      short: cfg.short,
      color: cfg.color,
      cards: groupCards,
      activeCount: status === "done" ? 0 : groupCards.length,
      doneCount: status === "done" ? groupCards.length : 0,
      deferredCount: 0,
      summary: `${groupCards.length}`,
      footerSummary: "",
    };
  });
}

export function getVisibleColumnWindow(
  totalCols: number,
  focusedCol: number,
  maxVisible: number,
): VisibleColumnWindow {
  if (totalCols <= 0 || maxVisible <= 0) {
    return { startIndex: 0, endIndex: 0, hiddenLeft: 0, hiddenRight: 0 };
  }
  if (totalCols <= maxVisible) {
    return { startIndex: 0, endIndex: totalCols, hiddenLeft: 0, hiddenRight: 0 };
  }

  const clampedFocus = clampSelection(focusedCol, totalCols);
  let startIndex = Math.max(0, clampedFocus - Math.floor(maxVisible / 2));
  if (startIndex + maxVisible > totalCols) {
    startIndex = totalCols - maxVisible;
  }
  const endIndex = startIndex + maxVisible;
  return {
    startIndex,
    endIndex,
    hiddenLeft: startIndex,
    hiddenRight: totalCols - endIndex,
  };
}

export function clampSelection(index: number, length: number): number {
  if (length <= 0) return 0;
  if (index < 0) return 0;
  if (index >= length) return length - 1;
  return index;
}

export function getAdjacentStatus(status: NodeStatus, direction: -1 | 1): NodeStatus {
  const idx = STATUS_COLUMN_ORDER.indexOf(status);
  const nextIdx = clampSelection(idx + direction, STATUS_COLUMN_ORDER.length);
  return STATUS_COLUMN_ORDER[nextIdx] ?? status;
}

export function getNextCycleStatus(status: NodeStatus): NodeStatus {
  const idx = STATUS_COLUMN_ORDER.indexOf(status);
  return STATUS_COLUMN_ORDER[(idx + 1) % STATUS_COLUMN_ORDER.length] ?? "backlog";
}
