import type { Database } from "bun:sqlite";
import { stripVTControlCharacters } from "node:util";
import { type ListBoardTasksOptions, listBoardTasks, resolveProjectRef } from "../repos/nodes.ts";
import type {
  BoardTaskItem,
  NodePriority,
  NodeRecord,
  NodeStatus,
  RecurrenceRule,
} from "../types.ts";
import { parseTimeInput } from "./time.ts";

export const QUERY_ANSWER_FIELDS = ["count", "id", "title", "status", "time", "project"] as const;
export type QueryAnswerField = (typeof QUERY_ANSWER_FIELDS)[number];
export const QUERY_REMAINING_AFTER_STATUSES = ["waiting", "in_progress", "backlog"] as const;
export type QueryRemainingAfter = (typeof QUERY_REMAINING_AFTER_STATUSES)[number];
export type QueryResultMode =
  | "count"
  | "ids"
  | "count_ids"
  | "id_title"
  | "id_status"
  | "title_project"
  | "id_title_project"
  | "id_title_time"
  | "list"
  | "id_time";
type SingleHitAnswerMode = "title_project" | "id_title_project" | "id_title_time";
export type QueryTimeField = "due" | "scheduled" | "defer";
export type QuerySort = "id" | "priority" | "priority_due" | "due" | "scheduled" | "newest";
export const DEFAULT_QUERY_LIMIT = 25;
export const MAX_QUERY_RANK_RANGE = 50;

export interface QueryRankRange {
  first: number;
  last: number;
}

/**
 * Validates a 1-based inclusive `rank_range` and converts it to `{ offset, limit }`.
 * Shared by plan compilation (throws) and read-only duplicate query normalization (non-throwing).
 */
export function resolveQueryRankRange(
  raw: unknown,
): { ok: true; offset: number; limit: number } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Invalid rank_range: expected { first, last } object." };
  }
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !keys.includes("first") || !keys.includes("last")) {
    return { ok: false, error: "Invalid rank_range: expected exact keys { first, last }." };
  }
  const { first, last } = raw as Record<string, unknown>;
  if (
    typeof first !== "number" ||
    typeof last !== "number" ||
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    first <= 0 ||
    last <= 0
  ) {
    return {
      ok: false,
      error: "Invalid rank_range: first and last must be positive safe integers.",
    };
  }
  if (first > last) {
    return { ok: false, error: `Invalid rank_range: first (${first}) must be <= last (${last}).` };
  }
  if (last - first >= MAX_QUERY_RANK_RANGE) {
    return {
      ok: false,
      error: `Invalid rank_range: requested ${last - first + 1} items (max ${MAX_QUERY_RANK_RANGE}).`,
    };
  }
  return { ok: true, offset: first - 1, limit: last - first + 1 };
}

const HOUR_MS = 3_600_000;
const ANSWER_FIELD_SET = new Set<string>(QUERY_ANSWER_FIELDS);
const ANSWER_FIELD_PROJECTIONS: Record<string, QueryResultMode> = {
  count: "count",
  id: "ids",
  "count+id": "count_ids",
  "id+title": "id_title",
  "id+status": "id_status",
  "id+time": "id_time",
};
const SINGLE_HIT_ANSWER_PROJECTIONS: Record<string, SingleHitAnswerMode> = {
  "project+title": "title_project",
  "id+project+title": "id_title_project",
  "id+time+title": "id_title_time",
};

export interface ResolvedAnswerFields {
  fields: QueryAnswerField[];
  mode: QueryResultMode | null;
  hasTime: boolean;
}

/**
 * Validates requested `answer_fields` (non-empty, unique, known) and maps supported
 * single/pair combinations to an exact projection mode regardless of field order.
 */
export function resolveAnswerFieldsMode(rawFields: readonly string[]): ResolvedAnswerFields {
  if (!Array.isArray(rawFields) || rawFields.length === 0) {
    throw new Error("Invalid answer_fields: must be a non-empty array.");
  }
  const seen = new Set<string>();
  const fields: QueryAnswerField[] = [];
  for (const item of rawFields) {
    if (typeof item !== "string" || !ANSWER_FIELD_SET.has(item)) {
      throw new Error(
        `Invalid answer_fields entry "${String(item)}". Expected one of: ${QUERY_ANSWER_FIELDS.join(", ")}.`,
      );
    }
    if (seen.has(item)) {
      throw new Error(`Invalid answer_fields: duplicate field "${item}".`);
    }
    seen.add(item);
    fields.push(item as QueryAnswerField);
  }
  const canonicalKey = [...fields].sort().join("+");
  return {
    fields,
    mode: ANSWER_FIELD_PROJECTIONS[canonicalKey] ?? null,
    hasTime: seen.has("time"),
  };
}

export interface TaskQueryInput {
  area_key?: string;
  project_ref?: string;
  exclude_project_ref?: string;
  status?: NodeStatus;
  exclude_status?: NodeStatus;
  remaining_after?: QueryRemainingAfter;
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
  next_hours?: number;
  precise_time_only?: boolean;
  sort?: QuerySort;
  offset?: number;
  limit?: number;
  rank_range?: QueryRankRange;
  result?: QueryResultMode;
  answer_fields?: QueryAnswerField[];
}

export interface CompiledTimeWindow {
  field: QueryTimeField;
  column: "due_at" | "scheduled_at" | "defer_until";
  startMs: number | null;
  beforeMs: number | null;
  preciseOnly: boolean;
}

export interface TaskQueryPlan {
  nowIso: string;
  boardOptions: Pick<
    ListBoardTasksOptions,
    "areaKey" | "scopeNodeId" | "status" | "kind" | "includeDeferred" | "search"
  >;
  excludedProjectId?: string;
  excludedStatus?: NodeStatus;
  filters: Pick<
    TaskQueryInput,
    | "priority"
    | "recurrence"
    | "has_checklist"
    | "has_open_steps"
    | "has_due"
    | "has_scheduled"
    | "unassigned"
    | "unfinished_only"
  >;
  timeWindow: CompiledTimeWindow | null;
  sort: QuerySort | null;
  offset: number;
  /** `null` returns all matching rows from `offset` (terminal modes except `count`). */
  limit: number | null;
  /** Set only when explicit `answer_fields` resolves to an exact terminal projection. */
  resolvedAnswerMode?: QueryResultMode;
  /** Set only when explicit `answer_fields` + non-empty `search` may shortcut on a unique in-page hit. */
  singleHitAnswerMode?: SingleHitAnswerMode;
}

export interface TaskQueryOptions {
  now: Date;
  areaKey?: string;
  scope: { node(node: NodeRecord | null): boolean };
  onExecutedPlan?: (plan: Readonly<TaskQueryPlan>) => void;
}

export interface TaskQueryResult {
  total: number;
  offset: number;
  next_offset: number | null;
  items: BoardTaskItem[];
  time_field: QueryTimeField | null;
  resolved_answer_mode?: QueryResultMode;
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
  if (trimmed.toLowerCase() === "now") {
    return now.getTime();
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

/**
 * Compiles and validates flat task query input into a single execution plan before scanning rows.
 * Rejects missing dimensions, invalid bounds/durations/paging, and direct filter contradictions.
 */
export function compileTaskQueryPlan(
  db: Database,
  input: TaskQueryInput,
  opts: TaskQueryOptions,
): TaskQueryPlan {
  const nowMs = opts.now.getTime();
  if (Number.isNaN(nowMs)) {
    throw new Error("Invalid reference timestamp for task query.");
  }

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
  if (input.status && input.exclude_status && input.status === input.exclude_status) {
    throw new Error(
      `Conflicting filters: status and exclude_status cannot both be "${input.status}".`,
    );
  }
  if (input.status === "done" && input.unfinished_only === true) {
    throw new Error(
      'Conflicting filters: status="done" cannot be combined with unfinished_only=true.',
    );
  }
  if (input.remaining_after !== undefined) {
    if (input.status !== undefined) {
      throw new Error(
        `Conflicting filters: status="${input.status}" and remaining_after="${input.remaining_after}" cannot be combined. For a normal status filter, omit remaining_after. For remaining tasks after assuming a status finished, omit status and set remaining_after to that group's original status.`,
      );
    }
    if (input.unfinished_only === false) {
      throw new Error(
        `Conflicting filters: remaining_after="${input.remaining_after}" implies unfinished_only=true and cannot be combined with unfinished_only=false. Omit remaining_after if done tasks should stay included.`,
      );
    }
    if (input.exclude_status !== undefined && input.exclude_status !== input.remaining_after) {
      throw new Error(
        `Conflicting filters: remaining_after="${input.remaining_after}" conflicts with exclude_status="${input.exclude_status}". Use remaining_after set to the assumed-finished group's original status, or unfinished_only=true with exclude_status.`,
      );
    }
  }
  if (input.has_checklist === false && input.has_open_steps === true) {
    throw new Error(
      "Conflicting filters: has_checklist=false cannot be combined with has_open_steps=true.",
    );
  }

  const timeField = input.time_field ?? null;
  if (
    !timeField &&
    (input.start !== undefined ||
      input.before !== undefined ||
      input.next_hours !== undefined ||
      input.precise_time_only !== undefined)
  ) {
    throw new Error(
      "time_field is required when using start, before, next_hours, or precise_time_only.",
    );
  }

  let effectiveResult: QueryResultMode | null = input.result ?? null;
  let resolvedAnswerMode: QueryResultMode | undefined;
  let singleHitAnswerMode: SingleHitAnswerMode | undefined;
  if (input.answer_fields !== undefined) {
    const resolved = resolveAnswerFieldsMode(input.answer_fields);
    if (resolved.hasTime && !timeField) {
      throw new Error('time_field is required when answer_fields includes "time".');
    }
    if (input.result !== undefined && resolved.mode !== input.result) {
      throw new Error(
        `Conflicting output specification: answer_fields [${resolved.fields.join(", ")}] does not match result="${input.result}".`,
      );
    }
    effectiveResult = resolved.mode;
    resolvedAnswerMode = resolved.mode ?? undefined;
    if (!resolved.mode) {
      const canonicalKey = [...resolved.fields].sort().join("+");
      // Preserve global sort order for id+title+time when no search is passed and sort matches due/scheduled.
      const isOrderedTimeList =
        canonicalKey === "id+time+title" &&
        input.search === undefined &&
        (input.sort === "due" || input.sort === "scheduled") &&
        input.sort === timeField;
      if (isOrderedTimeList) {
        effectiveResult = "id_title_time";
        resolvedAnswerMode = "id_title_time";
      } else if (input.search?.trim()) {
        singleHitAnswerMode = SINGLE_HIT_ANSWER_PROJECTIONS[canonicalKey];
      }
    }
  }
  if (effectiveResult === "id_time" && !timeField) {
    throw new Error('time_field is required when result="id_time".');
  }
  if (timeField === "due" && input.has_due === false) {
    throw new Error('Conflicting filters: time_field="due" cannot be combined with has_due=false.');
  }
  if (timeField === "scheduled" && input.has_scheduled === false) {
    throw new Error(
      'Conflicting filters: time_field="scheduled" cannot be combined with has_scheduled=false.',
    );
  }

  let timeWindow: CompiledTimeWindow | null = null;
  if (timeField) {
    let startMs: number | null = null;
    let beforeMs: number | null = null;
    if (input.next_hours !== undefined) {
      if (input.start !== undefined || input.before !== undefined) {
        throw new Error(
          "Conflicting filters: next_hours cannot be combined with start or before. Use next_hours for an exact [now, now+N hours) window, or start/before for explicit absolute bounds.",
        );
      }
      if (
        typeof input.next_hours !== "number" ||
        !Number.isSafeInteger(input.next_hours) ||
        input.next_hours <= 0
      ) {
        throw new Error("Invalid next_hours: must be a positive safe integer.");
      }
      const durationMs = input.next_hours * HOUR_MS;
      const endMs = nowMs + durationMs;
      if (
        !Number.isSafeInteger(durationMs) ||
        !Number.isFinite(endMs) ||
        Number.isNaN(new Date(endMs).getTime())
      ) {
        throw new Error(`Invalid next_hours: ${input.next_hours} overflows valid date range.`);
      }
      startMs = nowMs;
      beforeMs = endMs;
    } else {
      startMs = input.start !== undefined ? parseQueryBound(input.start, opts.now, "start") : null;
      beforeMs =
        input.before !== undefined ? parseQueryBound(input.before, opts.now, "before") : null;
      if (startMs !== null && beforeMs !== null && startMs >= beforeMs) {
        throw new Error(
          `Invalid half-open time range: start ("${input.start}") must be earlier than before ("${input.before}").`,
        );
      }
    }
    timeWindow = {
      field: timeField,
      column: TIME_COLUMN[timeField],
      startMs,
      beforeMs,
      preciseOnly: input.precise_time_only ?? false,
    };
  }

  let offset = input.offset ?? 0;
  let limit: number | null;
  if (input.rank_range !== undefined) {
    if (input.offset !== undefined || input.limit !== undefined) {
      throw new Error(
        "Conflicting pagination: rank_range cannot be combined with offset or limit.",
      );
    }
    const resolved = resolveQueryRankRange(input.rank_range);
    if (!resolved.ok) throw new Error(resolved.error);
    offset = resolved.offset;
    limit = resolved.limit;
  } else {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("Invalid offset: must be a non-negative safe integer.");
    }
    if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit <= 0)) {
      throw new Error("Invalid limit: must be a positive safe integer.");
    }
    // Terminal modes (except count) return every matching row unless caller explicitly sets limit.
    limit =
      input.limit ?? (effectiveResult && effectiveResult !== "count" ? null : DEFAULT_QUERY_LIMIT);
  }

  return {
    nowIso: opts.now.toISOString(),
    boardOptions: {
      areaKey: opts.areaKey,
      scopeNodeId,
      status: input.status,
      kind: input.kind,
      includeDeferred: input.include_deferred ?? false,
      search: input.search,
    },
    excludedProjectId,
    excludedStatus: input.remaining_after ?? input.exclude_status,
    filters: {
      priority: input.priority,
      recurrence: input.recurrence,
      has_checklist: input.has_checklist,
      has_open_steps: input.has_open_steps,
      has_due: input.has_due,
      has_scheduled: input.has_scheduled,
      unassigned: input.unassigned,
      unfinished_only:
        input.remaining_after !== undefined ? true : (input.unfinished_only ?? false),
    },
    timeWindow,
    sort: input.sort ?? null,
    offset,
    limit,
    ...(resolvedAnswerMode ? { resolvedAnswerMode } : {}),
    ...(singleHitAnswerMode ? { singleHitAnswerMode } : {}),
  };
}

function runTaskQueryPlan(
  db: Database,
  plan: TaskQueryPlan,
  scope: TaskQueryOptions["scope"],
): TaskQueryResult {
  const { filters } = plan;
  const rows = listBoardTasks(db, {
    ...plan.boardOptions,
    nowIso: plan.nowIso,
    searchChecklist: true,
    literalSearch: true,
  })
    .filter(scope.node)
    .filter((t) => {
      if (plan.excludedProjectId && t.project_id === plan.excludedProjectId) return false;
      if (plan.excludedStatus && t.status === plan.excludedStatus) return false;
      if (filters.priority && filters.priority !== t.priority) return false;
      if (filters.recurrence && t.recurrence !== filters.recurrence) return false;
      if (filters.has_checklist !== undefined && filters.has_checklist !== t.checklist_total > 0) {
        return false;
      }
      if (
        filters.has_open_steps !== undefined &&
        filters.has_open_steps !== t.checklist_total > t.checklist_done
      ) {
        return false;
      }
      if (filters.has_due !== undefined && filters.has_due !== (t.due_at !== null)) {
        return false;
      }
      if (
        filters.has_scheduled !== undefined &&
        filters.has_scheduled !== (t.scheduled_at !== null)
      ) {
        return false;
      }
      if (filters.unassigned !== undefined && filters.unassigned !== !t.project_id) return false;
      if (filters.unfinished_only && t.status === "done") return false;
      if (plan.timeWindow) {
        const { column, startMs, beforeMs, preciseOnly } = plan.timeWindow;
        const value = t[column];
        if (!value) return false;
        const ms = Date.parse(value);
        if (Number.isNaN(ms)) return false;
        if (startMs !== null && ms < startMs) return false;
        if (beforeMs !== null && ms >= beforeMs) return false;
        if (preciseOnly && isDateOnlySentinel(value)) return false;
      }
      return true;
    });

  const sort = plan.sort;
  if (sort) {
    rows.sort((a, b) => {
      if (sort === "id") return a.seq_id - b.seq_id;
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
  const items =
    plan.limit === null
      ? rows.slice(plan.offset)
      : rows.slice(plan.offset, plan.offset + plan.limit);
  const next_offset = plan.offset + items.length < total ? plan.offset + items.length : null;

  const resolvedMode =
    plan.resolvedAnswerMode ??
    (plan.singleHitAnswerMode && total === 1 && items.length === 1
      ? plan.singleHitAnswerMode
      : undefined);

  return {
    total,
    offset: plan.offset,
    next_offset,
    items,
    time_field: plan.timeWindow?.field ?? null,
    ...(resolvedMode ? { resolved_answer_mode: resolvedMode } : {}),
  };
}

export function executeTaskQuery(
  db: Database,
  input: TaskQueryInput,
  opts: TaskQueryOptions,
): TaskQueryResult {
  const plan = compileTaskQueryPlan(db, input, opts);
  const result = runTaskQueryPlan(db, plan, opts.scope);
  opts.onExecutedPlan?.(plan);
  return result;
}

export interface FormatTerminalQueryOptions {
  lang?: "zh" | "en";
  formatArea?: (areaKey: string) => string;
  formatPriority?: (priority: NodePriority) => string;
  formatStatus?: (status: NodeStatus) => string;
}

// Strip VT/ANSI/OSC sequences, collapse line breaks/tabs (incl. U+2028/U+2029) to spaces,
// and drop remaining control characters while preserving normal spaces, Unicode, and paths.
function sanitizeSingleLineText(raw: string): string {
  return stripVTControlCharacters(raw)
    .replace(/[\t-\r\u2028\u2029]+/gu, " ")
    .replace(/\p{Cc}/gu, "")
    .trimEnd();
}

function formatProjectLabel(item: BoardTaskItem, isZh: boolean): string {
  if (item.project_slug) {
    return `@${sanitizeSingleLineText(item.project_slug)}`;
  }
  if (item.project_title) {
    return sanitizeSingleLineText(item.project_title);
  }
  return isZh ? "未挂项目" : "unassigned";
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
      return res.items.map((t) => `#${t.seq_id} ${sanitizeSingleLineText(t.title)}`).join("\n");
    case "title_project":
      if (res.items.length === 0) return emptyText;
      return res.items
        .map((t) => `${sanitizeSingleLineText(t.title)} (${formatProjectLabel(t, isZh)})`)
        .join("\n");
    case "id_title_project":
      if (res.items.length === 0) return emptyText;
      return res.items
        .map(
          (t) => `#${t.seq_id} ${sanitizeSingleLineText(t.title)} (${formatProjectLabel(t, isZh)})`,
        )
        .join("\n");
    case "id_title_time": {
      if (res.items.length === 0) return emptyText;
      const col = res.time_field ? TIME_COLUMN[res.time_field] : "due_at";
      return res.items
        .map((t) => {
          const val = t[col];
          return `#${t.seq_id} ${sanitizeSingleLineText(t.title)} ${val ? formatQueryDisplayTime(val) : "-"}`;
        })
        .join("\n");
    }
    case "id_status":
      if (res.items.length === 0) return emptyText;
      return res.items
        .map((t) => {
          const statusLabel = opts.formatStatus?.(t.status);
          return statusLabel && statusLabel !== t.status
            ? `#${t.seq_id} ${statusLabel} (${t.status})`
            : `#${t.seq_id} ${t.status}`;
        })
        .join("\n");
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
