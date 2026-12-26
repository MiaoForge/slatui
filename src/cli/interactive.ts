import { createInterface } from "node:readline";
import {
  type ClarificationAnswer,
  type ClarificationOption,
  type ClarificationQuestionItem,
  type ClarificationRequest,
  formatMilestoneLine,
  formatPreviewTime,
  hasStagedMutations,
  PHASE_LABEL_ZH,
  type PlanReviewDecision,
  type PromptLanguage,
  type StagedMilestone,
  type StagedTask,
  type StagedUpdate,
  type StagedWritePlan,
} from "../ai/tools.ts";
import { getAreaConfig, type SlatuiConfig } from "../config/schema.ts";
import type { NodePriority, NodeStatus, RecurrenceRule } from "../core/types.ts";
import {
  createAnsiStyler,
  deadlineTable,
  formatActionHints,
  formatConferenceScheduleLines,
  PHASE_LABEL_EN,
  shouldUseAnsi,
} from "./ai-display.ts";

export type TtyReadable = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  resume?: () => unknown;
  pause?: () => unknown;
};

export type TtyWritable = NodeJS.WritableStream & {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
};

export function isInteractiveTty(input: TtyReadable, output: TtyWritable): boolean {
  return Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === "function");
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI escape stripping
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export function countVisualRows(lines: string[], columns: number): number {
  const cols = Math.max(20, columns || 80);
  let total = 0;
  for (const line of lines) {
    const width = Bun.stringWidth(stripAnsi(line));
    total += Math.max(1, Math.ceil(width / cols));
  }
  return total;
}

class InlineRenderer {
  private prevRows = 0;
  private active = false;
  private readonly useAnsi: boolean;

  constructor(private readonly output: TtyWritable) {
    this.useAnsi = Boolean(output.isTTY && (process.env.TERM ?? "").toLowerCase() !== "dumb");
  }

  begin(): void {
    this.active = true;
    this.prevRows = 0;
    if (this.useAnsi) this.output.write("\x1b[?25l");
  }

  render(lines: string[]): void {
    const cols = this.output.columns ?? 80;
    const maxViewportRows = Math.max(4, (this.output.rows ?? 40) - 1);
    const moveUp = Math.min(this.prevRows, maxViewportRows);
    let buf = "";
    if (this.useAnsi && moveUp > 0) {
      buf += `\x1b[${moveUp}A\r\x1b[0J`;
    }
    const content = lines.join("\n");
    buf += `${content}\n`;
    this.output.write(buf);
    this.prevRows = countVisualRows(lines, cols);
  }

  clear(): void {
    const maxViewportRows = Math.min(this.prevRows, Math.max(4, (this.output.rows ?? 40) - 1));
    if (this.useAnsi && maxViewportRows > 0) {
      this.output.write(`\x1b[${maxViewportRows}A\r\x1b[0J`);
    }
    this.prevRows = 0;
  }

  end(): void {
    if (this.active) {
      this.active = false;
      if (this.useAnsi) this.output.write("\x1b[?25h");
    }
  }
}

export type ParsedRawKey =
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "left" }
  | { kind: "right" }
  | { kind: "tab" }
  | { kind: "shift_tab" }
  | { kind: "space" }
  | { kind: "enter" }
  | { kind: "backspace" }
  | { kind: "delete" }
  | { kind: "escape" }
  | { kind: "ctrl_c" }
  | { kind: "ctrl_d" }
  | { kind: "char"; char: string }
  | { kind: "text"; text: string; submitted: boolean };

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional CSI/SS3 escape matching
const CSI_OR_SS3_RE = /^(?:\x1b\[[0-9;<?]*[A-Za-z~]|\x1bO[A-Za-z])/;

export function parseRawKeyChunks(chunk: string | Buffer): ParsedRawKey[] {
  const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const out: ParsedRawKey[] = [];
  let i = 0;

  while (i < s.length) {
    const ch = s[i] ?? "";
    if (ch === "\x03") {
      out.push({ kind: "ctrl_c" });
      i += 1;
      continue;
    }
    if (ch === "\x04") {
      out.push({ kind: "ctrl_d" });
      i += 1;
      continue;
    }
    if (ch === "\x1b") {
      const rest = s.slice(i);
      if (rest.startsWith("\x1b[A") || rest.startsWith("\x1bOA")) {
        out.push({ kind: "up" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[B") || rest.startsWith("\x1bOB")) {
        out.push({ kind: "down" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[C") || rest.startsWith("\x1bOC")) {
        out.push({ kind: "right" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[D") || rest.startsWith("\x1bOD")) {
        out.push({ kind: "left" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[Z")) {
        out.push({ kind: "shift_tab" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[3~")) {
        out.push({ kind: "delete" });
        i += 4;
        continue;
      }
      const otherEsc = CSI_OR_SS3_RE.exec(rest);
      if (otherEsc?.[0]) {
        // Consume and ignore unhandled CSI/SS3 sequences (PageUp/Home/End/mouse events).
        i += otherEsc[0].length;
        continue;
      }
      out.push({ kind: "escape" });
      i += 1;
      continue;
    }
    if (ch === "\t") {
      out.push({ kind: "tab" });
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      out.push({ kind: "enter" });
      i += ch === "\r" && s[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === "\x7f" || ch === "\b") {
      out.push({ kind: "backspace" });
      i += 1;
      continue;
    }
    if (ch === " ") {
      out.push({ kind: "space" });
      i += 1;
      continue;
    }

    // Consume contiguous printable/UTF-8 text until next control char or escape.
    let end = i;
    while (end < s.length) {
      const code = s.charCodeAt(end);
      if (code < 0x20 || code === 0x7f) break;
      end += 1;
    }
    const run = s.slice(i, end);
    const hasTrailingNewline = end < s.length && (s[end] === "\r" || s[end] === "\n");

    if (run.length === 1 && run.charCodeAt(0) >= 0x21 && run.charCodeAt(0) <= 0x7e) {
      out.push({ kind: "char", char: run });
      i = end;
      continue;
    }

    if (run.length > 0) {
      out.push({ kind: "text", text: run, submitted: hasTrailingNewline });
    }
    i = end;
    if (hasTrailingNewline) {
      i += s[end] === "\r" && s[end + 1] === "\n" ? 2 : 1;
    }
  }

  return out;
}

export function parseRawKeyChunk(chunk: string | Buffer): ParsedRawKey {
  return parseRawKeyChunks(chunk)[0] ?? { kind: "text", text: "", submitted: false };
}

function readSingleLine(
  input: TtyReadable,
  output: TtyWritable,
  prompt: string,
  prefill = "",
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const rl = createInterface({
      input,
      output,
      terminal: Boolean(input.isTTY),
    });

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(value);
    };

    rl.once("SIGINT", () => finish(null));
    rl.once("close", () => finish(null));

    rl.question(prompt, (answer) => {
      finish(answer);
    });

    if (prefill) {
      rl.write(prefill);
    }
  });
}

function withRawMode<T>(
  input: TtyReadable,
  run: (
    nextKey: () => Promise<ParsedRawKey>,
    suspend: () => void,
    resume: () => void,
  ) => Promise<T>,
): Promise<T> {
  const queue: ParsedRawKey[] = [];
  let waiter: ((key: ParsedRawKey) => void) | null = null;
  let attached = false;

  const onData = (chunk: string | Buffer) => {
    const tokens = parseRawKeyChunks(chunk);
    if (tokens.length === 0) return;
    queue.push(...tokens);
    if (waiter) {
      const next = queue.shift();
      if (next) {
        const resolve = waiter;
        waiter = null;
        resolve(next);
      }
    }
  };

  const attach = () => {
    if (attached) return;
    attached = true;
    input.setRawMode?.(true);
    input.resume?.();
    input.on("data", onData);
  };

  const detach = () => {
    if (!attached) return;
    attached = false;
    input.removeListener("data", onData);
    input.setRawMode?.(false);
    queue.length = 0;
  };

  const nextKey = (): Promise<ParsedRawKey> => {
    if (queue.length > 0) {
      const item = queue.shift();
      if (item) return Promise.resolve(item);
    }
    return new Promise((resolve) => {
      waiter = resolve;
    });
  };

  attach();
  return run(nextKey, detach, attach).finally(() => {
    detach();
    input.pause?.();
  });
}

// ---------- Plan Review State Machine & Renderer ----------

export type ReviewRowTarget =
  | { kind: "create_task"; key: string; taskIdx: number }
  | { kind: "create_checklist"; key: string; taskIdx: number; checkIdx: number; parentKey: string }
  | { kind: "update_task"; key: string; updateIdx: number }
  | {
      kind: "update_checklist";
      key: string;
      updateIdx: number;
      checkIdx: number;
      parentKey: string;
    }
  | { kind: "milestone"; key: string; msIdx: number };

export interface ReviewState {
  plan: StagedWritePlan;
  cursor: number;
  excludedKeys: Set<string>;
  warning: string | null;
}

const AREA_LABEL_ZH: Record<string, string> = {
  research: "科研",
  oss: "开源",
  life: "生活",
};

const KIND_LABEL_ZH: Record<string, string> = {
  paper: "论文",
  exp: "实验",
  meet: "会议",
  read: "阅读",
  pr: "PR",
  issue: "Issue",
  review: "审稿",
  release: "发版",
  code: "开发",
  doc: "文档",
  errand: "事务",
  finance: "财务",
  health: "健康",
  trip: "出行",
  misc: "其他",
};

const STATUS_LABEL_ZH: Record<NodeStatus, string> = {
  backlog: "待办",
  in_progress: "进行中",
  waiting: "等待中",
  done: "已完成",
};

const PRIORITY_LABEL_ZH: Record<NodePriority, string> = {
  low: "低",
  med: "中",
  high: "高",
  urgent: "紧急",
};

const RECURRENCE_LABEL_ZH: Record<RecurrenceRule, string> = {
  daily: "每天",
  weekly: "每周",
  monthly: "每月",
  yearly: "每年",
};

export function formatAreaDisplay(
  config: SlatuiConfig,
  areaKey: string,
  lang: PromptLanguage,
): string {
  if (lang === "zh") {
    return AREA_LABEL_ZH[areaKey.toLowerCase()] ?? getAreaConfig(config, areaKey)?.label ?? areaKey;
  }
  return areaKey;
}

function formatKindDisplay(kind: string, lang: PromptLanguage): string {
  if (lang === "zh") {
    return KIND_LABEL_ZH[kind.toLowerCase()] ?? kind;
  }
  return kind;
}

function formatProjectRefBadge(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.startsWith("#")) return trimmed;
  if (/^\d+$/.test(trimmed)) return `#${trimmed}`;
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

type TreeLayoutBranch =
  | { kind: "stage"; title: string; items: Array<{ task: StagedTask; taskIdx: number }> }
  | { kind: "task"; task: StagedTask; taskIdx: number }
  | { kind: "ms"; ms: StagedMilestone; msIdx: number };

interface TreeLayoutProject {
  projKey: string;
  isCreated: boolean;
  branches: TreeLayoutBranch[];
  taskIndices: number[];
  msIndices: number[];
  sampleTask: StagedTask | undefined;
}

interface TreeLayout {
  useTree: boolean;
  projects: TreeLayoutProject[];
  standaloneTasks: Array<{ task: StagedTask; taskIdx: number }>;
  standaloneMs: Array<{ ms: StagedMilestone; msIdx: number }>;
}

function computeTreeLayout(plan: StagedWritePlan): TreeLayout {
  const projectTaskCounts = new Map<string, number>();
  for (const t of plan.create_tasks) {
    if (t.target_project_ref?.trim()) {
      const norm = formatProjectRefBadge(t.target_project_ref).toLowerCase();
      projectTaskCounts.set(norm, (projectTaskCounts.get(norm) ?? 0) + 1);
    }
  }
  const useTree =
    Boolean(plan.create_project) ||
    plan.create_tasks.some((t) => Boolean(t.target_stage_title?.trim())) ||
    Array.from(projectTaskCounts.values()).some((n) => n >= 2);

  if (!useTree) {
    return {
      useTree: false,
      projects: [],
      standaloneTasks: plan.create_tasks.map((task, taskIdx) => ({ task, taskIdx })),
      standaloneMs: plan.create_milestones.map((ms, msIdx) => ({ ms, msIdx })),
    };
  }

  const resolveKey = (t: StagedTask): string => {
    if (t.target_project_ref?.trim()) {
      return formatProjectRefBadge(t.target_project_ref).toLowerCase();
    }
    if (plan.create_project) return `@${plan.create_project.slug}`.toLowerCase();
    return "__standalone__";
  };

  const groupedTasks = new Map<string, Array<{ task: StagedTask; taskIdx: number }>>();
  const projectOrder: string[] = [];
  if (plan.create_project) {
    projectOrder.push(`@${plan.create_project.slug}`.toLowerCase());
  }
  plan.create_tasks.forEach((task, taskIdx) => {
    const key = resolveKey(task);
    if (key !== "__standalone__" && !projectOrder.includes(key)) projectOrder.push(key);
    const list = groupedTasks.get(key) ?? [];
    list.push({ task, taskIdx });
    groupedTasks.set(key, list);
  });

  const groupedMs = new Map<string, Array<{ ms: StagedMilestone; msIdx: number }>>();
  const standaloneMs: Array<{ ms: StagedMilestone; msIdx: number }> = [];
  plan.create_milestones.forEach((ms, msIdx) => {
    const key = ms.target_project_ref?.trim()
      ? formatProjectRefBadge(ms.target_project_ref).toLowerCase()
      : plan.create_project
        ? `@${plan.create_project.slug}`.toLowerCase()
        : "";
    if (key && projectOrder.includes(key)) {
      const list = groupedMs.get(key) ?? [];
      list.push({ ms, msIdx });
      groupedMs.set(key, list);
    } else {
      standaloneMs.push({ ms, msIdx });
    }
  });

  const projects: TreeLayoutProject[] = projectOrder.map((projKey) => {
    const tasksInProj = groupedTasks.get(projKey) ?? [];
    const msInProj = groupedMs.get(projKey) ?? [];
    const stageOrder: string[] = [];
    const byStage = new Map<string, Array<{ task: StagedTask; taskIdx: number }>>();
    const direct: Array<{ task: StagedTask; taskIdx: number }> = [];
    for (const entry of tasksInProj) {
      const st = entry.task.target_stage_title?.trim();
      if (st) {
        if (!stageOrder.includes(st)) stageOrder.push(st);
        const list = byStage.get(st) ?? [];
        list.push(entry);
        byStage.set(st, list);
      } else {
        direct.push(entry);
      }
    }
    const branches: TreeLayoutBranch[] = [
      ...stageOrder.map((title) => ({
        kind: "stage" as const,
        title,
        items: byStage.get(title) ?? [],
      })),
      ...direct.map((e) => ({ kind: "task" as const, task: e.task, taskIdx: e.taskIdx })),
      ...msInProj.map((e) => ({ kind: "ms" as const, ms: e.ms, msIdx: e.msIdx })),
    ];
    return {
      projKey,
      isCreated: Boolean(
        plan.create_project && `@${plan.create_project.slug}`.toLowerCase() === projKey,
      ),
      branches,
      taskIndices: tasksInProj.map((e) => e.taskIdx),
      msIndices: msInProj.map((e) => e.msIdx),
      sampleTask: tasksInProj[0]?.task,
    };
  });

  return {
    useTree: true,
    projects,
    standaloneTasks: groupedTasks.get("__standalone__") ?? [],
    standaloneMs,
  };
}

export function getNavigableReviewRows(plan: StagedWritePlan): ReviewRowTarget[] {
  const rows: ReviewRowTarget[] = [];
  const pushTask = (task: StagedTask, taskIdx: number) => {
    const parentKey = `ct:${taskIdx}`;
    rows.push({ kind: "create_task", key: parentKey, taskIdx });
    task.checklist.forEach((_step, checkIdx) => {
      rows.push({
        kind: "create_checklist",
        key: `cc:${taskIdx}:${checkIdx}`,
        taskIdx,
        checkIdx,
        parentKey,
      });
    });
  };

  const layout = computeTreeLayout(plan);
  if (layout.useTree) {
    for (const proj of layout.projects) {
      for (const b of proj.branches) {
        if (b.kind === "stage") {
          for (const e of b.items) pushTask(e.task, e.taskIdx);
        } else if (b.kind === "task") {
          pushTask(b.task, b.taskIdx);
        } else {
          rows.push({ kind: "milestone", key: `ms:${b.msIdx}`, msIdx: b.msIdx });
        }
      }
    }
    for (const e of layout.standaloneTasks) pushTask(e.task, e.taskIdx);
    for (const e of layout.standaloneMs) {
      rows.push({ kind: "milestone", key: `ms:${e.msIdx}`, msIdx: e.msIdx });
    }
  } else {
    for (const e of layout.standaloneTasks) pushTask(e.task, e.taskIdx);
  }

  plan.update_tasks.forEach((upd, updateIdx) => {
    const parentKey = `ut:${updateIdx}`;
    rows.push({ kind: "update_task", key: parentKey, updateIdx });
    upd.add_checklist.forEach((_step, checkIdx) => {
      rows.push({
        kind: "update_checklist",
        key: `uc:${updateIdx}:${checkIdx}`,
        updateIdx,
        checkIdx,
        parentKey,
      });
    });
  });

  if (!layout.useTree) {
    for (const e of layout.standaloneMs) {
      rows.push({ kind: "milestone", key: `ms:${e.msIdx}`, msIdx: e.msIdx });
    }
  }

  return rows;
}

export function createReviewState(plan: StagedWritePlan): ReviewState {
  const cloned = structuredClone(plan);
  const rows = getNavigableReviewRows(cloned);
  const firstCheckIdx = rows.findIndex(
    (r) => r.kind === "create_checklist" || r.kind === "update_checklist",
  );
  return {
    plan: cloned,
    cursor: Math.max(firstCheckIdx, 0),
    excludedKeys: new Set<string>(),
    warning: null,
  };
}

export function reduceReviewState(
  state: ReviewState,
  action: "up" | "down" | "toggle_done" | "toggle_exclude",
): ReviewState {
  const rows = getNavigableReviewRows(state.plan);
  if (rows.length === 0) return state;

  const safeCursor = Math.max(0, Math.min(state.cursor, rows.length - 1));
  if (action === "up") {
    return {
      ...state,
      cursor: (safeCursor - 1 + rows.length) % rows.length,
      warning: null,
    };
  }
  if (action === "down") {
    return {
      ...state,
      cursor: (safeCursor + 1) % rows.length,
      warning: null,
    };
  }

  const target = rows[safeCursor];
  if (!target) return state;

  if (action === "toggle_exclude") {
    const nextExcluded = new Set(state.excludedKeys);
    if (nextExcluded.has(target.key)) {
      nextExcluded.delete(target.key);
    } else {
      nextExcluded.add(target.key);
    }
    return { ...state, excludedKeys: nextExcluded, warning: null };
  }

  // toggle_done (Space) on checklist rows
  if (target.kind === "create_checklist") {
    const nextPlan = structuredClone(state.plan);
    const step = nextPlan.create_tasks[target.taskIdx]?.checklist[target.checkIdx];
    if (!step) return state;
    const nextExcluded = new Set(state.excludedKeys);
    if (nextExcluded.has(target.key)) {
      nextExcluded.delete(target.key);
      return { ...state, plan: nextPlan, excludedKeys: nextExcluded, warning: null };
    }
    step.done = !step.done;
    return { ...state, plan: nextPlan, warning: null };
  }

  if (target.kind === "update_checklist") {
    const nextPlan = structuredClone(state.plan);
    const step = nextPlan.update_tasks[target.updateIdx]?.add_checklist[target.checkIdx];
    if (!step) return state;
    const nextExcluded = new Set(state.excludedKeys);
    if (nextExcluded.has(target.key)) {
      nextExcluded.delete(target.key);
      return { ...state, plan: nextPlan, excludedKeys: nextExcluded, warning: null };
    }
    step.done = !step.done;
    return { ...state, plan: nextPlan, warning: null };
  }

  return state;
}

export function applyReviewEditsToPlan(state: ReviewState): StagedWritePlan {
  const { plan, excludedKeys } = state;

  const create_tasks: StagedTask[] = [];
  plan.create_tasks.forEach((task, taskIdx) => {
    if (excludedKeys.has(`ct:${taskIdx}`)) return;
    const checklist = task.checklist.filter((_s, ci) => !excludedKeys.has(`cc:${taskIdx}:${ci}`));
    create_tasks.push({ ...structuredClone(task), checklist });
  });

  const update_tasks: StagedUpdate[] = [];
  plan.update_tasks.forEach((upd, updateIdx) => {
    if (excludedKeys.has(`ut:${updateIdx}`)) return;
    const add_checklist = upd.add_checklist.filter(
      (_s, ci) => !excludedKeys.has(`uc:${updateIdx}:${ci}`),
    );
    const hasFieldChange =
      upd.title !== undefined ||
      upd.status !== undefined ||
      upd.priority !== undefined ||
      upd.blocker_note !== undefined ||
      upd.due_at !== undefined ||
      upd.defer_until !== undefined ||
      upd.scheduled_at !== undefined ||
      upd.notes !== undefined;
    if (!hasFieldChange && add_checklist.length === 0 && upd.add_blocked_by_refs.length === 0) {
      return;
    }
    update_tasks.push({ ...structuredClone(upd), add_checklist });
  });

  const create_milestones: StagedMilestone[] = [];
  plan.create_milestones.forEach((ms, msIdx) => {
    if (excludedKeys.has(`ms:${msIdx}`)) return;
    create_milestones.push(structuredClone(ms));
  });

  const create_project =
    plan.create_project && (create_tasks.length > 0 || create_milestones.length > 0)
      ? structuredClone(plan.create_project)
      : null;

  return {
    note: plan.note,
    create_project,
    create_tasks,
    update_tasks,
    create_milestones,
  };
}

export function renderReviewLines(
  state: ReviewState,
  config: SlatuiConfig,
  _now: Date,
  lang: PromptLanguage,
  options: { finalStatic?: boolean; useColor?: boolean; columns?: number } = {},
): string[] {
  const isZh = lang === "zh";
  const finalStatic = Boolean(options.finalStatic);
  const cols = options.columns ?? 80;
  const s = createAnsiStyler(options.useColor ?? true);
  const styleExcluded = (text: string) => `${s.dim}${s.strike}${text}${s.reset}`;
  const styleFocused = (prefix: string, body: string) =>
    `${s.bold}${s.cyan}${prefix}${s.reset}${s.bold}${body}${s.reset}`;
  const formatExcludedLine = (indent: string, isFocused: boolean, body: string) =>
    isFocused
      ? `${indent}${s.cyan}❯ ${s.reset}${styleExcluded(body)}`
      : `${indent}  ${styleExcluded(body)}`;
  const formatTreeLine = (isFocused: boolean, treePrefix: string, body: string) =>
    isFocused
      ? `${s.bold}${s.cyan}❯ ${s.reset}${treePrefix}${s.bold}${body}${s.reset}`
      : `  ${treePrefix}${body}`;
  const formatTreeExcludedLine = (isFocused: boolean, treePrefix: string, body: string) => {
    const gutter = isFocused ? `${s.cyan}❯ ${s.reset}` : "  ";
    return `${gutter}${treePrefix}${styleExcluded(body)}`;
  };
  const { plan, excludedKeys } = state;
  const navRows = getNavigableReviewRows(plan);
  const safeCursor =
    navRows.length > 0 ? Math.max(0, Math.min(state.cursor, navRows.length - 1)) : 0;
  const focused = finalStatic ? undefined : navRows[safeCursor];
  const focusedKey = focused?.key ?? "";
  const isChecklistFocused =
    focused?.kind === "create_checklist" || focused?.kind === "update_checklist";

  const effective = applyReviewEditsToPlan(state);
  const effectiveCount =
    (effective.create_project ? 1 : 0) +
    effective.create_tasks.length +
    effective.update_tasks.length +
    effective.create_milestones.length;

  const layout = computeTreeLayout(plan);
  const useTree = layout.useTree;

  const layoutName = useTree ? (isZh ? "树形 · " : "tree · ") : "";
  const count = isZh ? `${effectiveCount} 项` : String(effectiveCount);
  const title = isZh ? "确认方案" : "Review changes";
  const lines = [`${s.cyan}${s.bold}${title}${s.reset}  ${s.dim}${layoutName}${count}${s.reset}`];

  const renderSingleMilestone = (
    ms: StagedMilestone,
    index: number,
    prefix: string,
    tree = false,
  ) => {
    const key = `ms:${index}`;
    const selected = key === focusedKey;
    const excluded = excludedKeys.has(key);
    const area = tree ? undefined : formatAreaDisplay(config, ms.area_key, lang);
    const marker = excluded ? "[×] " : tree ? "" : "+ ";
    const suffix = excluded ? (isZh ? " (已剔除)" : " (excluded)") : "";
    const label = formatMilestoneLine(ms, lang, { tree, areaLabel: area });
    const line = `${prefix}${marker}${label}${suffix}`;
    const compact = Bun.stringWidth(line) + 2 <= cols;
    const title = `${tree ? "◆ " : ""}${isZh ? "里程碑" : "Milestone"} ${ms.venue}${area ? ` [${area}]` : ""}`;
    const body = compact ? line : `${prefix}${marker}${title}${suffix}`;
    lines.push(
      excluded ? formatExcludedLine("", selected, body) : formatTreeLine(selected, "", body),
    );
    if (!compact) {
      const table = deadlineTable([ms], ms.timezone, lang, cols - 4, s);
      lines.push(`    ${s.dim}${table.zones}${s.reset}`);
      for (const part of table.rows[0] ?? []) {
        lines.push(`    ${excluded ? styleExcluded(stripAnsi(part)) : part}`);
      }
    }
  };

  const renderTaskDetails = (
    t: StagedTask,
    taskIdx: number,
    indent: string,
    parentExcluded: boolean,
  ) => {
    const meta: string[] = [];
    if (!useTree) {
      const projBadge = t.target_project_ref
        ? formatProjectRefBadge(t.target_project_ref)
        : plan.create_project
          ? `@${plan.create_project.slug}`
          : null;
      if (projBadge) meta.push(isZh ? `项目:${projBadge}` : `proj:${projBadge}`);
    }
    if (t.status !== "backlog") {
      meta.push(isZh ? `状态:${STATUS_LABEL_ZH[t.status]}` : `status:${t.status}`);
    }
    if (t.priority !== "med") {
      meta.push(isZh ? `优先级:${PRIORITY_LABEL_ZH[t.priority]}` : `p:${t.priority}`);
    }
    if (t.scheduled_at) {
      meta.push(
        isZh
          ? `日程:${formatPreviewTime(t.scheduled_at, "zh")}`
          : `sched:${formatPreviewTime(t.scheduled_at, "en")}`,
      );
    }
    if (t.due_at) {
      meta.push(
        isZh
          ? `截止:${formatPreviewTime(t.due_at, "zh")}`
          : `due:${formatPreviewTime(t.due_at, "en")}`,
      );
    }
    if (t.defer_until) {
      meta.push(
        isZh
          ? `延后至:${formatPreviewTime(t.defer_until, "zh")}`
          : `defer:${formatPreviewTime(t.defer_until, "en")}`,
      );
    }
    if (t.recurrence) {
      meta.push(isZh ? `重复:${RECURRENCE_LABEL_ZH[t.recurrence]}` : `recur:+${t.recurrence}`);
    }
    if (t.external_ref) meta.push(isZh ? `关联:${t.external_ref}` : `ref:${t.external_ref}`);
    if (t.blocked_by_refs.length > 0) {
      meta.push(
        isZh
          ? `前置:[${t.blocked_by_refs.join("、")}]`
          : `blocked_by:[${t.blocked_by_refs.join(", ")}]`,
      );
    }
    if (meta.length > 0) {
      lines.push(`${s.dim}${useTree ? "  " : ""}${indent}${meta.join(" · ")}${s.reset}`);
    }
    if (t.blocker_note?.trim()) {
      lines.push(
        `${s.dim}${useTree ? "  " : ""}${indent}${isZh ? "等待原因" : "wait"}: ${t.blocker_note.trim()}${s.reset}`,
      );
    }
    if (t.notes.trim()) {
      const compact = t.notes.replace(/\s+/g, " ").trim();
      const short = compact.length > 100 ? `${compact.slice(0, 99)}…` : compact;
      lines.push(
        `${s.dim}${useTree ? "  " : ""}${indent}${isZh ? "备注" : "notes"}: ${short}${s.reset}`,
      );
    }
    t.checklist.forEach((step, ci) => {
      const cKey = `cc:${taskIdx}:${ci}`;
      const isFocused = cKey === focusedKey;
      const isExcluded = excludedKeys.has(cKey) || parentExcluded;
      if (isExcluded) {
        const suffix = excludedKeys.has(cKey) ? (isZh ? " (已剔除)" : " (excluded)") : "";
        const body = `[-] ${step.title}${suffix}`;
        lines.push(
          useTree
            ? formatTreeExcludedLine(isFocused, indent, body)
            : formatExcludedLine(indent, isFocused, body),
        );
      } else {
        const mark = step.done ? `${s.green}[x]${s.reset}` : "[ ]";
        const body = `${mark} ${step.title}`;
        lines.push(
          useTree
            ? formatTreeLine(isFocused, indent, body)
            : isFocused
              ? styleFocused(`${indent}❯ `, body)
              : `${indent}  ${body}`,
        );
      }
    });
  };

  if (useTree) {
    for (const proj of layout.projects) {
      const projHasActive =
        proj.taskIndices.some((ti) => !excludedKeys.has(`ct:${ti}`)) ||
        proj.msIndices.some((mi) => !excludedKeys.has(`ms:${mi}`));
      if (proj.isCreated && plan.create_project) {
        const p = plan.create_project;
        const areaDisp = formatAreaDisplay(config, p.area_key, lang);
        const header =
          p.existing_seq_id !== null
            ? isZh
              ? `  = 项目 @${p.slug} (#${p.existing_seq_id}) [${areaDisp}]`
              : `  = Project @${p.slug} (#${p.existing_seq_id}) [${areaDisp}]`
            : isZh
              ? `  + 项目 ${p.title} @${p.slug} [${areaDisp}]`
              : `  + Project ${p.title} @${p.slug} [${areaDisp}]`;
        lines.push(projHasActive ? header : styleExcluded(header));
      } else {
        const areaDisp = proj.sampleTask
          ? formatAreaDisplay(config, proj.sampleTask.area_key, lang)
          : "";
        const header = isZh
          ? `  = 项目 ${proj.projKey}${areaDisp ? ` [${areaDisp}]` : ""}`
          : `  = Project ${proj.projKey}${areaDisp ? ` [${areaDisp}]` : ""}`;
        lines.push(projHasActive ? header : styleExcluded(header));
      }

      for (let bi = 0; bi < proj.branches.length; bi += 1) {
        const b = proj.branches[bi];
        if (!b) continue;
        // Group consecutive milestones sharing the same (venue, timezone) under one header.
        if (b.kind === "ms") {
          const group: Array<{ ms: StagedMilestone; msIdx: number }> = [
            { ms: b.ms, msIdx: b.msIdx },
          ];
          while (bi + 1 < proj.branches.length) {
            const next = proj.branches[bi + 1];
            if (
              next?.kind === "ms" &&
              next.ms.venue === b.ms.venue &&
              next.ms.timezone === b.ms.timezone &&
              next.ms.area_key === b.ms.area_key
            ) {
              group.push({ ms: next.ms, msIdx: next.msIdx });
              bi += 1;
            } else {
              break;
            }
          }
          const isLastGroup = bi === proj.branches.length - 1;
          const branch = isLastGroup ? "└─" : "├─";
          const cont = isLastGroup ? "   " : "│  ";

          if (group.length === 1) {
            renderSingleMilestone(b.ms, b.msIdx, `${branch} `, true);
            continue;
          }

          const table = deadlineTable(
            group.map((g) => g.ms),
            b.ms.timezone,
            lang,
            cols - 8,
            s,
          );
          const groupActive = group.some((g) => !excludedKeys.has(`ms:${g.msIdx}`));
          const title = `  ${branch} ◆ ${isZh ? "里程碑" : "Milestones"} ${b.ms.venue}`;
          const suffix = isZh ? `（${table.zones}）` : ` (${table.zones})`;
          const header =
            Bun.stringWidth(title + suffix) <= cols
              ? [title + suffix]
              : [title, `  ${cont}${table.zones}`];
          for (const text of header) lines.push(groupActive ? text : styleExcluded(text));
          group.forEach(({ ms, msIdx }, i) => {
            const key = `ms:${msIdx}`;
            const selected = key === focusedKey;
            const excluded = excludedKeys.has(key);
            const last = i === group.length - 1;
            const prefix = last ? "└─ " : "├─ ";
            const [line = "", ...continuation] = table.rows[i] ?? [];
            if (excluded) {
              const phase = isZh ? PHASE_LABEL_ZH[ms.phase] : PHASE_LABEL_EN[ms.phase];
              const label = `${prefix}[×] ${phase} ${isZh ? "(已剔除)" : "(excluded)"}`;
              lines.push(formatTreeExcludedLine(selected, cont, label));
            } else {
              lines.push(
                formatTreeLine(selected, cont, prefix + (selected ? stripAnsi(line) : line)),
              );
              for (const extra of continuation)
                lines.push(`  ${cont}${last ? "   " : "│  "}${extra}`);
            }
          });
          continue;
        }

        const isLast = bi === proj.branches.length - 1;
        const branch = isLast ? "└─" : "├─";
        const cont = isLast ? "   " : "│  ";
        if (b.kind === "stage") {
          lines.push(`  ${branch} ${isZh ? `阶段：${b.title}` : `Stage: ${b.title}`}`);
          b.items.forEach((e, ti) => {
            const tLast = ti === b.items.length - 1;
            const tBranch = tLast ? "└─" : "├─";
            const tCont = tLast ? "   " : "│  ";
            const tKey = `ct:${e.taskIdx}`;
            const isFocused = tKey === focusedKey;
            const isExcluded = excludedKeys.has(tKey);
            const kindDisp = formatKindDisplay(e.task.kind, lang);
            if (isExcluded) {
              const exclSuffix = isZh ? " (已剔除)" : " (excluded)";
              lines.push(
                formatTreeExcludedLine(
                  isFocused,
                  cont,
                  `${tBranch} [×] [${kindDisp}] ${e.task.title}${exclSuffix}`,
                ),
              );
            } else {
              const body = `${tBranch} + ${kindDisp}  ${e.task.title}`;
              lines.push(formatTreeLine(isFocused, cont, body));
            }
            renderTaskDetails(e.task, e.taskIdx, `${cont}${tCont}  `, isExcluded);
          });
        } else {
          const tKey = `ct:${b.taskIdx}`;
          const isFocused = tKey === focusedKey;
          const isExcluded = excludedKeys.has(tKey);
          const kindDisp = formatKindDisplay(b.task.kind, lang);
          if (isExcluded) {
            const exclSuffix = isZh ? " (已剔除)" : " (excluded)";
            lines.push(
              formatTreeExcludedLine(
                isFocused,
                "",
                `${branch} [×] [${kindDisp}] ${b.task.title}${exclSuffix}`,
              ),
            );
          } else {
            const body = `${branch} + ${kindDisp}  ${b.task.title}`;
            lines.push(formatTreeLine(isFocused, "", body));
          }
          renderTaskDetails(b.task, b.taskIdx, `${cont}  `, isExcluded);
        }
      }
    }

    for (const e of layout.standaloneTasks) {
      const tKey = `ct:${e.taskIdx}`;
      const isFocused = tKey === focusedKey;
      const isExcluded = excludedKeys.has(tKey);
      const areaDisp = formatAreaDisplay(config, e.task.area_key, lang);
      const kindDisp = formatKindDisplay(e.task.kind, lang);
      if (isExcluded) {
        const exclSuffix = isZh ? " (已剔除)" : " (excluded)";
        lines.push(
          formatTreeExcludedLine(
            isFocused,
            "",
            `[×] [${areaDisp} · ${kindDisp}] ${e.task.title}${exclSuffix}`,
          ),
        );
      } else {
        lines.push(formatTreeLine(isFocused, "", `+ [${areaDisp} · ${kindDisp}] ${e.task.title}`));
      }
      renderTaskDetails(e.task, e.taskIdx, "    ", isExcluded);
    }

    for (const e of layout.standaloneMs) {
      renderSingleMilestone(e.ms, e.msIdx, "");
    }
  } else {
    let idx = 1;
    for (const e of layout.standaloneTasks) {
      const t = e.task;
      const taskIdx = e.taskIdx;
      const tKey = `ct:${taskIdx}`;
      const isFocused = tKey === focusedKey;
      const isExcluded = excludedKeys.has(tKey);
      const areaDisp = formatAreaDisplay(config, t.area_key, lang);
      const kindDisp = formatKindDisplay(t.kind, lang);
      const label = isZh
        ? `任务 [${areaDisp} · ${kindDisp}] ${t.title}`
        : `Task [${areaDisp} · ${kindDisp}] ${t.title}`;
      if (isExcluded) {
        const exclSuffix = isZh ? " (已剔除)" : " (excluded)";
        lines.push(formatExcludedLine("", isFocused, `${idx}. [×] ${label}${exclSuffix}`));
      } else {
        lines.push(isFocused ? styleFocused("❯ ", `${idx}. + ${label}`) : `  ${idx}. + ${label}`);
      }
      renderTaskDetails(t, taskIdx, "      ", isExcluded);
      idx += 1;
    }
  }

  // Updates & (for flat mode) milestones
  let updIdxDisplay = useTree ? 1 : plan.create_tasks.length + 1;
  plan.update_tasks.forEach((u, updateIdx) => {
    const uKey = `ut:${updateIdx}`;
    const isFocused = uKey === focusedKey;
    const isExcluded = excludedKeys.has(uKey);
    const label = isZh
      ? `更新 #${u.target_seq_id} 「${u.target_title}」`
      : `Update #${u.target_seq_id} "${u.target_title}"`;
    if (isExcluded) {
      const exclSuffix = isZh ? " (已剔除)" : " (excluded)";
      lines.push(formatExcludedLine("", isFocused, `${updIdxDisplay}. [×] ${label}${exclSuffix}`));
    } else {
      lines.push(
        isFocused
          ? styleFocused("❯ ", `${updIdxDisplay}. [~] ${label}`)
          : `  ${updIdxDisplay}. [~] ${label}`,
      );
    }

    const activeChecklistCount = u.add_checklist.filter(
      (_s, ci) => !excludedKeys.has(`uc:${updateIdx}:${ci}`),
    ).length;
    const diffs: string[] = [];
    if (u.title !== undefined) diffs.push(isZh ? `标题 → 「${u.title}」` : `title → "${u.title}"`);
    if (u.status !== undefined) {
      diffs.push(
        isZh
          ? `状态: ${STATUS_LABEL_ZH[u.current_status]} → ${STATUS_LABEL_ZH[u.status]}`
          : `status: ${u.current_status} → ${u.status}`,
      );
    }
    if (u.priority !== undefined) {
      diffs.push(isZh ? `优先级 → ${PRIORITY_LABEL_ZH[u.priority]}` : `p → ${u.priority}`);
    }
    if (u.scheduled_at !== undefined) {
      diffs.push(
        isZh
          ? `日程 → ${u.scheduled_at ? formatPreviewTime(u.scheduled_at, "zh") : "已清空"}`
          : `sched → ${u.scheduled_at ? formatPreviewTime(u.scheduled_at, "en") : "(clear)"}`,
      );
    }
    if (u.due_at !== undefined) {
      diffs.push(
        isZh
          ? `截止 → ${u.due_at ? formatPreviewTime(u.due_at, "zh") : "已清空"}`
          : `due → ${u.due_at ? formatPreviewTime(u.due_at, "en") : "(clear)"}`,
      );
    }
    if (u.defer_until !== undefined) {
      diffs.push(
        isZh
          ? `延后至 → ${u.defer_until ? formatPreviewTime(u.defer_until, "zh") : "已清空"}`
          : `defer → ${u.defer_until ? formatPreviewTime(u.defer_until, "en") : "(clear)"}`,
      );
    }
    if (u.blocker_note !== undefined) {
      diffs.push(
        isZh ? `等待原因 → ${u.blocker_note || "已清空"}` : `wait → ${u.blocker_note || "(clear)"}`,
      );
    }
    if (u.notes !== undefined) diffs.push(isZh ? "已更新备注" : "notes updated");
    if (activeChecklistCount > 0) {
      diffs.push(
        isZh ? `新增 ${activeChecklistCount} 项子步骤` : `+${activeChecklistCount} checklist`,
      );
    }
    if (u.add_blocked_by_refs.length > 0) {
      diffs.push(
        isZh
          ? `新增前置 [${u.add_blocked_by_refs.join("、")}]`
          : `+blocked_by [${u.add_blocked_by_refs.join(", ")}]`,
      );
    }
    if (diffs.length > 0) {
      lines.push(`${s.dim}      ${diffs.join(" · ")}${s.reset}`);
    }
    u.add_checklist.forEach((step, ci) => {
      const cKey = `uc:${updateIdx}:${ci}`;
      const cFocused = cKey === focusedKey;
      const cExcluded = excludedKeys.has(cKey) || isExcluded;
      if (cExcluded) {
        const suffix = excludedKeys.has(cKey) ? (isZh ? " (已剔除)" : " (excluded)") : "";
        lines.push(formatExcludedLine("      ", cFocused, `[-] ${step.title}${suffix}`));
      } else {
        const mark = step.done ? `${s.green}[x]${s.reset}` : "[ ]";
        const body = `${mark} ${step.title}`;
        lines.push(cFocused ? styleFocused("      ❯ ", body) : `        ${body}`);
      }
    });
    updIdxDisplay += 1;
  });

  if (!useTree) {
    plan.create_milestones.forEach((ms, msIdx) => {
      renderSingleMilestone(ms, msIdx, `${updIdxDisplay}. `);
      updIdxDisplay += 1;
    });
  }

  if (plan.note?.trim()) {
    const note = Bun.wrapAnsi(
      `${isZh ? "说明" : "Note"}  ${plan.note.trim()}`,
      Math.max(1, cols - 2),
    );
    for (const line of note.split("\n")) lines.push(`  ${s.dim}${line}${s.reset}`);
  }
  if (state.warning && !finalStatic) {
    lines.push(`${s.yellow}  ${state.warning}${s.reset}`);
  }
  if (!finalStatic) {
    lines.push("");
    const hints: [string, string][] = [["↑/↓", isZh ? "移动" : "move"]];
    if (isChecklistFocused) hints.push(["Space", isZh ? "勾选完成" : "toggle"]);
    hints.push(
      ["d", isZh ? "剔除/恢复" : "exclude/restore"],
      ["Enter", isZh ? "确认" : "confirm"],
      ["r", isZh ? "修改" : "revise"],
      ["i", isZh ? "收件箱" : "inbox"],
      ["n/Esc", isZh ? "取消" : "cancel"],
    );
    lines.push(...formatActionHints(hints, cols, s));
  }
  return lines;
}

export async function runInteractiveReviewPlan(
  plan: StagedWritePlan,
  config: SlatuiConfig,
  opts: {
    input: TtyReadable;
    output: TtyWritable;
    now?: Date;
    lang?: PromptLanguage;
  },
): Promise<PlanReviewDecision> {
  const lang = opts.lang ?? "en";
  const isZh = lang === "zh";
  const now = opts.now ?? new Date();
  let state = createReviewState(plan);
  const renderer = new InlineRenderer(opts.output);
  const renderOpts = () => ({
    useColor: shouldUseAnsi(opts.output),
    columns: opts.output.columns ?? 80,
  });

  opts.output.write("\n");
  renderer.begin();
  try {
    return await withRawMode(opts.input, async (nextKey, suspend, resume) => {
      renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));

      while (true) {
        const key = await nextKey();

        if (key.kind === "ctrl_c" || key.kind === "ctrl_d" || key.kind === "escape") {
          renderer.render(
            renderReviewLines(state, config, now, lang, { ...renderOpts(), finalStatic: true }),
          );
          return { action: "no" };
        }
        if (key.kind === "up" || key.kind === "shift_tab") {
          state = reduceReviewState(state, "up");
          renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
          continue;
        }
        if (key.kind === "down" || key.kind === "tab") {
          state = reduceReviewState(state, "down");
          renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
          continue;
        }
        if (key.kind === "space") {
          state = reduceReviewState(state, "toggle_done");
          renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
          continue;
        }
        if (key.kind === "backspace" || key.kind === "delete") {
          state = reduceReviewState(state, "toggle_exclude");
          renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
          continue;
        }
        if (key.kind === "enter") {
          const edited = applyReviewEditsToPlan(state);
          if (!hasStagedMutations(edited)) {
            state = {
              ...state,
              warning: isZh
                ? "所有项均已剔除；按 d 恢复至少一项，或按 n/Esc 取消。"
                : "All items are excluded; press d to restore one, or n/Esc to cancel.",
            };
            renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
            continue;
          }
          renderer.clear();
          return { action: "yes", plan: edited };
        }
        if (key.kind === "char") {
          const lower = key.char.toLowerCase();
          if (lower === "d") {
            state = reduceReviewState(state, "toggle_exclude");
            renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
            continue;
          }
          if (lower === "y") {
            const edited = applyReviewEditsToPlan(state);
            if (!hasStagedMutations(edited)) {
              state = {
                ...state,
                warning: isZh
                  ? "所有项均已剔除；按 d 恢复至少一项，或按 n/Esc 取消。"
                  : "All items are excluded; press d to restore one, or n/Esc to cancel.",
              };
              renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
              continue;
            }
            renderer.clear();
            return { action: "yes", plan: edited };
          }
          if (lower === "i") {
            const edited = applyReviewEditsToPlan(state);
            if (!hasStagedMutations(edited)) {
              state = {
                ...state,
                warning: isZh
                  ? "所有项均已剔除；按 d 恢复至少一项，或按 n/Esc 取消。"
                  : "All items are excluded; press d to restore one, or n/Esc to cancel.",
              };
              renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
              continue;
            }
            renderer.clear();
            return { action: "inbox", plan: edited };
          }
          if (lower === "n" || lower === "q") {
            renderer.render(
              renderReviewLines(state, config, now, lang, { ...renderOpts(), finalStatic: true }),
            );
            return { action: "no" };
          }
          if (lower === "r" || key.char === "/") {
            renderer.clear();
            renderer.end();
            suspend();
            opts.output.write(isZh ? "修改意见（直接回车返回）\n" : "Revise (Enter to go back)\n");
            const feedback = await readSingleLine(opts.input, opts.output, "> ");
            if (feedback === null) return { action: "no" };
            const trimmed = feedback.trim();
            if (trimmed) {
              return { action: "revise", feedback: trimmed, plan: applyReviewEditsToPlan(state) };
            }
            resume();
            renderer.begin();
            renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
          }
          continue;
        }
        if (key.kind === "text") {
          const edited = applyReviewEditsToPlan(state);
          renderer.clear();
          if (key.submitted && key.text.trim()) {
            return { action: "revise", feedback: key.text.trim(), plan: edited };
          }
          renderer.end();
          suspend();
          opts.output.write(isZh ? "修改意见（直接回车返回）\n" : "Revise (Enter to go back)\n");
          const feedback = await readSingleLine(opts.input, opts.output, "> ", key.text);
          if (feedback === null) return { action: "no" };
          const trimmed = feedback.trim();
          if (trimmed) {
            return { action: "revise", feedback: trimmed, plan: edited };
          }
          resume();
          renderer.begin();
          renderer.render(renderReviewLines(state, config, now, lang, renderOpts()));
        }
      }
    });
  } finally {
    renderer.end();
  }
}

// ---------- Clarification Quick-Pick State & Runner ----------

function normalizeQuestionItems(request: ClarificationRequest): ClarificationQuestionItem[] {
  if (request.items && request.items.length > 0) {
    return request.items;
  }
  return request.questions.map((text) => ({ text }));
}

export async function runInteractiveClarification(
  request: ClarificationRequest,
  lang: PromptLanguage,
  opts: {
    input: TtyReadable;
    output: TtyWritable;
  },
): Promise<ClarificationAnswer> {
  const isZh = lang === "zh";
  const items = normalizeQuestionItems(request);
  const completedLines: string[] = [];
  const slotAnswers: Record<string, string> = {};
  const textParts: string[] = [];
  let usedFreeform = false;

  const useColor = shouldUseAnsi(opts.output);
  const s = createAnsiStyler(useColor);
  const renderer = new InlineRenderer(opts.output);
  const renderReasonLines = (): string[] => {
    if (request.conference) {
      return formatConferenceScheduleLines(request.conference, lang, {
        columns: opts.output.columns ?? 80,
        useColor,
      });
    }
    if (request.reason?.trim()) {
      return [`${s.bold}${request.reason.trim()}${s.reset}`];
    }
    return [];
  };

  const renderPicker = (
    qIdx: number,
    qItem: ClarificationQuestionItem,
    options: ClarificationOption[],
    cursor: number,
    checkedIdx: number | null,
  ): string[] => {
    const lines: string[] = [...renderReasonLines()];
    for (const done of completedLines) {
      lines.push(`${s.green}✓${s.reset} ${s.dim}${done}${s.reset}`);
    }
    lines.push(`${s.bold}${qIdx + 1}/${items.length}. ${qItem.text}${s.reset}`);
    const customLabel = isZh ? "自定义输入 / 补充更多细节..." : "Custom input / more details...";
    const allRows = [...options.map((o) => o.label), customLabel];
    allRows.forEach((label, idx) => {
      const isFocused = idx === cursor;
      const isCustom = idx === options.length;
      const prefix = isFocused ? `${s.cyan}❯ ${s.reset}` : "  ";
      if (isCustom) {
        const body = `${s.dim}${label}${s.reset}`;
        lines.push(`  ${prefix}${isFocused ? `${s.bold}${label}${s.reset}` : body}`);
      } else {
        const mark = idx === checkedIdx ? `${s.green}[x]${s.reset}` : "[ ]";
        const body = `${mark} ${label}`;
        lines.push(`  ${prefix}${isFocused ? `${s.bold}${body}${s.reset}` : body}`);
      }
    });
    lines.push("");
    lines.push(
      ...formatActionHints(
        [
          ["↑/↓", isZh ? "移动" : "move"],
          ["Space", isZh ? "勾选" : "check"],
          ["Enter", isZh ? "确认" : "confirm"],
          ["t", isZh ? "自由输入" : "freeform"],
          ["s", isZh ? "跳过" : "skip"],
          ["q/Esc", isZh ? "取消" : "cancel"],
        ],
        opts.output.columns ?? 80,
        s,
      ),
    );
    return lines;
  };

  opts.output.write("\n");
  for (let qi = 0; qi < items.length; qi += 1) {
    const qItem = items[qi];
    if (!qItem) continue;

    if (!qItem.options || qItem.options.length === 0) {
      renderer.clear();
      renderer.end();
      if (qi === 0) {
        const reasonLines = renderReasonLines();
        if (reasonLines.length > 0) {
          opts.output.write(`${reasonLines.join("\n")}\n\n`);
        }
      } else if (completedLines.length > 0) {
        opts.output.write(
          `${s.green}✓${s.reset} ${s.dim}${completedLines[completedLines.length - 1]}${s.reset}\n`,
        );
      }
      opts.output.write(`  ${s.bold}${qi + 1}/${items.length}. ${qItem.text}${s.reset}\n`);
      opts.output.write(
        `${s.dim}${
          isZh
            ? qItem.allowTbd
              ? "直接回车待定/跳过 · q 取消"
              : "直接回车跳过 · q 取消"
            : qItem.allowTbd
              ? "Enter for TBD/skip · q to cancel"
              : "Enter to skip · q to cancel"
        }${s.reset}\n`,
      );
      const ans = await readSingleLine(opts.input, opts.output, `${s.cyan}> ${s.reset}`);
      if (ans === null) return { action: "cancel" };
      const trimmed = ans.trim();
      const lower = trimmed.toLowerCase();
      if (lower === "q" || lower === "quit" || lower === "cancel" || lower === "取消") {
        return { action: "cancel" };
      }
      if (!trimmed) {
        if (items.length === 1) {
          return { action: "skip" };
        }
        if (qItem.allowTbd && qItem.slotKey) {
          slotAnswers[qItem.slotKey] = "tbd";
          completedLines.push(`${qi + 1}. ${qItem.text}: ${isZh ? "待定" : "TBD"}`);
        }
        continue;
      }
      usedFreeform = true;
      textParts.push(`${qItem.text} ${trimmed}`);
      completedLines.push(`${qi + 1}. ${qItem.text}: ${trimmed}`);
      continue;
    }

    const qOptions = qItem.options;
    const totalRows = qOptions.length + 1; // +1 for "Custom input..."
    let cursor = 0;
    let checkedIdx: number | null = null;
    renderer.begin();

    const outcome = await withRawMode<
      | { kind: "cancel" }
      | { kind: "skip" }
      | { kind: "freeform_all"; text: string }
      | { kind: "selected"; opt: ClarificationOption }
      | { kind: "custom"; text: string }
    >(opts.input, async (nextKey, suspend, resume) => {
      renderer.render(renderPicker(qi, qItem, qOptions, cursor, checkedIdx));

      while (true) {
        const key = await nextKey();
        if (key.kind === "ctrl_c" || key.kind === "ctrl_d" || key.kind === "escape") {
          return { kind: "cancel" };
        }
        if (key.kind === "up" || key.kind === "shift_tab") {
          cursor = (cursor - 1 + totalRows) % totalRows;
          renderer.render(renderPicker(qi, qItem, qOptions, cursor, checkedIdx));
          continue;
        }
        if (key.kind === "down" || key.kind === "tab") {
          cursor = (cursor + 1) % totalRows;
          renderer.render(renderPicker(qi, qItem, qOptions, cursor, checkedIdx));
          continue;
        }
        if (key.kind === "space") {
          if (cursor < qOptions.length) {
            checkedIdx = checkedIdx === cursor ? null : cursor;
            renderer.render(renderPicker(qi, qItem, qOptions, cursor, checkedIdx));
          }
          continue;
        }
        if (key.kind === "enter") {
          if (cursor === qOptions.length && checkedIdx === null) {
            renderer.end();
            suspend();
            opts.output.write(isZh ? "自定义回答\n" : "Custom reply\n");
            const ans = await readSingleLine(opts.input, opts.output, "> ");
            if (ans === null) return { kind: "cancel" };
            const trimmed = ans.trim();
            if (!trimmed) {
              resume();
              renderer.begin();
              renderer.render(renderPicker(qi, qItem, qOptions, cursor, checkedIdx));
              continue;
            }
            return { kind: "custom", text: trimmed };
          }
          const chosenIdx = checkedIdx ?? cursor;
          const opt = qOptions[chosenIdx];
          if (opt) {
            return { kind: "selected", opt };
          }
          continue;
        }
        if (key.kind === "char") {
          const lower = key.char.toLowerCase();
          if (lower === "s") return { kind: "skip" };
          if (lower === "q") return { kind: "cancel" };
          if (lower === "t") {
            renderer.end();
            suspend();
            opts.output.write(
              isZh ? "直接用一句话补充全部信息\n" : "Reply freely to answer remaining questions\n",
            );
            const ans = await readSingleLine(opts.input, opts.output, "> ");
            if (ans === null) return { kind: "cancel" };
            const trimmed = ans.trim();
            if (!trimmed) {
              resume();
              renderer.begin();
              renderer.render(renderPicker(qi, qItem, qOptions, cursor, checkedIdx));
              continue;
            }
            return { kind: "freeform_all", text: trimmed };
          }
          continue;
        }
        if (key.kind === "text") {
          if (key.submitted && key.text.trim()) {
            return { kind: "freeform_all", text: key.text.trim() };
          }
          renderer.end();
          suspend();
          opts.output.write(
            isZh ? "直接用一句话补充全部信息\n" : "Reply freely to answer remaining questions\n",
          );
          const ans = await readSingleLine(opts.input, opts.output, "> ", key.text);
          if (ans === null) return { kind: "cancel" };
          const trimmed = ans.trim();
          if (!trimmed) {
            resume();
            renderer.begin();
            renderer.render(renderPicker(qi, qItem, qOptions, cursor, checkedIdx));
            continue;
          }
          return { kind: "freeform_all", text: trimmed };
        }
      }
    }).finally(() => {
      renderer.end();
    });

    if (outcome.kind === "cancel") {
      renderer.clear();
      return { action: "cancel" };
    }
    if (outcome.kind === "skip") {
      renderer.clear();
      return { action: "skip" };
    }
    if (outcome.kind === "freeform_all") {
      usedFreeform = true;
      textParts.push(outcome.text);
      break;
    }
    if (outcome.kind === "custom") {
      usedFreeform = true;
      textParts.push(`${qItem.text} ${outcome.text}`);
      completedLines.push(`${qi + 1}. ${qItem.text}: ${outcome.text}`);
      continue;
    }
    const chosen = outcome.opt;
    if (qItem.slotKey && chosen.slotValue !== undefined) {
      slotAnswers[qItem.slotKey] = chosen.slotValue;
    } else {
      usedFreeform = true;
    }
    textParts.push(`${qItem.text} ${chosen.label}`);
    completedLines.push(`${qi + 1}. ${qItem.text}: ${chosen.label}`);
    // Clear current picker block so the next question redraws cleanly in place,
    // or replace the last open picker with a concise static summary of answered items.
    renderer.clear();
  }

  if (!usedFreeform && completedLines.length > 0) {
    for (const line of renderReasonLines()) {
      opts.output.write(`${line}\n`);
    }
    for (const done of completedLines) {
      opts.output.write(`${s.green}✓${s.reset} ${s.dim}${done}${s.reset}\n`);
    }
  }

  const combinedText = textParts.join("；").trim();
  if (!combinedText && Object.keys(slotAnswers).length === 0) {
    return { action: "skip" };
  }

  const hasAllDeterministicSlots =
    !usedFreeform &&
    Object.keys(slotAnswers).length > 0 &&
    Object.keys(slotAnswers).length === items.length;

  return {
    action: "answer",
    text: combinedText,
    ...(Object.keys(slotAnswers).length > 0 ? { slotAnswers } : {}),
    deterministicOnly: hasAllDeterministicSlots,
  };
}
