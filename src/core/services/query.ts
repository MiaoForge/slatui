import type { Database } from "bun:sqlite";
import { stripVTControlCharacters } from "node:util";
import { listBoardTasks, resolveProjectRef } from "../repos/nodes.ts";
import type {
  BoardTaskItem,
  NodePriority,
  NodeRecord,
  NodeStatus,
  RecurrenceRule,
} from "../types.ts";
import { parseTimeInput } from "./time.ts";

export type QueryResultMode = "count" | "ids" | "count_ids" | "id_title" | "list" | "id_time";
export type QueryTimeField = "due" | "scheduled" | "defer";
export type QuerySort = "priority" | "priority_due" | "due" | "scheduled" | "newest";
export const DEFAULT_QUERY_LIMIT = 25;

export interface TaskQueryInput {
  area_key?: string;
  project_ref?: string;
  exclude_project_ref?: string;
  status?: NodeStatus;
  kind?: string;
  include_deferred?: boolean;
  search?: string;
  priority?: NodePriority;
  recurrence?: RecurrenceRule;
  has_checklist?: boolean;
  has_open_steps?: boolean;
  has_due?: boolean;
  has_scheduled?: boolean;
  unassigned?: boolean;
  unfinished_only?: boolean;
  time_field?: QueryTimeField;
  start?: string;
  before?: string;
  precise_time_only?: boolean;
  sort?: QuerySort;
  offset?: number;
  limit?: number;
  result?: QueryResultMode;
}

export interface TaskQueryResult {
  total: number;
  offset: number;
  next_offset: number | null;
  items: BoardTaskItem[];
  time_field: QueryTimeField | null;
}

const PRIORITY_RANK: Record<NodePriority, number> = {
  urgent: 0,
  high: 1,
  med: 2,
  low: 3,
};

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const RELATIVE_DAY_RE = /^(today|tomorrow|tmr)$/i;

const TIME_COLUMN: Record<QueryTimeField, "due_at" | "scheduled_at" | "defer_until"> = {
  due: "due_at",
  scheduled: "scheduled_at",
  defer: "defer_until",
};

/** Returns true when an ISO timestamp encodes the local end-of-day date-only sentinel (23:59:59.000). */
export function isDateOnlySentinel(iso: string): boolean {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return false;
  return (
    dt.getHours() === 23 &&
    dt.getMinutes() === 59 &&
    dt.getSeconds() === 59 &&
    dt.getMilliseconds() === 0
  );
}

function localDayKey(iso: string): string {
  const dt = new Date(iso);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatQueryDisplayTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const day = localDayKey(iso);
  if (isDateOnlySentinel(iso)) {
    return day;
  }
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return `${day} ${hh}:${mm}`;
}

export function parseQueryBound(raw: string, now: Date, fieldLabel: "start" | "before"): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${fieldLabel} bound: cannot be empty.`);
  }
  if (RELATIVE_DAY_RE.test(trimmed)) {
    const offsetDays = /^today$/i.test(trimmed) ? 0 : 1;
    return new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + offsetDays,
      0,
      0,
      0,
      0,
    ).getTime();
  }
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly?.[1] && dateOnly?.[2] && dateOnly?.[3]) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const dt = new Date(year, month - 1, day, 0, 0, 0, 0);
    if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
      throw new Error(`Invalid ${fieldLabel} calendar date "${raw}".`);
    }
    return dt.getTime();
  }
  const parsedIso = parseTimeInput(trimmed, now);
  const ms = Date.parse(parsedIso);
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid ${fieldLabel} timestamp "${raw}".`);
  }
  return ms;
}

function compareTimestamps(a: string | null, b: string | null): number {
  if ((a === null) !== (b === null)) return a ? -1 : 1;
  if (!a || !b) return 0;
  // On the same local calendar day, date-only sentinels (23:59:59.000) always sort after explicit clocks.
  if (localDayKey(a) === localDayKey(b)) {
    const aSent = isDateOnlySentinel(a);
    const bSent = isDateOnlySentinel(b);
    if (aSent !== bSent) return aSent ? 1 : -1;
  }
  return Date.parse(a) - Date.parse(b);
}

export function executeTaskQuery(
  db: Database,
  input: TaskQueryInput,
  opts: {
    now: Date;
    areaKey?: string;
    scope: { node(node: NodeRecord | null): boolean };
  },
): TaskQueryResult {
  let scopeNodeId: string | undefined;
  if (input.project_ref?.trim()) {
    const proj = resolveProjectRef(db, input.project_ref.trim());
    if (!proj || !opts.scope.node(proj)) {
      throw new Error(`Project not found: ${input.project_ref}`);
    }
    scopeNodeId = proj.id;
  }

  let excludedProjectId: string | undefined;
  if (input.exclude_project_ref?.trim()) {
    const excluded = resolveProjectRef(db, input.exclude_project_ref.trim());
    if (!excluded || !opts.scope.node(excluded)) {
      throw new Error(`Project not found: ${input.exclude_project_ref}`);
    }
    excludedProjectId = excluded.id;
  }

  if (scopeNodeId && input.unassigned === true) {
    throw new Error("Conflicting filters: project_ref cannot be combined with unassigned=true.");
  }
  if (scopeNodeId && excludedProjectId && scopeNodeId === excludedProjectId) {
    throw new Error(
      "Conflicting filters: project_ref and exclude_project_ref match the same project.",
    );
  }

  const timeField = input.time_field ?? null;
  if (
    !timeField &&
    (input.start !== undefined ||
      input.before !== undefined ||
      input.precise_time_only !== undefined)
  ) {
    throw new Error("time_field is required when using start, before, or precise_time_only.");
  }
  if (input.result === "id_time" && !timeField) {
    throw new Error('time_field is required when result="id_time".');
  }

  const startMs =
    input.start !== undefined ? parseQueryBound(input.start, opts.now, "start") : null;
  const beforeMs =
    input.before !== undefined ? parseQueryBound(input.before, opts.now, "before") : null;
  if (startMs !== null && beforeMs !== null && startMs >= beforeMs) {
    throw new Error(
      `Invalid half-open time range: start ("${input.start}") must be earlier than before ("${input.before}").`,
    );
  }

  const timeCol = timeField ? TIME_COLUMN[timeField] : null;
  const rows = listBoardTasks(db, {
    areaKey: opts.areaKey,
    scopeNodeId,
    status: input.status,
    kind: input.kind,
    includeDeferred: input.include_deferred ?? false,
    nowIso: opts.now.toISOString(),
    search: input.search,
    searchChecklist: true,
  })
    .filter(opts.scope.node)
    .filter((t) => {
      if (excludedProjectId && t.project_id === excludedProjectId) return false;
      if (input.priority && input.priority !== t.priority) return false;
      if (input.recurrence && t.recurrence !== input.recurrence) return false;
      if (input.has_checklist !== undefined && input.has_checklist !== t.checklist_total > 0) {
        return false;
      }
      if (
        input.has_open_steps !== undefined &&
        input.has_open_steps !== t.checklist_total > t.checklist_done
      ) {
        return false;
      }
      if (input.has_due !== undefined && input.has_due !== (t.due_at !== null)) {
        return false;
      }
      if (input.has_scheduled !== undefined && input.has_scheduled !== (t.scheduled_at !== null)) {
        return false;
      }
      if (input.unassigned !== undefined && input.unassigned !== !t.project_id) return false;
      if (input.unfinished_only && t.status === "done") return false;
      if (timeCol) {
        const value = t[timeCol];
        if (!value) return false;
        const ms = Date.parse(value);
        if (Number.isNaN(ms)) return false;
        if (startMs !== null && ms < startMs) return false;
        if (beforeMs !== null && ms >= beforeMs) return false;
        if (input.precise_time_only && isDateOnlySentinel(value)) return false;
      }
      return true;
    });

  const sort = input.sort;
  if (sort) {
    rows.sort((a, b) => {
      if (sort === "newest") return b.seq_id - a.seq_id;
      if (sort === "priority" || sort === "priority_due") {
        const diff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        if (diff !== 0) return diff;
      }
      if (sort !== "priority") {
        const col = sort === "scheduled" ? "scheduled_at" : "due_at";
        const diff = compareTimestamps(a[col], b[col]);
        if (diff !== 0) return diff;
      }
      return a.seq_id - b.seq_id;
    });
  } else {
    rows.sort((a, b) => a.seq_id - b.seq_id);
  }

  const total = rows.length;
  const offset = input.offset ?? 0;
  // Terminal modes (except count) return every matching row unless caller explicitly sets limit.
  const limit =
    input.limit ??
    (input.result && input.result !== "count" ? Math.max(total, 1) : DEFAULT_QUERY_LIMIT);
  const items = rows.slice(offset, offset + limit);
  const next_offset = offset + items.length < total ? offset + items.length : null;

  return { total, offset, next_offset, items, time_field: timeField };
}

export interface FormatTerminalQueryOptions {
  lang?: "zh" | "en";
  formatArea?: (areaKey: string) => string;
  formatPriority?: (priority: NodePriority) => string;
}

// Strip VT/ANSI/OSC sequences, collapse line breaks/tabs (incl. U+2028/U+2029) to spaces,
// and drop remaining control characters while preserving normal spaces, Unicode, and paths.
function sanitizeSingleLineTitle(raw: string): string {
  return stripVTControlCharacters(raw)
    .replace(/[\t-\r\u2028\u2029]+/gu, " ")
    .replace(/\p{Cc}/gu, "")
    .trimEnd();
}

export function formatTerminalQueryResult(
  res: TaskQueryResult,
  mode: QueryResultMode,
  opts: FormatTerminalQueryOptions = {},
): string {
  const isZh = opts.lang === "zh";
  const emptyText = isZh ? "无匹配任务。" : "No matching tasks.";
  const header = isZh ? `共 ${res.total} 条` : `Total: ${res.total}`;
  switch (mode) {
    case "count":
      return String(res.total);
    case "ids":
      if (res.items.length === 0) return emptyText;
      return res.items.map((t) => `#${t.seq_id}`).join(", ");
    case "count_ids":
      if (res.items.length === 0) return header;
      return [header, res.items.map((t) => `#${t.seq_id}`).join(", ")].join("\n");
    case "id_title":
      if (res.items.length === 0) return emptyText;
      return res.items.map((t) => `#${t.seq_id} ${sanitizeSingleLineTitle(t.title)}`).join("\n");
    case "id_time": {
      if (res.items.length === 0) return emptyText;
      const col = res.time_field ? TIME_COLUMN[res.time_field] : "due_at";
      return res.items
        .map((t) => {
          const val = t[col];
          return `#${t.seq_id} ${val ? formatQueryDisplayTime(val) : "-"}`;
        })
        .join("\n");
    }
    case "list": {
      if (res.items.length === 0) return header;
      const lines = res.items.map((t) => {
        const proj = t.project_slug ? ` @${t.project_slug}` : "";
        const timeCol = res.time_field ? TIME_COLUMN[res.time_field] : null;
        const timeVal = timeCol ? t[timeCol] : null;
        const timePart = timeVal ? ` (${formatQueryDisplayTime(timeVal)})` : "";
        const areaDisp = opts.formatArea ? opts.formatArea(t.area_key) : t.area_key;
        const prioDisp = opts.formatPriority ? opts.formatPriority(t.priority) : t.priority;
        const sep = isZh ? " · " : "·";
        return `#${t.seq_id} [${areaDisp}${sep}${prioDisp}] ${t.title}${proj}${timePart}`;
      });
      return [header, ...lines].join("\n");
    }
  }
}
