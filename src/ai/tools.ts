import type { Database } from "bun:sqlite";
import { type ToolSet, tool } from "ai";
import { z } from "zod";
import { DEFAULT_INTAKE_YAML, type IntakeSpec, parseIntakeYaml } from "../config/intake.ts";
import { getAreaConfig, resolveAreaPrivacy, type SlatuiConfig } from "../config/schema.ts";
import { listRecentActivity } from "../core/repos/activity.ts";
import { addChecklistItem } from "../core/repos/checklists.ts";
import { listCatalog, listWatchedConferences } from "../core/repos/conferences.ts";
import { addDependency, DependencyCycleError } from "../core/repos/deps.ts";
import {
  createInboxDraft,
  normalizeDraftTaskTimes,
  normalizeScheduleUpdate,
} from "../core/repos/inbox.ts";
import { createMilestone, listMilestones } from "../core/repos/milestones.ts";
import {
  createNode,
  getNodeById,
  getNodeBySlug,
  getNodeDetail,
  listBoardTasks,
  listNodes,
  listProjects,
  moveNodeStatus,
  resolveNodeRef,
  resolveProjectRef,
  updateNode,
} from "../core/repos/nodes.ts";
import { DraftChecklistItemSchema, normalizeDraftChecklistItem } from "../core/schemas/draft.ts";
import { buildReport } from "../core/services/report.ts";
import { formatCountdown, parseConferenceDeadline, parseTimeInput } from "../core/services/time.ts";
import type {
  MilestonePhase,
  NodePriority,
  NodeRecord,
  NodeStatus,
  RecurrenceRule,
} from "../core/types.ts";
import {
  type IntakeState,
  IntakeStateWireSchema,
  normalizeIntakeWireState,
  validateIntakeState,
} from "./intake.ts";
import { type WorkspaceScope, workspaceScope } from "./scope.ts";

export type PromptLanguage = "zh" | "en";

export function detectPromptLanguage(text: string): PromptLanguage {
  return /[\u3400-\u9FFF]/.test(text) ? "zh" : "en";
}

export interface ClarificationOption {
  label: string;
  value: string;
  slotValue?: string;
}

export interface ClarificationQuestionItem {
  text: string;
  slotKey?: string;
  allowTbd?: boolean;
  options?: ClarificationOption[];
}

export interface ClarificationRequest {
  reason: string | null;
  questions: string[];
  items?: ClarificationQuestionItem[];
}

export type ClarificationAnswer =
  | {
      action: "answer";
      text: string;
      slotAnswers?: Record<string, string>;
      deterministicOnly?: boolean;
    }
  | { action: "skip" }
  | { action: "cancel" };

export type PlanReviewDecision =
  | { action: "yes"; plan?: StagedWritePlan }
  | { action: "no" }
  | { action: "inbox"; plan?: StagedWritePlan }
  | { action: "revise"; feedback: string; plan?: StagedWritePlan };

export interface StagedProject {
  slug: string;
  title: string;
  area_key: string;
  notes: string;
  existing_seq_id: number | null;
}

export interface StagedTask {
  title: string;
  area_key: string;
  target_project_ref: string | null;
  target_stage_title: string | null;
  kind: string;
  priority: NodePriority;
  status: Exclude<NodeStatus, "done">;
  due_at: string | null;
  scheduled_at: string | null;
  defer_until: string | null;
  external_ref: string | null;
  blocker_note: string | null;
  recurrence: RecurrenceRule | null;
  notes: string;
  checklist: Array<{ title: string; done: boolean }>;
  blocked_by_refs: string[];
}

export interface StagedUpdate {
  ref: string;
  target_id: string;
  target_seq_id: number;
  target_title: string;
  target_area_key: string;
  current_status: NodeStatus;
  title?: string;
  status?: NodeStatus;
  priority?: NodePriority;
  blocker_note?: string | null;
  due_at?: string | null;
  defer_until?: string | null;
  scheduled_at?: string | null;
  notes?: string;
  add_checklist: Array<{ title: string; done: boolean }>;
  add_blocked_by_refs: string[];
}

export interface StagedMilestone {
  area_key: string;
  target_project_ref: string | null;
  venue: string;
  phase: MilestonePhase;
  deadline_at: string;
  timezone: string;
}

export interface StagedWritePlan {
  note: string | null;
  create_project: StagedProject | null;
  create_tasks: StagedTask[];
  update_tasks: StagedUpdate[];
  create_milestones: StagedMilestone[];
}

export interface StagingToolOptions {
  scope?: WorkspaceScope;
  now?: Date;
  intakeSpec?: IntakeSpec;
  onStagePlan: (plan: StagedWritePlan) => void;
  onSubmitIntake?: (state: IntakeState) => void;
  allowClarification?: boolean;
  onAskUser?: (request: ClarificationRequest) => void;
}

export function mergeStagedPlans(
  base: StagedWritePlan | null,
  incoming: StagedWritePlan,
): StagedWritePlan {
  if (!base) return incoming;
  const noteParts = [base.note?.trim(), incoming.note?.trim()].filter(Boolean) as string[];
  const mergedNote = noteParts.length > 0 ? Array.from(new Set(noteParts)).join(" ") : null;
  return {
    note: mergedNote,
    create_project: incoming.create_project ?? base.create_project,
    create_tasks: [...base.create_tasks, ...incoming.create_tasks],
    update_tasks: [...base.update_tasks, ...incoming.update_tasks],
    create_milestones: [...base.create_milestones, ...incoming.create_milestones],
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

const AREA_ALIAS_MAP: Record<string, string> = {
  research: "research",
  res: "research",
  科研: "research",
  学术: "research",
  论文: "research",
  科研项目: "research",
  oss: "oss",
  "open source": "oss",
  opensource: "oss",
  开源: "oss",
  开源项目: "oss",
  开源工程: "oss",
  life: "life",
  personal: "life",
  生活: "life",
  日常: "life",
  个人: "life",
};

export function resolveAreaAliasKey(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  return AREA_ALIAS_MAP[normalized] ?? raw.trim();
}

export function resolveAreaConfigByAlias(config: SlatuiConfig, raw: string) {
  return getAreaConfig(config, raw) ?? getAreaConfig(config, resolveAreaAliasKey(raw));
}

function normalizeAreaKey(config: SlatuiConfig, raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return config.general.default_area;
  return resolveAreaConfigByAlias(config, trimmed)?.key ?? resolveAreaAliasKey(trimmed);
}

function page<T>(rows: T[], input: { offset?: number; limit?: number }) {
  const start = input.offset ?? 0;
  const end = start + (input.limit ?? 25);
  return {
    total: rows.length,
    next_offset: end < rows.length ? end : null,
    items: rows.slice(start, end),
  };
}

const pageOptions = {
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(50).optional(),
};

const priorityRank = { urgent: 0, high: 1, med: 2, low: 3 };

function tryParseTime(
  raw: string | null | undefined,
  now: Date,
  fieldLabel: string,
  errors: string[],
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return parseTimeInput(trimmed, now);
  } catch {
    const confParsed = parseConferenceDeadline(trimmed, "AoE");
    if (confParsed) return confParsed;
    errors.push(`Invalid ${fieldLabel} timestamp "${raw}".`);
    return null;
  }
}

export function hasStagedMutations(plan: StagedWritePlan | null): boolean {
  if (!plan) return false;
  return Boolean(
    plan.create_project ||
      plan.create_tasks.length > 0 ||
      plan.update_tasks.length > 0 ||
      plan.create_milestones.length > 0,
  );
}

export function isSimpleSmartAutoCommit(plan: StagedWritePlan): boolean {
  return (
    plan.create_project === null &&
    plan.update_tasks.length === 0 &&
    plan.create_milestones.length === 0 &&
    plan.create_tasks.length >= 1 &&
    plan.create_tasks.length <= 2
  );
}

const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

const AREA_LABEL_ZH: Record<string, string> = {
  research: "科研",
  oss: "开源",
  life: "生活",
};

const KIND_LABEL_ZH: Record<string, string> = {
  meet: "会议",
  exp: "实验",
  paper: "论文",
  read: "阅读",
  code: "开发",
  pr: "PR",
  review: "评审",
  bug: "缺陷",
  release: "发版",
  errand: "事务",
  health: "健康",
  finance: "财务",
  trip: "出行",
  doc: "文档",
  misc: "常规",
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

const PHASE_LABEL_ZH: Record<MilestonePhase, string> = {
  abstract: "摘要",
  full: "全文",
  rebuttal: "返修",
  decision: "结果",
  camera_ready: "终稿",
  release: "发版",
  deadline: "截止",
  custom: "节点",
};

export function formatPreviewTime(iso: string, lang: PromptLanguage = "en"): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  const day = (lang === "zh" ? WEEKDAYS_ZH : WEEKDAYS_EN)[dt.getDay()] ?? "";
  const hh = dt.getHours();
  const mm = dt.getMinutes();
  // End-of-day sentinel (23:59:59.000) represents a date-only deadline/meeting with TBD clock time.
  if (hh === 23 && mm === 59 && dt.getSeconds() === 59 && dt.getMilliseconds() === 0) {
    return `${y}-${m}-${d} (${day})`;
  }
  return `${y}-${m}-${d} (${day}) ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function formatOptionalPreviewTime(iso: string | null, lang: PromptLanguage = "en"): string | null {
  return iso ? formatPreviewTime(iso, lang) : null;
}

function formatAreaDisplay(config: SlatuiConfig, areaKey: string, lang: PromptLanguage): string {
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

export function formatStagedPlanPreview(
  plan: StagedWritePlan,
  config: SlatuiConfig,
  _now: Date = new Date(),
  lang: PromptLanguage = "en",
): string {
  const isZh = lang === "zh";
  const count =
    (plan.create_project ? 1 : 0) +
    plan.create_tasks.length +
    plan.update_tasks.length +
    plan.create_milestones.length;

  const projectTaskCounts = new Map<string, number>();
  for (const t of plan.create_tasks) {
    if (t.target_project_ref?.trim()) {
      const norm = formatProjectRefBadge(t.target_project_ref).toLowerCase();
      projectTaskCounts.set(norm, (projectTaskCounts.get(norm) ?? 0) + 1);
    }
  }
  const hasSharedProject = Array.from(projectTaskCounts.values()).some((n) => n >= 2);
  const useTreePreview =
    Boolean(plan.create_project) ||
    plan.create_tasks.some((t) => Boolean(t.target_stage_title?.trim())) ||
    hasSharedProject;

  const formatTaskDetails = (t: StagedTask, indent: string, out: string[]) => {
    const meta: string[] = [];
    if (!useTreePreview) {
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
      out.push(`${indent}${meta.join(" · ")}`);
    }
    if (t.blocker_note?.trim()) {
      out.push(`${indent}${isZh ? "等待原因" : "wait"}: ${t.blocker_note.trim()}`);
    }
    if (t.notes.trim()) {
      const compactNotes = t.notes.replace(/\s+/g, " ").trim();
      out.push(
        `${indent}${isZh ? "备注" : "notes"}: ${compactNotes.length > 100 ? `${compactNotes.slice(0, 99)}…` : compactNotes}`,
      );
    }
    for (const step of t.checklist) {
      out.push(`${indent}${step.done ? "[x]" : "[ ]"} ${step.title}`);
    }
  };

  if (useTreePreview) {
    const lines: string[] = [
      isZh ? `整理方案（树形 · ${count} 项）：` : `Planned changes (tree · ${count}):`,
    ];

    const resolveTaskGroupKey = (t: StagedTask): string => {
      if (t.target_project_ref?.trim()) {
        return formatProjectRefBadge(t.target_project_ref).toLowerCase();
      }
      if (plan.create_project) {
        return `@${plan.create_project.slug}`.toLowerCase();
      }
      return "__standalone__";
    };

    const groupedTasks = new Map<string, StagedTask[]>();
    const projectOrder: string[] = [];
    if (plan.create_project) {
      projectOrder.push(`@${plan.create_project.slug}`.toLowerCase());
    }
    for (const t of plan.create_tasks) {
      const key = resolveTaskGroupKey(t);
      if (key !== "__standalone__" && !projectOrder.includes(key)) {
        projectOrder.push(key);
      }
      const list = groupedTasks.get(key) ?? [];
      list.push(t);
      groupedTasks.set(key, list);
    }

    const groupedMilestones = new Map<string, StagedMilestone[]>();
    const standaloneMilestones: StagedMilestone[] = [];
    for (const ms of plan.create_milestones) {
      const key = ms.target_project_ref?.trim()
        ? formatProjectRefBadge(ms.target_project_ref).toLowerCase()
        : plan.create_project
          ? `@${plan.create_project.slug}`.toLowerCase()
          : "";
      if (key && projectOrder.includes(key)) {
        const list = groupedMilestones.get(key) ?? [];
        list.push(ms);
        groupedMilestones.set(key, list);
      } else {
        standaloneMilestones.push(ms);
      }
    }

    for (const projKey of projectOrder) {
      const isCreatedProj =
        plan.create_project && `@${plan.create_project.slug}`.toLowerCase() === projKey;
      if (isCreatedProj && plan.create_project) {
        const p = plan.create_project;
        const areaDisp = formatAreaDisplay(config, p.area_key, lang);
        if (p.existing_seq_id !== null) {
          lines.push(
            isZh
              ? `  [=] 项目 @${p.slug} (#${p.existing_seq_id}) [${areaDisp}]`
              : `  [=] Project @${p.slug} (#${p.existing_seq_id}) [${areaDisp}]`,
          );
        } else {
          lines.push(
            isZh
              ? `  [+] 项目 @${p.slug} 「${p.title}」 [${areaDisp}]`
              : `  [+] Project @${p.slug} "${p.title}" [${areaDisp}]`,
          );
        }
      } else {
        const sample = groupedTasks.get(projKey)?.[0];
        const areaDisp = sample ? formatAreaDisplay(config, sample.area_key, lang) : "";
        lines.push(
          isZh
            ? `  [=] 项目 ${projKey}${areaDisp ? ` [${areaDisp}]` : ""}`
            : `  [=] Project ${projKey}${areaDisp ? ` [${areaDisp}]` : ""}`,
        );
      }

      const tasksInProj = groupedTasks.get(projKey) ?? [];
      const msInProj = groupedMilestones.get(projKey) ?? [];
      const stageOrder: string[] = [];
      const byStage = new Map<string, StagedTask[]>();
      const directTasks: StagedTask[] = [];
      for (const t of tasksInProj) {
        const st = t.target_stage_title?.trim();
        if (st) {
          if (!stageOrder.includes(st)) stageOrder.push(st);
          const list = byStage.get(st) ?? [];
          list.push(t);
          byStage.set(st, list);
        } else {
          directTasks.push(t);
        }
      }

      type TreeEntry =
        | { kind: "stage"; title: string; tasks: StagedTask[] }
        | { kind: "task"; task: StagedTask }
        | { kind: "milestone"; ms: StagedMilestone };
      const entries: TreeEntry[] = [
        ...stageOrder.map((title) => ({
          kind: "stage" as const,
          title,
          tasks: byStage.get(title) ?? [],
        })),
        ...directTasks.map((task) => ({ kind: "task" as const, task })),
        ...msInProj.map((ms) => ({ kind: "milestone" as const, ms })),
      ];

      entries.forEach((entry, ei) => {
        const isLast = ei === entries.length - 1;
        const branch = isLast ? "└─" : "├─";
        const cont = isLast ? "   " : "│  ";
        if (entry.kind === "stage") {
          lines.push(`  ${branch} ${isZh ? `阶段：${entry.title}` : `Stage: ${entry.title}`}`);
          entry.tasks.forEach((t, ti) => {
            const tLast = ti === entry.tasks.length - 1;
            const tBranch = tLast ? "└─" : "├─";
            const tCont = tLast ? "   " : "│  ";
            const kindDisp = formatKindDisplay(t.kind, lang);
            lines.push(`  ${cont}${tBranch} [+] [${kindDisp}] ${t.title}`);
            formatTaskDetails(t, `  ${cont}${tCont}    `, lines);
          });
        } else if (entry.kind === "task") {
          const kindDisp = formatKindDisplay(entry.task.kind, lang);
          lines.push(`  ${branch} [+] [${kindDisp}] ${entry.task.title}`);
          formatTaskDetails(entry.task, `  ${cont}    `, lines);
        } else {
          const phaseDisp = isZh ? PHASE_LABEL_ZH[entry.ms.phase] : entry.ms.phase;
          lines.push(
            isZh
              ? `  ${branch} ◆ 里程碑 「${entry.ms.venue}」 (${phaseDisp}) 截止 ${formatPreviewTime(entry.ms.deadline_at, "zh")}`
              : `  ${branch} ◆ Milestone "${entry.ms.venue}" (${phaseDisp}) due ${formatPreviewTime(entry.ms.deadline_at, "en")}`,
          );
        }
      });
    }

    const standaloneTasks = groupedTasks.get("__standalone__") ?? [];
    for (const t of standaloneTasks) {
      const areaDisp = formatAreaDisplay(config, t.area_key, lang);
      const kindDisp = formatKindDisplay(t.kind, lang);
      lines.push(`  [+] [${areaDisp} · ${kindDisp}] ${t.title}`);
      formatTaskDetails(t, "      ", lines);
    }

    for (const ms of standaloneMilestones) {
      const areaDisp = formatAreaDisplay(config, ms.area_key, lang);
      const phaseDisp = isZh ? PHASE_LABEL_ZH[ms.phase] : ms.phase;
      lines.push(
        isZh
          ? `  [+] 里程碑 [${areaDisp}] 「${ms.venue}」 (${phaseDisp}) 截止 ${formatPreviewTime(ms.deadline_at, "zh")}`
          : `  [+] Milestone [${areaDisp}] "${ms.venue}" (${phaseDisp}) due ${formatPreviewTime(ms.deadline_at, "en")}`,
      );
    }

    if (plan.note?.trim()) {
      lines.push(`  ${isZh ? "说明" : "Note"}: ${plan.note.trim()}`);
    }
    return lines.join("\n");
  }

  const lines: string[] = [isZh ? `整理方案（${count} 项）：` : `Planned changes (${count}):`];
  let idx = 1;

  for (const t of plan.create_tasks) {
    const areaDisp = formatAreaDisplay(config, t.area_key, lang);
    const kindDisp = formatKindDisplay(t.kind, lang);
    lines.push(
      isZh
        ? `  ${idx}. [+] 任务 [${areaDisp} · ${kindDisp}] ${t.title}`
        : `  ${idx}. [+] Task [${areaDisp} · ${kindDisp}] ${t.title}`,
    );
    formatTaskDetails(t, "        ", lines);
    idx += 1;
  }

  for (const u of plan.update_tasks) {
    lines.push(
      isZh
        ? `  ${idx}. [~] 更新 #${u.target_seq_id} 「${u.target_title}」`
        : `  ${idx}. [~] Update #${u.target_seq_id} "${u.target_title}"`,
    );
    const diffs: string[] = [];
    if (u.title !== undefined) {
      diffs.push(isZh ? `标题 → 「${u.title}」` : `title → "${u.title}"`);
    }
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
    if (u.add_checklist.length > 0) {
      diffs.push(
        isZh ? `新增 ${u.add_checklist.length} 项子步骤` : `+${u.add_checklist.length} checklist`,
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
      lines.push(`        ${diffs.join(" · ")}`);
    }
    for (const step of u.add_checklist) {
      lines.push(`        ${step.done ? "[x]" : "[ ]"} ${step.title}`);
    }
    idx += 1;
  }

  for (const ms of plan.create_milestones) {
    const areaDisp = formatAreaDisplay(config, ms.area_key, lang);
    const phaseDisp = isZh ? PHASE_LABEL_ZH[ms.phase] : ms.phase;
    lines.push(
      isZh
        ? `  ${idx}. [+] 里程碑 [${areaDisp}] 「${ms.venue}」 (${phaseDisp}) 截止 ${formatPreviewTime(ms.deadline_at, "zh")}`
        : `  ${idx}. [+] Milestone [${areaDisp}] "${ms.venue}" (${phaseDisp}) due ${formatPreviewTime(ms.deadline_at, "en")}`,
    );
    idx += 1;
  }

  if (plan.note?.trim()) {
    lines.push(`  ${isZh ? "说明" : "Note"}: ${plan.note.trim()}`);
  }

  return lines.join("\n");
}

function wireDependencySafe(db: Database, nodeId: string, blockerId: string): boolean {
  if (nodeId === blockerId) return false;
  try {
    addDependency(db, nodeId, blockerId);
    return true;
  } catch (error) {
    if (error instanceof DependencyCycleError) return false;
    throw error;
  }
}

export interface CommitPlanResult {
  effects: string[];
  undoableCount: number;
  savedToInbox: boolean;
}

const SCOPE_DENIED_MSG = "Target unavailable in the requested scope.";

function validatePlanAgainstDb(
  db: Database,
  config: SlatuiConfig,
  plan: StagedWritePlan,
  scope?: WorkspaceScope,
): void {
  const stagedProjectSlug = plan.create_project?.slug.trim().toLowerCase() ?? null;
  let existingStagedProject: NodeRecord | null = null;
  if (plan.create_project && stagedProjectSlug) {
    const existing = getNodeBySlug(db, stagedProjectSlug);
    if (existing) {
      if (scope && !scope.node(existing)) {
        throw new Error(SCOPE_DENIED_MSG);
      }
      if (existing.node_type !== "project") {
        throw new Error(
          `create_project.slug "${stagedProjectSlug}" collides with existing ${existing.node_type} #${existing.seq_id}.`,
        );
      }
      existingStagedProject = existing;
    } else if (scope && !scope.area(normalizeAreaKey(config, plan.create_project.area_key))) {
      throw new Error(SCOPE_DENIED_MSG);
    }
  }

  const stagedTitles = new Set(
    plan.create_tasks.map((t) => t.title.trim().toLowerCase()).filter(Boolean),
  );

  const assertProjectRef = (rawRef: string | null | undefined): NodeRecord | null => {
    const trimmed = rawRef?.trim();
    if (!trimmed) {
      return existingStagedProject;
    }
    const bare = trimmed.replace(/^@/, "").toLowerCase();
    if (stagedProjectSlug && bare === stagedProjectSlug) {
      return existingStagedProject;
    }
    const resolved = resolveProjectRef(db, trimmed);
    if (!resolved) {
      throw new Error(`Project not found: "${trimmed}".`);
    }
    if (scope && !scope.node(resolved)) {
      throw new Error(SCOPE_DENIED_MSG);
    }
    return resolved;
  };

  const assertBlockerRefs = (refs: string[]): void => {
    for (const rawRef of refs) {
      const trimmed = rawRef.trim();
      if (!trimmed || stagedTitles.has(trimmed.toLowerCase())) continue;
      const blocker = resolveNodeRef(db, trimmed);
      if (blocker && scope && !scope.node(blocker)) {
        throw new Error(SCOPE_DENIED_MSG);
      }
    }
  };

  for (const t of plan.create_tasks) {
    const targetProject = assertProjectRef(t.target_project_ref);
    if (!targetProject && !t.target_project_ref?.trim() && !plan.create_project) {
      if (scope && !scope.area(normalizeAreaKey(config, t.area_key))) {
        throw new Error(SCOPE_DENIED_MSG);
      }
    }
    if (targetProject && t.target_stage_title?.trim() && scope) {
      const stageTitle = t.target_stage_title.trim().toLowerCase();
      const stage = listNodes(db, { parentId: targetProject.id, nodeType: "stage" }).find(
        (s) => s.title.toLowerCase() === stageTitle,
      );
      if (stage && !scope.node(stage)) {
        throw new Error(SCOPE_DENIED_MSG);
      }
    }
    assertBlockerRefs(t.blocked_by_refs);
  }

  for (const u of plan.update_tasks) {
    const target = getNodeById(db, u.target_id) ?? resolveNodeRef(db, u.ref);
    if (!target) {
      throw new Error(`Task not found during commit: ${u.ref}`);
    }
    if (scope && !scope.node(target)) {
      throw new Error(SCOPE_DENIED_MSG);
    }
    assertBlockerRefs(u.add_blocked_by_refs);
  }

  for (const ms of plan.create_milestones) {
    const targetProject = assertProjectRef(ms.target_project_ref);
    if (!targetProject && !ms.target_project_ref?.trim() && !plan.create_project) {
      if (scope && !scope.area(normalizeAreaKey(config, ms.area_key))) {
        throw new Error(SCOPE_DENIED_MSG);
      }
    }
  }
}

export function commitStagedPlan(
  db: Database,
  config: SlatuiConfig,
  plan: StagedWritePlan,
  now: Date = new Date(),
  lang: PromptLanguage = "en",
  scope?: WorkspaceScope,
): CommitPlanResult {
  const isZh = lang === "zh";
  return db.transaction(() => {
    validatePlanAgainstDb(db, config, plan, scope);
    const effects: string[] = [];
    let undoableCount = 0;
    let projectNode: NodeRecord | null = null;

    if (plan.create_project) {
      const slug = plan.create_project.slug.trim().toLowerCase();
      const existing = getNodeBySlug(db, slug);
      if (existing?.node_type === "project") {
        projectNode = existing;
        effects.push(
          isZh
            ? `已归属现有项目 @${existing.slug} (#${existing.seq_id})`
            : `Reused project @${existing.slug} (#${existing.seq_id})`,
        );
      } else {
        const areaKey = normalizeAreaKey(config, plan.create_project.area_key);
        projectNode = createNode(db, {
          area_key: areaKey,
          node_type: "project",
          slug,
          title: plan.create_project.title.trim(),
          notes: plan.create_project.notes,
          privacy: resolveAreaPrivacy(config, areaKey),
        });
        undoableCount += 1;
        effects.push(
          isZh
            ? `已新建项目 @${projectNode.slug} (#${projectNode.seq_id})`
            : `Created project @${projectNode.slug} (#${projectNode.seq_id})`,
        );
      }
    }

    const createdByTitle = new Map<string, NodeRecord>();
    const stageCache = new Map<string, NodeRecord>();
    const pendingCreatedDeps: Array<{ task: NodeRecord; refs: string[] }> = [];

    for (const t of plan.create_tasks) {
      let targetProject: NodeRecord | null = null;
      if (t.target_project_ref?.trim()) {
        const normalizedRef = t.target_project_ref.trim().replace(/^@/, "").toLowerCase();
        if (projectNode?.slug?.toLowerCase() === normalizedRef) {
          targetProject = projectNode;
        } else {
          targetProject = resolveProjectRef(db, t.target_project_ref.trim());
        }
      } else if (projectNode) {
        targetProject = projectNode;
      }

      const areaKey = targetProject ? targetProject.area_key : normalizeAreaKey(config, t.area_key);
      let parentId: string | null = targetProject?.id ?? null;

      if (targetProject && t.target_stage_title?.trim()) {
        const stageTitle = t.target_stage_title.trim();
        const cacheKey = `${targetProject.id}:${stageTitle.toLowerCase()}`;
        let stage = stageCache.get(cacheKey);
        if (!stage) {
          const existingStages = listNodes(db, {
            parentId: targetProject.id,
            nodeType: "stage",
          });
          stage = existingStages.find((s) => s.title.toLowerCase() === stageTitle.toLowerCase());
        }
        if (!stage) {
          stage = createNode(db, {
            area_key: targetProject.area_key,
            parent_id: targetProject.id,
            node_type: "stage",
            title: stageTitle,
            privacy: targetProject.privacy,
          });
          undoableCount += 1;
          effects.push(isZh ? `已新建阶段 「${stage.title}」` : `Created stage "${stage.title}"`);
        }
        stageCache.set(cacheKey, stage);
        parentId = stage.id;
      }

      const parentPrivacy = parentId ? getNodeById(db, parentId)?.privacy : undefined;
      const created = createNode(db, {
        area_key: areaKey,
        parent_id: parentId,
        node_type: "task",
        title: t.title.trim(),
        notes: t.notes,
        kind: t.kind || "misc",
        priority: t.priority,
        status: t.status,
        privacy: parentPrivacy ?? resolveAreaPrivacy(config, areaKey),
        external_ref: t.external_ref,
        blocker_note: t.blocker_note,
        due_at: t.due_at,
        scheduled_at: t.scheduled_at,
        defer_until: t.defer_until,
        recurrence: t.recurrence,
      });
      undoableCount += 1;

      for (const step of t.checklist) {
        if (step.title.trim()) addChecklistItem(db, created.id, step.title, step.done);
      }

      const normTitle = created.title.trim().toLowerCase();
      if (normTitle && !createdByTitle.has(normTitle)) {
        createdByTitle.set(normTitle, created);
      }
      if (t.blocked_by_refs.length > 0) {
        pendingCreatedDeps.push({ task: created, refs: t.blocked_by_refs });
      }
      const areaDisp = formatAreaDisplay(config, created.area_key, lang);
      const kindDisp = formatKindDisplay(created.kind, lang);
      const noReminderNote =
        created.recurrence && !created.scheduled_at && !created.due_at
          ? isZh
            ? "（无定时提醒）"
            : " (no scheduled reminder)"
          : "";
      effects.push(
        isZh
          ? `已创建 #${created.seq_id} [${areaDisp} · ${kindDisp}] ${created.title}${noReminderNote}`
          : `Created #${created.seq_id} [${created.area_key}·${created.kind}] ${created.title}${noReminderNote}`,
      );
    }

    const pendingUpdateDeps: Array<{ target: NodeRecord; refs: string[] }> = [];

    for (const u of plan.update_tasks) {
      const target = getNodeById(db, u.target_id) ?? resolveNodeRef(db, u.ref);
      if (!target) {
        throw new Error(`Task not found during commit: ${u.ref}`);
      }

      const hasFieldPatch =
        u.title !== undefined ||
        u.priority !== undefined ||
        u.blocker_note !== undefined ||
        u.due_at !== undefined ||
        u.defer_until !== undefined ||
        u.scheduled_at !== undefined ||
        u.notes !== undefined;

      if (hasFieldPatch) {
        updateNode(db, target.id, {
          ...(u.title !== undefined ? { title: u.title.trim() } : {}),
          ...(u.priority !== undefined ? { priority: u.priority } : {}),
          ...(u.blocker_note !== undefined ? { blocker_note: u.blocker_note } : {}),
          ...(u.due_at !== undefined ? { due_at: u.due_at } : {}),
          ...(u.defer_until !== undefined ? { defer_until: u.defer_until } : {}),
          ...(u.scheduled_at !== undefined ? { scheduled_at: u.scheduled_at } : {}),
          ...(u.notes !== undefined ? { notes: u.notes } : {}),
        });
        undoableCount += 1;
      }

      let spawnedSeqId: number | null = null;
      if (u.status && u.status !== target.status) {
        const moved = moveNodeStatus(db, target.id, u.status, {
          blocker_note: u.blocker_note,
          now: now.toISOString(),
        });
        undoableCount += 1;
        spawnedSeqId = moved.spawnedNode?.seq_id ?? null;
      }

      for (const step of u.add_checklist) {
        if (step.title.trim()) addChecklistItem(db, target.id, step.title, step.done);
      }

      if (u.add_blocked_by_refs.length > 0) {
        pendingUpdateDeps.push({ target, refs: u.add_blocked_by_refs });
      }
      effects.push(
        isZh
          ? `已更新 #${target.seq_id} 「${u.title ?? target.title}」`
          : `Updated #${target.seq_id} "${u.title ?? target.title}"`,
      );
      if (spawnedSeqId !== null) {
        effects.push(
          isZh
            ? `已生成下一期重复任务 #${spawnedSeqId}`
            : `Spawned next recurrence #${spawnedSeqId}`,
        );
      }
    }

    for (const ms of plan.create_milestones) {
      let targetProject: NodeRecord | null = null;
      if (ms.target_project_ref?.trim()) {
        const normalizedRef = ms.target_project_ref.trim().replace(/^@/, "").toLowerCase();
        if (projectNode?.slug?.toLowerCase() === normalizedRef) {
          targetProject = projectNode;
        } else {
          targetProject = resolveProjectRef(db, ms.target_project_ref.trim());
        }
      } else if (projectNode) {
        targetProject = projectNode;
      }

      const areaKey = targetProject
        ? targetProject.area_key
        : normalizeAreaKey(config, ms.area_key);
      const createdMs = createMilestone(db, {
        area_key: areaKey,
        project_id: targetProject?.id ?? null,
        venue: ms.venue.trim(),
        phase: ms.phase,
        deadline_at: ms.deadline_at,
        timezone: ms.timezone || "local",
        source: "custom",
      });
      const areaDisp = formatAreaDisplay(config, createdMs.area_key, lang);
      effects.push(
        isZh
          ? `已新建里程碑 「${createdMs.venue}」 [${areaDisp}]`
          : `Created milestone "${createdMs.venue}" [${createdMs.area_key}]`,
      );
    }

    const resolveBlocker = (rawRef: string): NodeRecord | null => {
      const trimmed = rawRef.trim();
      if (!trimmed) return null;
      const intra = createdByTitle.get(trimmed.toLowerCase());
      if (intra) return intra;
      const existing = resolveNodeRef(db, trimmed);
      if (existing && scope && !scope.node(existing)) {
        return null;
      }
      return existing;
    };

    for (const dep of pendingCreatedDeps) {
      for (const ref of dep.refs) {
        const blocker = resolveBlocker(ref);
        if (blocker && wireDependencySafe(db, dep.task.id, blocker.id)) {
          effects.push(
            isZh
              ? `已关联前置：#${dep.task.seq_id} 依赖 #${blocker.seq_id}`
              : `Linked #${dep.task.seq_id} blocked by #${blocker.seq_id}`,
          );
        }
      }
    }

    for (const dep of pendingUpdateDeps) {
      for (const ref of dep.refs) {
        const blocker = resolveBlocker(ref);
        if (blocker && wireDependencySafe(db, dep.target.id, blocker.id)) {
          effects.push(
            isZh
              ? `已关联前置：#${dep.target.seq_id} 依赖 #${blocker.seq_id}`
              : `Linked #${dep.target.seq_id} blocked by #${blocker.seq_id}`,
          );
        }
      }
    }

    return { effects, undoableCount, savedToInbox: false };
  })();
}

export function saveStagedPlanToInbox(
  db: Database,
  config: SlatuiConfig,
  plan: StagedWritePlan,
  meta: { routeUsed: string; modelUsed: string; rawInput: string; lang?: PromptLanguage },
  scope?: WorkspaceScope,
): CommitPlanResult {
  const isZh = meta.lang === "zh";
  return db.transaction(() => {
    validatePlanAgainstDb(db, config, plan, scope);
    const effects: string[] = [];

    if (plan.create_project || plan.create_tasks.length > 0 || plan.create_milestones.length > 0) {
      const suggestedArea = normalizeAreaKey(
        config,
        plan.create_project?.area_key ??
          plan.create_tasks[0]?.area_key ??
          plan.create_milestones[0]?.area_key,
      );
      const summary =
        plan.note?.trim() ||
        plan.create_project?.title ||
        plan.create_tasks[0]?.title ||
        plan.create_milestones[0]?.venue ||
        "Staged changes";

      const draft = createInboxDraft(db, {
        area_key: suggestedArea,
        source: "manual",
        route_used: meta.routeUsed,
        model_used: meta.modelUsed,
        parse_state: "parsed",
        raw_text: meta.rawInput || summary,
        parsed_payload: {
          summary,
          suggested_area: suggestedArea,
          create_project: plan.create_project
            ? {
                area_key: plan.create_project.area_key,
                slug: plan.create_project.slug,
                title: plan.create_project.title,
              }
            : null,
          tasks: plan.create_tasks.map((t) => ({
            title: t.title,
            area_key: t.area_key,
            target_project_ref: t.target_project_ref,
            target_stage_title: t.target_stage_title,
            kind: t.kind,
            priority: t.priority,
            status: t.status,
            due_at: t.due_at,
            scheduled_at: t.scheduled_at,
            defer_until: t.defer_until,
            external_ref: t.external_ref,
            recurrence: t.recurrence,
            blocker_note: t.blocker_note,
            notes: t.notes,
            checklist: t.checklist,
            blocked_by_refs: t.blocked_by_refs,
          })),
          milestones: plan.create_milestones.map((ms) => ({
            area_key: ms.area_key,
            target_project_ref: ms.target_project_ref,
            venue: ms.venue,
            phase: ms.phase,
            deadline_at: ms.deadline_at,
            timezone: ms.timezone,
          })),
        },
      });
      effects.push(
        isZh
          ? `已存入收件箱 (${draft.id.slice(0, 8)})`
          : `Saved draft to Inbox (${draft.id.slice(0, 8)})`,
      );
    }

    for (const u of plan.update_tasks) {
      const draft = createInboxDraft(db, {
        area_key: u.target_area_key,
        source: "manual",
        route_used: meta.routeUsed,
        model_used: meta.modelUsed,
        parse_state: "parsed",
        raw_text: `Update #${u.target_seq_id} "${u.target_title}"`,
        parsed_payload: {
          proposal_type: "update_task",
          ref: `#${u.target_seq_id}`,
          patch: {
            ...(u.title !== undefined ? { title: u.title } : {}),
            ...(u.status !== undefined ? { status: u.status } : {}),
            ...(u.priority !== undefined ? { priority: u.priority } : {}),
            ...(u.blocker_note !== undefined ? { blocker_note: u.blocker_note } : {}),
            ...(u.due_at !== undefined ? { due_at: u.due_at } : {}),
            ...(u.defer_until !== undefined ? { defer_until: u.defer_until } : {}),
            ...(u.scheduled_at !== undefined ? { scheduled_at: u.scheduled_at } : {}),
            ...(u.notes !== undefined ? { notes: u.notes } : {}),
            ...(u.add_checklist.length > 0 ? { add_checklist: u.add_checklist } : {}),
            ...(u.add_blocked_by_refs.length > 0
              ? { add_blocked_by_refs: u.add_blocked_by_refs }
              : {}),
          },
        },
      });
      effects.push(
        isZh
          ? `已将 #${u.target_seq_id} 更新建议存入收件箱 (${draft.id.slice(0, 8)})`
          : `Saved update #${u.target_seq_id} to Inbox (${draft.id.slice(0, 8)})`,
      );
    }

    return { effects, undoableCount: 0, savedToInbox: true };
  })();
}

export function buildReadTools(
  db: Database,
  config: SlatuiConfig,
  now: Date = new Date(),
  scope = workspaceScope(db, config),
): ToolSet {
  const nowIso = now.toISOString();

  return {
    get_workspace_overview: tool({
      description:
        "Get exact total task counts by area, project, status and priority including deferred tasks. No project containers are counted as tasks.",
      inputSchema: z.object({}),
      execute: async () => {
        const projects = listProjects(db).filter(scope.node);
        const tasks = listBoardTasks(db, { includeDeferred: true, nowIso }).filter(scope.node);
        const statusCounts: Record<NodeStatus, number> = {
          backlog: 0,
          in_progress: 0,
          waiting: 0,
          done: 0,
        };
        const areaCounts: Record<string, number> = {};
        const projectCounts = new Map<string, number>();
        const unassigned: Record<string, number> = {};
        const priorityCounts = { urgent: 0, high: 0, med: 0, low: 0 };
        for (const t of tasks) {
          statusCounts[t.status] += 1;
          priorityCounts[t.priority] += 1;
          areaCounts[t.area_key] = (areaCounts[t.area_key] ?? 0) + 1;
          if (t.project_id)
            projectCounts.set(t.project_id, (projectCounts.get(t.project_id) ?? 0) + 1);
          else unassigned[t.area_key] = (unassigned[t.area_key] ?? 0) + 1;
        }
        return {
          areas: config.areas
            .filter((a) => scope.area(a.key))
            .map((a) => ({
              key: a.key,
              label: a.label,
              default_privacy: a.default_privacy,
            })),
          total: tasks.length,
          area_counts: areaCounts,
          priority_counts: priorityCounts,
          unassigned_by_area: unassigned,
          project_count: projects.length,
          projects: projects.slice(0, 30).map((p) => ({
            seq_id: p.seq_id,
            slug: p.slug,
            title: p.title,
            area_key: p.area_key,
            privacy: p.privacy,
            task_count: projectCounts.get(p.id) ?? 0,
          })),
          status_counts: statusCounts,
        };
      },
    }),

    query_tasks: tool({
      description:
        "Find tasks by filters or a short literal keyword in titles, notes, checklists and references. Results include schedules, recurrence, blockers and checklist progress. Limit applies after filtering and sorting. Use next_offset if present.",
      inputSchema: z.object({
        area_key: z.string().optional(),
        project_ref: z.string().optional(),
        status: z.enum(["backlog", "in_progress", "waiting", "done"]).optional(),
        kind: z.string().optional(),
        include_deferred: z.boolean().optional(),
        search: z.string().optional(),
        priority: z
          .enum(["urgent", "high", "med", "low"])
          .optional()
          .describe("Exact tier. High (高优先级) excludes urgent (紧急)."),
        recurrence: z.enum(["daily", "weekly", "monthly", "yearly"]).optional(),
        has_checklist: z.boolean().optional(),
        unassigned: z.boolean().optional(),
        unfinished_only: z.boolean().optional(),
        sort: z
          .enum(["priority", "priority_due", "due", "scheduled", "newest"])
          .optional()
          .describe("Ascending time or highest priority first. Ties break by card number."),
        ...pageOptions,
      }),
      execute: async (input) => {
        let scopeNodeId: string | undefined;
        if (input.project_ref?.trim()) {
          const proj = resolveProjectRef(db, input.project_ref.trim());
          if (!proj || !scope.node(proj)) {
            return { error: `Project not found: ${input.project_ref}`, tasks: [] };
          }
          scopeNodeId = proj.id;
        }
        const areaKey = input.area_key?.trim()
          ? (resolveAreaConfigByAlias(config, input.area_key.trim())?.key ??
            resolveAreaAliasKey(input.area_key.trim()))
          : undefined;
        const rows = listBoardTasks(db, {
          areaKey,
          scopeNodeId,
          status: input.status,
          kind: input.kind,
          includeDeferred: input.include_deferred ?? false,
          nowIso,
          search: input.search,
          searchChecklist: true,
        })
          .filter(scope.node)
          .filter(
            (t) =>
              (!input.priority || input.priority === t.priority) &&
              (!input.recurrence || t.recurrence === input.recurrence) &&
              (input.has_checklist === undefined ||
                input.has_checklist === t.checklist_total > 0) &&
              (input.unassigned === undefined || input.unassigned === !t.project_id) &&
              (!input.unfinished_only || t.status !== "done"),
          );
        const sort = input.sort;
        if (sort)
          rows.sort((a, b) => {
            if (sort === "newest") return b.seq_id - a.seq_id;
            if (sort === "priority" || sort === "priority_due") {
              const diff = priorityRank[a.priority] - priorityRank[b.priority];
              if (diff) return diff;
            }
            if (sort !== "priority") {
              const field = sort === "scheduled" ? "scheduled_at" : "due_at";
              const at = a[field],
                bt = b[field];
              if ((at === null) !== (bt === null)) return at ? -1 : 1;
              if (at && bt && Date.parse(at) !== Date.parse(bt))
                return Date.parse(at) - Date.parse(bt);
            }
            return a.seq_id - b.seq_id;
          });
        const { items, ...counts } = page(rows, input);
        return {
          ...counts,
          tasks: items.map((item) => ({
            seq_id: item.seq_id,
            title: item.title,
            area_key: item.area_key,
            project: item.project_slug ? `@${item.project_slug}` : (item.project_title ?? null),
            stage: item.stage_title ?? null,
            status: item.status,
            priority: item.priority,
            kind: item.kind,
            scheduled_at: formatOptionalPreviewTime(item.scheduled_at),
            due_at: formatOptionalPreviewTime(item.due_at),
            defer_until: formatOptionalPreviewTime(item.defer_until),
            recurrence: item.recurrence,
            external_ref: item.external_ref,
            blocker_note: item.blocker_note,
            checklist: `${item.checklist_done}/${item.checklist_total}`,
            unresolved_blockers: scope.restricted ? undefined : item.blocker_count,
          })),
        };
      },
    }),

    get_task_detail: tool({
      description:
        "Inspect full details for a single node by #seq_id, numeric id, slug, or UUID (includes checklists, blockers, links, and notes).",
      inputSchema: z.object({
        ref: z.string().min(1),
      }),
      execute: async ({ ref }) => {
        const found = resolveNodeRef(db, ref);
        if (!found || !scope.node(found)) {
          return { error: `Node not found: ${ref}` };
        }
        const detail = getNodeDetail(db, found.id);
        if (!detail) {
          return { error: `Node detail unavailable: ${ref}` };
        }
        return {
          seq_id: detail.node.seq_id,
          node_type: detail.node.node_type,
          title: detail.node.title,
          area_key: detail.node.area_key,
          slug: detail.node.slug,
          status: detail.node.status,
          priority: detail.node.priority,
          kind: detail.node.kind,
          privacy: detail.node.privacy,
          external_ref: detail.node.external_ref,
          due_at: formatOptionalPreviewTime(detail.node.due_at),
          scheduled_at: formatOptionalPreviewTime(detail.node.scheduled_at),
          defer_until: formatOptionalPreviewTime(detail.node.defer_until),
          recurrence: detail.node.recurrence,
          blocker_note: detail.node.blocker_note,
          notes: detail.node.notes,
          tags: detail.node.tags,
          links: detail.node.links,
          ancestors: detail.ancestors.filter(scope.node).map((a) => ({
            seq_id: a.seq_id,
            type: a.node_type,
            title: a.title,
          })),
          checklists: detail.checklists.map((c) => ({
            title: c.title,
            done: c.done,
          })),
          blockers: detail.blockers.filter(scope.node).map((b) => ({
            seq_id: b.seq_id,
            title: b.title,
            status: b.status,
          })),
          dependents: detail.dependents.filter(scope.node).map((d) => ({
            seq_id: d.seq_id,
            title: d.title,
            status: d.status,
          })),
        };
      },
    }),

    query_deadlines: tool({
      description:
        "Query upcoming and overdue hard milestones and task due dates within an optional day window.",
      inputSchema: z.object({
        area_key: z.string().optional(),
        within_days: z.number().int().min(1).max(365).optional(),
        ...pageOptions,
      }),
      execute: async (input) => {
        const areaKey = input.area_key?.trim()
          ? (resolveAreaConfigByAlias(config, input.area_key.trim())?.key ??
            resolveAreaAliasKey(input.area_key.trim()))
          : undefined;
        const maxMs =
          input.within_days !== undefined ? now.getTime() + input.within_days * DAY_MS : null;
        const activeIds = new Set(listNodes(db).map((n) => n.id));

        const milestones = listMilestones(db, { areaKey, upcomingOnly: true })
          .filter(scope.milestone)
          .filter((ms) => ms.project_id === null || activeIds.has(ms.project_id))
          .filter((ms) => (maxMs === null ? true : new Date(ms.deadline_at).getTime() <= maxMs))
          .map((ms) => ({
            area_key: ms.area_key,
            venue: ms.venue || ms.phase,
            phase: ms.phase,
            deadline_at: formatPreviewTime(ms.deadline_at),
            countdown: formatCountdown(ms.deadline_at, now).text,
            locked: ms.locked,
          }));

        const dueTasks = listBoardTasks(db, { areaKey, includeDeferred: true, nowIso })
          .filter(scope.node)
          .filter((t) => t.status !== "done" && t.due_at !== null)
          .filter((t) => (maxMs === null ? true : new Date(t.due_at as string).getTime() <= maxMs))
          .sort(
            (a, b) =>
              new Date(a.due_at as string).getTime() - new Date(b.due_at as string).getTime(),
          )
          .map((t) => ({
            seq_id: t.seq_id,
            title: t.title,
            area_key: t.area_key,
            status: t.status,
            priority: t.priority,
            due_at: formatOptionalPreviewTime(t.due_at),
            countdown: formatCountdown(t.due_at, now).text,
          }));

        const deadlines = page(dueTasks, input);
        const events = page(milestones, input);
        return {
          milestones: events.items,
          milestone_count: events.total,
          due_tasks: deadlines.items,
          due_count: deadlines.total,
          next_offset: deadlines.next_offset ?? events.next_offset,
        };
      },
    }),

    query_conferences: tool({
      description:
        "Query watched conferences or search the synced conference catalog (ccf-ddl + custom).",
      inputSchema: z.object({
        watched_only: z.boolean().optional(),
        query: z.string().optional(),
        sub: z.string().optional(),
        rank_ccf: z.string().optional(),
      }),
      execute: async (input) => {
        if (scope.restricted) return { conferences: [] };
        if (input.watched_only) {
          const watched = listWatchedConferences(db, nowIso);
          return {
            conferences: watched.map((w) => ({
              conf_key: w.watch.conf_key,
              year: w.catalog?.year ?? null,
              round: w.catalog?.round_key ?? null,
              rank_ccf: w.catalog?.rank_ccf ?? null,
              deadline_at: formatOptionalPreviewTime(w.catalog?.deadline_at ?? null),
              countdown: w.catalog?.deadline_at
                ? formatCountdown(w.catalog.deadline_at, now).text
                : "TBD",
              bound_projects: w.bound_project_slugs,
              unread_changes: w.unacknowledged_changes,
            })),
          };
        }
        const entries = listCatalog(db, {
          query: input.query,
          sub: input.sub,
          rankCcf: input.rank_ccf,
          upcomingOnly: true,
          nowIso,
          limit: 20,
        });
        return {
          conferences: entries.map((c) => ({
            id: c.id,
            conf_key: c.conf_key,
            title: c.title,
            year: c.year,
            round: c.round_key,
            sub: c.sub,
            rank_ccf: c.rank_ccf,
            deadline_at: formatOptionalPreviewTime(c.deadline_at),
            countdown: c.deadline_at ? formatCountdown(c.deadline_at, now).text : "TBD",
            place: c.place,
          })),
        };
      },
    }),

    query_agenda: tool({
      description:
        "Query scheduled items, due tasks, and future deferred items across today and the next N local calendar days (half-open [today 00:00, day N+1 00:00)); excludes prior days and past deferred items.",
      inputSchema: z.object({
        days: z.number().int().min(1).max(60).optional(),
        event_type: z.enum(["scheduled", "due", "defer"]).optional(),
        ...pageOptions,
        area_key: z.string().optional(),
      }),
      execute: async (input) => {
        const days = input.days ?? 7;
        const startMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const endMs = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate() + days + 1,
        ).getTime();
        const areaKey = input.area_key?.trim()
          ? (resolveAreaConfigByAlias(config, input.area_key.trim())?.key ??
            resolveAreaAliasKey(input.area_key.trim()))
          : undefined;
        const tasks = listBoardTasks(db, { areaKey, includeDeferred: true, nowIso })
          .filter(scope.node)
          .filter((t) => t.status !== "done");

        const items: Array<{
          seq_id: number;
          title: string;
          area_key: string;
          kind: string;
          event_type: "scheduled" | "due" | "defer";
          at: string;
          at_ms: number;
          countdown: string;
        }> = [];

        for (const n of tasks) {
          for (const [event_type, at] of [
            ["scheduled", n.scheduled_at],
            ["due", n.due_at],
            ["defer", n.defer_until],
          ] as const) {
            if (!at || (input.event_type && input.event_type !== event_type)) continue;
            const when = Date.parse(at);
            if (
              when < startMs ||
              when >= endMs ||
              (event_type === "defer" && when <= now.getTime())
            ) {
              continue;
            }
            items.push({
              seq_id: n.seq_id,
              title: n.title,
              area_key: n.area_key,
              kind: n.kind,
              event_type,
              at: formatPreviewTime(at),
              at_ms: when,
              countdown: formatCountdown(at, now).text,
            });
          }
        }

        items.sort((a, b) => a.at_ms - b.at_ms);
        const paged = page(
          items.map(({ at_ms: _atMs, ...rest }) => rest),
          input,
        );
        return { days, ...paged };
      },
    }),

    query_activity: tool({
      description: "Query recent activity and progress summary over the last N days.",
      inputSchema: z.object({
        since_days: z.number().int().min(1).max(365),
        area_key: z.string().optional(),
        project_ref: z.string().optional(),
      }),
      execute: async (input) => {
        const sinceExpr = `${input.since_days}d`;
        if (input.project_ref && !scope.node(resolveProjectRef(db, input.project_ref)))
          return { error: "Project unavailable" };
        const report = scope.report(
          buildReport(db, config, {
            since: sinceExpr,
            areaKey: input.area_key,
            projectRef: input.project_ref,
            nowIso,
          }),
        );
        const recent = scope.restricted
          ? []
          : listRecentActivity(db, {
              areaKey: report.area_filter ?? undefined,
              sinceIso: report.since_iso,
              limit: 20,
            }).filter((entry) => entry.payload.undone !== true);

        return {
          since: formatPreviewTime(report.since_iso),
          completed_count: report.completed.length,
          completed: report.completed.slice(0, 15).map((t) => ({
            seq_id: t.seq_id,
            title: t.title,
            area_key: t.area_key,
            project: t.project_label,
            completed_at: formatOptionalPreviewTime(t.completed_at),
          })),
          in_progress_count: report.in_progress.length,
          waiting_count: report.waiting.length,
          recent_actions: recent.slice(0, 15).map((r) => ({
            action: r.action,
            area_key: r.area_key,
            created_at: formatPreviewTime(r.created_at),
          })),
        };
      },
    }),
  };
}

export function buildStagingTool(
  db: Database,
  config: SlatuiConfig,
  options: StagingToolOptions,
): ToolSet {
  const now = options.now ?? new Date();
  const scope = options.scope ?? workspaceScope(db, config);
  const deniedMsg = "Target unavailable in the requested scope.";

  const tools: ToolSet = {
    propose_changes: tool({
      description:
        "Stage ALL requested creations and updates as ONE atomic change plan (project, tasks, task updates, milestones). Does NOT write to disk until approved. There is NO delete tool.",
      inputSchema: z.object({
        note: z.string().optional(),
        create_project: z
          .object({
            slug: z.string().min(1),
            title: z.string().min(1),
            area_key: z.string().optional(),
            notes: z.string().optional(),
          })
          .nullable()
          .optional(),
        create_tasks: z
          .array(
            z.object({
              title: z.string().min(1),
              area_key: z.string().optional(),
              target_project_ref: z.string().nullable().optional(),
              target_stage_title: z.string().nullable().optional(),
              kind: z.string().optional(),
              priority: z.enum(["low", "med", "high", "urgent"]).optional(),
              status: z.enum(["backlog", "in_progress", "waiting"]).optional(),
              due_at: z.string().nullable().optional(),
              scheduled_at: z.string().nullable().optional(),
              defer_until: z.string().nullable().optional(),
              external_ref: z.string().nullable().optional(),
              blocker_note: z.string().nullable().optional(),
              recurrence: z.enum(["daily", "weekly", "monthly", "yearly"]).nullable().optional(),
              notes: z.string().optional(),
              checklist: z.array(DraftChecklistItemSchema).optional(),
              blocked_by_refs: z.array(z.string().min(1)).optional(),
            }),
          )
          .max(20)
          .optional(),
        update_tasks: z
          .array(
            z.object({
              ref: z.string().min(1),
              title: z.string().optional(),
              status: z.enum(["backlog", "in_progress", "waiting", "done"]).optional(),
              priority: z.enum(["low", "med", "high", "urgent"]).optional(),
              blocker_note: z.string().nullable().optional(),
              due_at: z.string().nullable().optional(),
              defer_until: z.string().nullable().optional(),
              scheduled_at: z.string().nullable().optional(),
              notes: z.string().optional(),
              add_checklist: z.array(DraftChecklistItemSchema).optional(),
              add_blocked_by_refs: z.array(z.string().min(1)).optional(),
            }),
          )
          .max(20)
          .optional(),
        create_milestones: z
          .array(
            z.object({
              area_key: z.string().optional(),
              target_project_ref: z.string().nullable().optional(),
              venue: z.string().min(1),
              phase: z
                .enum([
                  "abstract",
                  "full",
                  "rebuttal",
                  "decision",
                  "camera_ready",
                  "release",
                  "deadline",
                  "custom",
                ])
                .optional(),
              deadline_at: z.string().min(1),
              timezone: z.string().optional(),
            }),
          )
          .max(10)
          .optional(),
      }),
      execute: async (input) => {
        const errors: string[] = [];

        let stagedProject: StagedProject | null = null;
        if (input.create_project) {
          const slug = input.create_project.slug.trim().toLowerCase().replace(/^@/, "");
          const projectArea = normalizeAreaKey(
            config,
            input.create_project.area_key || scope.areaKey,
          );
          if (!slug) {
            errors.push("create_project.slug cannot be empty.");
          } else {
            const existing = getNodeBySlug(db, slug);
            if (!scope.area(projectArea) || (existing && !scope.node(existing))) {
              errors.push(deniedMsg);
            } else if (existing && existing.node_type !== "project") {
              errors.push(
                `create_project.slug "${slug}" collides with existing ${existing.node_type} #${existing.seq_id}.`,
              );
            } else {
              stagedProject = {
                slug,
                title: input.create_project.title.trim(),
                area_key: projectArea,
                notes: input.create_project.notes?.trim() ?? "",
                existing_seq_id: existing?.node_type === "project" ? existing.seq_id : null,
              };
            }
          }
        }

        const validateTargetProjectRef = (
          rawRef: string | null | undefined,
          ownerLabel: string,
        ): { ref: string; area_key: string } | null => {
          const trimmed = rawRef?.trim();
          if (!trimmed) return null;
          const bare = trimmed.replace(/^@/, "").toLowerCase();
          if (stagedProject && stagedProject.slug.toLowerCase() === bare) {
            return { ref: `@${stagedProject.slug}`, area_key: stagedProject.area_key };
          }
          const resolved = resolveProjectRef(db, trimmed);
          if (!resolved) {
            errors.push(`${ownerLabel} target_project_ref "${trimmed}" not found.`);
            return null;
          }
          if (!scope.node(resolved)) {
            errors.push(deniedMsg);
            return null;
          }
          return {
            ref: resolved.slug ? `@${resolved.slug}` : `#${resolved.seq_id}`,
            area_key: resolved.area_key,
          };
        };

        const stagedTitleSet = new Set(
          (input.create_tasks ?? []).map((t) => t.title.trim().toLowerCase()).filter(Boolean),
        );

        const validateBlockedByRefs = (rawRefs: string[] | undefined): string[] => {
          const refs = (rawRefs ?? []).map((s) => s.trim()).filter(Boolean);
          for (const ref of refs) {
            if (stagedTitleSet.has(ref.toLowerCase())) continue;
            const resolved = resolveNodeRef(db, ref);
            if (resolved && !scope.node(resolved)) {
              errors.push(deniedMsg);
            }
          }
          return refs;
        };

        const stagedTasks: StagedTask[] = [];
        for (const t of input.create_tasks ?? []) {
          const title = t.title.trim();
          if (!title) {
            errors.push("create_tasks item title cannot be empty.");
            continue;
          }
          const targetProject = validateTargetProjectRef(t.target_project_ref, `task "${title}"`);
          const resolvedAreaKey = targetProject
            ? targetProject.area_key
            : stagedProject && !t.target_project_ref?.trim()
              ? stagedProject.area_key
              : normalizeAreaKey(config, t.area_key || scope.areaKey);
          if (!scope.area(resolvedAreaKey)) {
            errors.push(deniedMsg);
            continue;
          }
          const stageTitle = t.target_stage_title?.trim() || null;
          const stageProjectRef =
            targetProject?.ref ?? (stagedProject ? `@${stagedProject.slug}` : null);
          if (stageTitle && stageProjectRef) {
            const projNode = resolveProjectRef(db, stageProjectRef);
            if (projNode) {
              const existingStage = listNodes(db, {
                parentId: projNode.id,
                nodeType: "stage",
              }).find((s) => s.title.toLowerCase() === stageTitle.toLowerCase());
              if (existingStage && !scope.node(existingStage)) {
                errors.push(deniedMsg);
                continue;
              }
            }
          }
          const rawNotes = t.notes?.trim() ?? "";
          let dueAt: string | null = null;
          let scheduledAt: string | null = null;
          let deferUntil: string | null = null;
          let notes = rawNotes;
          try {
            const normalizedTimes = normalizeDraftTaskTimes(
              {
                due_at: t.due_at,
                scheduled_at: t.scheduled_at,
                defer_until: t.defer_until,
                notes: rawNotes,
              },
              now,
            );
            dueAt = normalizedTimes.due_at;
            scheduledAt = normalizedTimes.scheduled_at;
            deferUntil = normalizedTimes.defer_until;
            notes = normalizedTimes.notes;
          } catch {
            dueAt = tryParseTime(t.due_at, now, `task "${title}" due_at`, errors);
            scheduledAt = tryParseTime(t.scheduled_at, now, `task "${title}" scheduled_at`, errors);
            deferUntil = tryParseTime(t.defer_until, now, `task "${title}" defer_until`, errors);
          }
          const blockedByRefs = validateBlockedByRefs(t.blocked_by_refs);
          stagedTasks.push({
            title,
            area_key: resolvedAreaKey,
            target_project_ref: targetProject?.ref ?? null,
            target_stage_title: t.target_stage_title?.trim() || null,
            kind: t.kind?.trim() || "misc",
            priority: (t.priority ?? "med") as NodePriority,
            status: (t.status ?? "backlog") as Exclude<NodeStatus, "done">,
            due_at: dueAt,
            scheduled_at: scheduledAt,
            defer_until: deferUntil,
            external_ref: t.external_ref?.trim() || null,
            blocker_note: t.blocker_note?.trim() || null,
            recurrence: (t.recurrence ?? null) as RecurrenceRule | null,
            notes,
            checklist: (t.checklist ?? [])
              .map(normalizeDraftChecklistItem)
              .filter((item) => item.title.length > 0),
            blocked_by_refs: blockedByRefs,
          });
        }

        const stagedUpdates: StagedUpdate[] = [];
        for (const u of input.update_tasks ?? []) {
          const target = resolveNodeRef(db, u.ref);
          if (!target) {
            errors.push(`update_tasks target not found: "${u.ref}".`);
            continue;
          }
          if (!scope.node(target)) {
            errors.push(deniedMsg);
            continue;
          }
          const addChecklist = (u.add_checklist ?? [])
            .map(normalizeDraftChecklistItem)
            .filter((item) => item.title.length > 0);
          const addBlockedByRefs = validateBlockedByRefs(u.add_blocked_by_refs);
          const hasAnyChange =
            u.title !== undefined ||
            u.status !== undefined ||
            u.priority !== undefined ||
            u.blocker_note !== undefined ||
            u.due_at !== undefined ||
            u.defer_until !== undefined ||
            u.scheduled_at !== undefined ||
            u.notes !== undefined ||
            addChecklist.length > 0 ||
            addBlockedByRefs.length > 0;
          if (!hasAnyChange) {
            errors.push(`update_tasks for #${target.seq_id} has no changes.`);
            continue;
          }
          const dueAt =
            u.due_at !== undefined
              ? tryParseTime(u.due_at, now, `update #${target.seq_id} due_at`, errors)
              : undefined;
          const deferUntil =
            u.defer_until !== undefined
              ? tryParseTime(u.defer_until, now, `update #${target.seq_id} defer_until`, errors)
              : undefined;
          let scheduledAt: string | null | undefined;
          if (u.scheduled_at !== undefined) {
            try {
              scheduledAt = normalizeScheduleUpdate(u.scheduled_at, now);
            } catch (error) {
              errors.push(
                error instanceof Error
                  ? error.message
                  : `Invalid update #${target.seq_id} scheduled_at timestamp "${u.scheduled_at}".`,
              );
              scheduledAt = null;
            }
          }

          stagedUpdates.push({
            ref: u.ref,
            target_id: target.id,
            target_seq_id: target.seq_id,
            target_title: target.title,
            target_area_key: target.area_key,
            current_status: target.status,
            ...(u.title !== undefined ? { title: u.title.trim() } : {}),
            ...(u.status !== undefined ? { status: u.status } : {}),
            ...(u.priority !== undefined ? { priority: u.priority } : {}),
            ...(u.blocker_note !== undefined ? { blocker_note: u.blocker_note } : {}),
            ...(u.due_at !== undefined ? { due_at: dueAt } : {}),
            ...(u.defer_until !== undefined ? { defer_until: deferUntil } : {}),
            ...(u.scheduled_at !== undefined ? { scheduled_at: scheduledAt } : {}),
            ...(u.notes !== undefined ? { notes: u.notes } : {}),
            add_checklist: addChecklist,
            add_blocked_by_refs: addBlockedByRefs,
          });
        }

        const stagedMilestones: StagedMilestone[] = [];
        for (const ms of input.create_milestones ?? []) {
          const targetProject = validateTargetProjectRef(
            ms.target_project_ref,
            `milestone "${ms.venue}"`,
          );
          const resolvedAreaKey = targetProject
            ? targetProject.area_key
            : stagedProject && !ms.target_project_ref?.trim()
              ? stagedProject.area_key
              : normalizeAreaKey(config, ms.area_key || scope.areaKey);
          if (!scope.area(resolvedAreaKey)) {
            errors.push(deniedMsg);
            continue;
          }
          const deadlineAt = tryParseTime(
            ms.deadline_at,
            now,
            `milestone "${ms.venue}" deadline_at`,
            errors,
          );
          if (!deadlineAt) continue;
          stagedMilestones.push({
            area_key: resolvedAreaKey,
            target_project_ref: targetProject?.ref ?? null,
            venue: ms.venue.trim(),
            phase: (ms.phase ?? "deadline") as MilestonePhase,
            deadline_at: deadlineAt,
            timezone: ms.timezone?.trim() || "local",
          });
        }

        const changeCount =
          (stagedProject ? 1 : 0) +
          stagedTasks.length +
          stagedUpdates.length +
          stagedMilestones.length;

        if (changeCount === 0 && errors.length === 0) {
          errors.push(
            "Plan is empty. Include at least one create_project, create_tasks, update_tasks, or create_milestones entry.",
          );
        }

        if (errors.length > 0) {
          return { status: "error", errors: Array.from(new Set(errors)) };
        }

        const plan: StagedWritePlan = {
          note: input.note?.trim() || null,
          create_project: stagedProject,
          create_tasks: stagedTasks,
          update_tasks: stagedUpdates,
          create_milestones: stagedMilestones,
        };

        const warnings: string[] = [];
        if (stagedTasks.some((t) => t.recurrence && !t.scheduled_at && !t.due_at)) {
          warnings.push("Recurring task has no scheduled reminder until a start time is set.");
        }

        options.onStagePlan(plan);
        return warnings.length > 0
          ? { status: "staged", change_count: changeCount, warnings }
          : { status: "staged", change_count: changeCount };
      },
    }),
  };

  if (options.onSubmitIntake) {
    const onSubmitIntake = options.onSubmitIntake;
    const intakeSpec = options.intakeSpec ?? parseIntakeYaml(DEFAULT_INTAKE_YAML);
    tools.submit_intake = tool({
      description:
        "Submit flat 3-state intake fields (concrete string = known, 'tbd' = explicitly uncertain/none, null = unmentioned/missing) for ANY brand-new capture or planning request according to `intake.yaml`. Fill fields directly on each item (NO nested `slots` object). NEVER guess or fabricate clock times, scopes, or extra tasks. The deterministic engine will ask any missing questions and compile the final single-card or project tree plan.",
      inputSchema: IntakeStateWireSchema,
      execute: async (input) => {
        const normalized = normalizeIntakeWireState(input);
        const missingMultiTitle =
          normalized.items.length > 1 &&
          normalized.items.some((item) => item.slots.title.state !== "known");
        const missingTreeTitle =
          normalized.shape === "tree" &&
          normalized.items.some((item) => item.slots.title.state !== "known");
        const missingSingleWithContent =
          normalized.items.length === 1 &&
          normalized.items[0] !== undefined &&
          normalized.items[0].slots.title.state !== "known" &&
          (normalized.items[0].checklist.length > 0 || normalized.items[0].notes.trim().length > 0);
        if (missingMultiTitle || missingTreeTitle || missingSingleWithContent) {
          return {
            status: "error",
            message:
              "Every item needs a concrete `title` extracted from the user's request. Please call `submit_intake` again with `title` filled.",
          };
        }
        const validationErrors = validateIntakeState(
          normalized,
          intakeSpec,
          db,
          config,
          now,
          scope,
        );
        if (validationErrors.length > 0) {
          return { status: "error", errors: validationErrors };
        }
        onSubmitIntake(normalized);
        return { status: "intake_submitted" };
      },
    });
  }

  if (options.allowClarification && options.onAskUser) {
    const onAskUser = options.onAskUser;
    tools.ask_user = tool({
      description:
        "Proactively ask the user 1-3 short, plain-language clarifying questions (with NO preamble prose) whenever key planning details are missing or ambiguous: (1) a broad task lacks concrete scope or deliverable (e.g., 'do research' / 'run some experiments' without direction/output), (2) a meeting or important schedule lacks a rough time window, participants, or topic, or (3) it is unclear whether the request relates to an existing similar task or project. Skip `ask_user` and call `propose_changes` directly ONLY when the request is already concrete and self-contained (clear action + timeframe + no ambiguity). Users can skip with one Enter, so asking crisp questions beats inventing generic placeholders. Never expose internal field or tool names.",
      inputSchema: z.object({
        reason: z.string().optional(),
        questions: z.array(z.string().min(1)).min(1).max(3),
      }),
      execute: async (input) => {
        onAskUser({
          reason: input.reason?.trim() || null,
          questions: input.questions.map((q) => q.trim()).filter(Boolean),
        });
        return { status: "awaiting_user" };
      },
    });
  }

  return tools;
}
