import type { Database } from "bun:sqlite";
import { jsonSchema, type ToolSet, tool } from "ai";
import { z } from "zod";
import { DEFAULT_INTAKE_YAML, type IntakeSpec, parseIntakeYaml } from "../config/intake.ts";
import { getAreaConfig, type SlatuiConfig } from "../config/schema.ts";
import { listRecentActivity } from "../core/repos/activity.ts";
import {
  filterWatchedConferences,
  listWatchedConferences,
  parseConferenceSearchQuery,
  type VerifiedConferenceEntry,
} from "../core/repos/conferences.ts";
import {
  createInboxDraft,
  normalizeDraftTaskTimes,
  normalizeScheduleUpdate,
} from "../core/repos/inbox.ts";
import { derivePhasesFromCatalog, listMilestones } from "../core/repos/milestones.ts";
import {
  getNodeBySlug,
  getNodeDetail,
  listBoardTasks,
  listNodes,
  listProjects,
  resolveNodeRef,
  resolveProjectRef,
} from "../core/repos/nodes.ts";
import {
  normalizeDraftChecklistItem,
  StrictDraftChecklistItemSchema,
} from "../core/schemas/draft.ts";
import {
  DEFAULT_QUERY_LIMIT,
  executeTaskQuery,
  formatTerminalQueryResult,
  MAX_QUERY_RANK_RANGE,
  QUERY_ANSWER_FIELDS,
  QUERY_REMAINING_AFTER_STATUSES,
  type QueryAnswerField,
  type QueryResultMode,
  type TaskQueryPlan,
} from "../core/services/query.ts";
import { buildReport } from "../core/services/report.ts";
import {
  formatConferenceSourceTime,
  formatCountdown,
  parseConferenceDeadline,
  parseTimeInput,
} from "../core/services/time.ts";
import type {
  MilestonePhase,
  MilestoneRecord,
  NodePriority,
  NodeStatus,
  RecurrenceRule,
} from "../core/types.ts";
import {
  capturePlanExpectedRefs,
  hasStagedMutations as coreHasStagedMutations,
  mergeStagedPlans as coreMergeStagedPlans,
  executeWritePlan,
  PlanConflictError,
  type StagedMilestone,
  type StagedProject,
  type StagedTask,
  type StagedUpdate,
  type StagedWritePlan,
  snapshotCardRevision,
  validateWritePlan,
  writePlanToInboxPayload,
} from "../core/write-plan.ts";
import type { FetchLike } from "../sync/ccfddl.ts";
import {
  catalogToVerifiedEntry,
  isEligibleVerifiedConference,
  lookupConferences,
} from "../sync/lookup.ts";
import { formatLocalIsoMs } from "./context.ts";
import {
  formatConferenceReference,
  type IntakeState,
  IntakeStateWireSchema,
  normalizeIntakeWireState,
  validateIntakeState,
} from "./intake.ts";
import { type WorkspaceScope, workspaceScope } from "./scope.ts";

export {
  PlanConflictError,
  type StagedMilestone,
  type StagedProject,
  type StagedTask,
  type StagedUpdate,
  type StagedWritePlan,
};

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
  /** Display-only verified conference data for structured CLI rendering (never sent to model). */
  conference?: VerifiedConferenceEntry;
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

export interface StagingToolOptions {
  scope?: WorkspaceScope;
  now?: Date;
  intakeSpec?: IntakeSpec;
  userTexts?: readonly string[];
  verifiedConferences?: ReadonlyMap<string, VerifiedConferenceEntry>;
  onStagePlan: (plan: StagedWritePlan) => void;
  onSubmitIntake?: (state: IntakeState) => void;
  allowClarification?: boolean;
  onAskUser?: (request: ClarificationRequest) => void;
}

export const mergeStagedPlans = coreMergeStagedPlans;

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

export const hasStagedMutations = coreHasStagedMutations;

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

export const PHASE_LABEL_ZH: Record<MilestonePhase, string> = {
  abstract: "摘要",
  full: "全文",
  rebuttal: "作者回复",
  decision: "结果",
  camera_ready: "终稿",
  release: "发版",
  deadline: "截止",
  custom: "节点",
};

function formatConferenceDeadlineDisplay(
  iso: string | null,
  sourceTimezone: string | null | undefined,
  lang: PromptLanguage = "en",
): string | null {
  if (!iso) return null;
  const srcTz = sourceTimezone?.trim();
  if (srcTz === "local") return formatPreviewTime(iso, lang);
  const local = formatLocalIsoMs(new Date(iso));
  const localText = `${local.slice(0, 19).replace("T", " ")} UTC${local.slice(-6)}`;
  const original = srcTz && formatConferenceSourceTime(iso, srcTz);
  if (!original) return localText;
  return lang === "zh"
    ? `${localText}（原时区 ${srcTz} ${original}）`
    : `${localText} (source TZ: ${srcTz} ${original})`;
}

export function formatConferenceSummary(c: VerifiedConferenceEntry, lang: PromptLanguage): string {
  const lines = derivePhasesFromCatalog(c).map(({ phase, label, deadline_at }) => {
    const name = lang === "zh" ? PHASE_LABEL_ZH[phase] : label;
    return `  ${name}  ${formatConferenceDeadlineDisplay(deadline_at, c.timezone, lang)}`;
  });
  return [formatConferenceReference(c, lang), ...lines].join("\n");
}

export function conferenceEvidence(c: VerifiedConferenceEntry, lang: PromptLanguage) {
  return {
    id: c.id,
    source: c.source,
    conf_key: c.conf_key,
    year: c.year,
    round: c.round_key,
    round_label: c.round_label,
    ...(c.track ? { track: c.track } : {}),
    timezone: c.timezone,
    is_tbd: c.is_tbd,
    abstract_at: formatConferenceDeadlineDisplay(c.abstract_at, c.timezone, lang),
    abstract_at_iso: c.abstract_at,
    deadline_at: formatConferenceDeadlineDisplay(c.deadline_at, c.timezone, lang),
    deadline_at_iso: c.deadline_at,
    rebuttal_at: formatConferenceDeadlineDisplay(c.rebuttal_at, c.timezone, lang),
    rebuttal_at_iso: c.rebuttal_at,
    decision_at: formatConferenceDeadlineDisplay(c.decision_at, c.timezone, lang),
    decision_at_iso: c.decision_at,
    ...(c.camera_ready_at
      ? {
          camera_ready_at: formatConferenceDeadlineDisplay(c.camera_ready_at, c.timezone, lang),
          camera_ready_at_iso: c.camera_ready_at,
        }
      : {}),
    source_url: c.source_url,
  };
}

export function formatMilestoneLine(
  ms: StagedMilestone,
  lang: PromptLanguage,
  opts: { tree?: boolean; areaLabel?: string } = {},
): string {
  const isZh = lang === "zh";
  const phaseDisp = isZh ? PHASE_LABEL_ZH[ms.phase] : ms.phase;
  const dueText =
    formatConferenceDeadlineDisplay(ms.deadline_at, ms.timezone, lang) ??
    formatPreviewTime(ms.deadline_at, lang);
  if (opts.tree) {
    return isZh
      ? `◆ 里程碑 「${ms.venue}」 (${phaseDisp}) 截止 ${dueText}`
      : `◆ Milestone "${ms.venue}" (${phaseDisp}) due ${dueText}`;
  }
  const areaTag = opts.areaLabel ? ` [${opts.areaLabel}]` : "";
  return isZh
    ? `里程碑${areaTag} 「${ms.venue}」 (${phaseDisp}) 截止 ${dueText}`
    : `Milestone${areaTag} "${ms.venue}" (${phaseDisp}) due ${dueText}`;
}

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
          lines.push(`  ${branch} ${formatMilestoneLine(entry.ms, lang, { tree: true })}`);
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
      lines.push(`  [+] ${formatMilestoneLine(ms, lang, { areaLabel: areaDisp })}`);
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
    lines.push(`  ${idx}. [+] ${formatMilestoneLine(ms, lang, { areaLabel: areaDisp })}`);
    idx += 1;
  }

  if (plan.note?.trim()) {
    lines.push(`  ${isZh ? "说明" : "Note"}: ${plan.note.trim()}`);
  }

  return lines.join("\n");
}

export type ReceiptEffectEntry =
  { kind: "text"; text: string } | { kind: "milestone"; milestone: MilestoneRecord };

export interface CommitPlanResult {
  effects: string[];
  effectEntries?: ReceiptEffectEntry[];
  undoableCount: number;
  savedToInbox: boolean;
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
  const res = executeWritePlan(db, config, plan, { now, scope });
  const effects: string[] = [];
  const effectEntries: ReceiptEffectEntry[] = [];
  const pushText = (text: string) => {
    effects.push(text);
    effectEntries.push({ kind: "text", text });
  };

  if (plan.create_project && res.project) {
    pushText(
      res.reusedProject
        ? isZh
          ? `已归属现有项目 @${res.project.slug} (#${res.project.seq_id})`
          : `Reused project @${res.project.slug} (#${res.project.seq_id})`
        : isZh
          ? `已新建项目 @${res.project.slug} (#${res.project.seq_id})`
          : `Created project @${res.project.slug} (#${res.project.seq_id})`,
    );
  }
  for (const stageTitle of res.createdStages) {
    pushText(isZh ? `已新建阶段 「${stageTitle}」` : `Created stage "${stageTitle}"`);
  }
  for (const created of res.createdTasks) {
    const areaDisp = formatAreaDisplay(config, created.area_key, lang);
    const kindDisp = formatKindDisplay(created.kind, lang);
    const timeParts: string[] = [];
    if (created.scheduled_at) {
      timeParts.push(
        isZh
          ? `日程:${formatPreviewTime(created.scheduled_at, "zh")}`
          : `sched:${formatPreviewTime(created.scheduled_at, "en")}`,
      );
    }
    if (created.due_at) {
      timeParts.push(
        isZh
          ? `截止:${formatPreviewTime(created.due_at, "zh")}`
          : `due:${formatPreviewTime(created.due_at, "en")}`,
      );
    }
    const timeSuffix = timeParts.length > 0 ? ` (${timeParts.join(" · ")})` : "";
    const noReminderNote =
      created.recurrence && !created.scheduled_at && !created.due_at
        ? isZh
          ? "（无定时提醒）"
          : " (no scheduled reminder)"
        : "";
    pushText(
      isZh
        ? `已创建 #${created.seq_id} [${areaDisp} · ${kindDisp}] ${created.title}${timeSuffix}${noReminderNote}`
        : `Created #${created.seq_id} [${created.area_key}·${created.kind}] ${created.title}${timeSuffix}${noReminderNote}`,
    );
  }
  for (const updated of res.updatedTasks) {
    pushText(
      isZh
        ? `已更新 #${updated.seq_id} 「${updated.title}」`
        : `Updated #${updated.seq_id} "${updated.title}"`,
    );
  }
  for (const spawnedSeqId of res.spawnedRecurrenceSeqIds) {
    pushText(
      isZh ? `已生成下一期重复任务 #${spawnedSeqId}` : `Spawned next recurrence #${spawnedSeqId}`,
    );
  }
  for (const createdMs of res.milestones) {
    const areaDisp = formatAreaDisplay(config, createdMs.area_key, lang);
    const phaseDisp = isZh ? PHASE_LABEL_ZH[createdMs.phase] : createdMs.phase;
    const dueDisp =
      formatConferenceDeadlineDisplay(createdMs.deadline_at, createdMs.timezone, lang) ??
      formatPreviewTime(createdMs.deadline_at, lang);
    effects.push(
      isZh
        ? `已新建里程碑 「${createdMs.venue}」 (${phaseDisp}) [${areaDisp}] 截止 ${dueDisp}`
        : `Created milestone "${createdMs.venue}" (${phaseDisp}) [${createdMs.area_key}] due ${dueDisp}`,
    );
    effectEntries.push({ kind: "milestone", milestone: createdMs });
  }
  for (const dep of res.linkedDeps) {
    pushText(
      isZh
        ? `已关联前置：#${dep.nodeSeqId} 依赖 #${dep.blockerSeqId}`
        : `Linked #${dep.nodeSeqId} blocked by #${dep.blockerSeqId}`,
    );
  }

  return { effects, effectEntries, undoableCount: res.undoableCount, savedToInbox: false };
}

export function saveStagedPlanToInbox(
  db: Database,
  config: SlatuiConfig,
  plan: StagedWritePlan,
  meta: {
    routeUsed: string;
    modelUsed: string;
    rawInput: string;
    lang?: PromptLanguage;
    skipRevisionCheck?: boolean;
  },
  scope?: WorkspaceScope,
): CommitPlanResult {
  const isZh = meta.lang === "zh";
  const tx = db.transaction(() => {
    validateWritePlan(db, config, plan, scope, {
      skipRevisionCheck: meta.skipRevisionCheck,
    });
    const converted = writePlanToInboxPayload(plan, config);
    const draft = createInboxDraft(db, {
      area_key: converted.areaKey,
      source: "manual",
      route_used: meta.routeUsed,
      model_used: meta.modelUsed,
      parse_state: "parsed",
      raw_text: meta.rawInput || converted.summary,
      parsed_payload: converted.payload,
    });
    const isSingleUpdate = converted.payload.proposal_type === "update_task";
    const effects = [
      isSingleUpdate && plan.update_tasks[0]
        ? isZh
          ? `已将 #${plan.update_tasks[0].target_seq_id} 更新建议存入收件箱 (${draft.id.slice(0, 8)})`
          : `Saved update #${plan.update_tasks[0].target_seq_id} to Inbox (${draft.id.slice(0, 8)})`
        : isZh
          ? `已存入收件箱 (${draft.id.slice(0, 8)})`
          : `Saved draft to Inbox (${draft.id.slice(0, 8)})`,
    ];
    return { effects, undoableCount: 0, savedToInbox: true };
  });
  return tx.immediate();
}

export interface ReadToolOptions {
  enableTerminalResults?: boolean;
  lang?: PromptLanguage;
  verifiedConferences?: Map<string, VerifiedConferenceEntry>;
  lookupFetchImpl?: FetchLike;
  abortSignal?: AbortSignal;
  onTerminalQuery?: (text: string, mode: QueryResultMode, total: number) => void;
  onQuerySucceeded?: (
    plan: Readonly<TaskQueryPlan>,
    meta: { isTerminal: boolean; remainingAfter?: NodeStatus },
  ) => void;
  onLegacyListQuery?: () => void;
  onAnswerFieldsQuery?: () => void;
  onReadToolCall?: (toolName: string) => void;
  onToolError?: (toolName: string) => void;
}

export const PUBLIC_QUERY_RESULT_MODES = [
  "count",
  "ids",
  "id_time",
  "count_ids",
  "id_title",
] as const;
export const RUNTIME_QUERY_RESULT_MODES = [...PUBLIC_QUERY_RESULT_MODES, "list"] as const;

export function buildReadTools(
  db: Database,
  config: SlatuiConfig,
  now: Date = new Date(),
  scope = workspaceScope(db, config),
  options: ReadToolOptions = {},
): ToolSet {
  const nowIso = now.toISOString();
  const enableTerminalResults = Boolean(options.enableTerminalResults);
  const markRead = (name: string) => options.onReadToolCall?.(name);
  const queryTasksBaseShape = {
    area_key: z.string().optional(),
    project_ref: z.string().optional(),
    exclude_project_ref: z
      .string()
      .optional()
      .describe("Exclude one project (keeps others and unassigned)."),
    status: z
      .enum(["backlog", "in_progress", "waiting", "done"])
      .optional()
      .describe("Current status filter only."),
    exclude_status: z.enum(["backlog", "in_progress", "waiting", "done"]).optional(),
    remaining_after: z
      .enum(QUERY_REMAINING_AFTER_STATUSES)
      .optional()
      .describe(
        "What-if: unfinished tasks left after the group in this original status finishes (implies unfinished_only=true).",
      ),
    kind: z.string().optional(),
    include_deferred: z.boolean().optional(),
    search: z.string().optional(),
    priority: z
      .enum(["urgent", "high", "med", "low"])
      .optional()
      .describe("Exact tier (high excludes urgent)."),
    recurrence: z.enum(["daily", "weekly", "monthly", "yearly"]).optional(),
    has_checklist: z.boolean().optional(),
    has_open_steps: z.boolean().optional(),
    has_due: z.boolean().optional(),
    has_scheduled: z.boolean().optional(),
    unassigned: z.boolean().optional(),
    unfinished_only: z.boolean().optional(),
    time_field: z
      .enum(["due", "scheduled", "defer"])
      .optional()
      .describe(
        enableTerminalResults
          ? "Required with start, before, next_hours, precise_time_only, id_time, or time in answer_fields."
          : "Required with start, before, next_hours, or precise_time_only.",
      ),
    start: z
      .string()
      .optional()
      .describe(
        "Absolute inclusive bound (now, today, tomorrow, YYYY-MM-DD, local datetime, ISO8601).",
      ),
    before: z
      .string()
      .optional()
      .describe("Absolute exclusive upper bound (use exact local datetime for clocks)."),
    next_hours: z
      .number()
      .int()
      .positive()
      .safe()
      .optional()
      .describe(
        "Exact relative [now, now+N hours) computed by program (needs time_field; not with start/before). Avoid manual before.",
      ),
    precise_time_only: z
      .boolean()
      .optional()
      .describe("Exclude date-only placeholders (only when explicit clocks are requested)."),
    sort: z
      .enum(["id", "priority", "priority_due", "due", "scheduled", "newest"])
      .optional()
      .describe(
        "Default/id: #seq_id ascending. priority: highest first (ties by #seq_id ascending only, not due). priority_due: priority first, then due (only when requested), then #seq_id ascending. due/scheduled: earliest first, date-only after clocks within each day, ties by #seq_id ascending. newest: #seq_id descending. Use returned sort/rank.",
      ),
    // Keep shared pageOptions untouched so other tools don't gain rank-specific hints.
    rank_range: z
      .object({
        first: z.number().int().positive().safe(),
        last: z.number().int().positive().safe(),
      })
      .strict()
      .optional()
      .describe(
        `1-based inclusive ranks (first<=last, max ${MAX_QUERY_RANK_RANGE}). Do not combine with offset/limit.`,
      ),
    offset: pageOptions.offset.describe(
      "Skip rows (prefer rank_range; ranks A..B: offset=A-1, limit=B-A+1).",
    ),
    limit: pageOptions.limit.describe(
      enableTerminalResults
        ? "Max rows after offset (max 50; not with rank_range). Omit for unpaged direct projections."
        : "Max rows after offset (default 25, max 50; not with rank_range).",
    ),
  };
  const answerFieldsSchema = z.array(z.enum(QUERY_ANSWER_FIELDS)).min(1).optional();
  const publicQueryTasksSchema = z
    .object({
      ...queryTasksBaseShape,
      ...(enableTerminalResults
        ? {
            answer_fields: answerFieldsSchema.describe(
              "Final fields (unique, any order): count, id, title, status, time (needs time_field), project. Ends turn directly for count, id, count+id, id+title, id+status, id+time; id+title+time without search when sort matches time_field (due/scheduled); or unique literal-search hit (title+project, id+title+project, id+title+time). Otherwise returns bounded facts.",
            ),
            result: z
              .enum(PUBLIC_QUERY_RESULT_MODES)
              .optional()
              .describe(
                "Legacy direct alias (ends turn): count, ids, count_ids, id_title, id_time. Prefer answer_fields; omit when extra fields are needed.",
              ),
          }
        : {}),
    })
    .strict();
  // Runtime accepts legacy result="list" silently and downgrades it to bounded structured retrieval.
  const runtimeQueryTasksSchema = z
    .object({
      ...queryTasksBaseShape,
      ...(enableTerminalResults
        ? {
            answer_fields: answerFieldsSchema,
            result: z.enum(RUNTIME_QUERY_RESULT_MODES).optional(),
          }
        : {}),
    })
    .strict();
  const queryTasksInputSchema = enableTerminalResults
    ? jsonSchema<z.infer<typeof runtimeQueryTasksSchema>>(z.toJSONSchema(publicQueryTasksSchema), {
        validate: (value) => {
          const parsed = runtimeQueryTasksSchema.safeParse(value);
          if (parsed.success) return { success: true, value: parsed.data };
          const pubErr = publicQueryTasksSchema.safeParse(value);
          return { success: false, error: pubErr.success ? parsed.error : pubErr.error };
        },
      })
    : publicQueryTasksSchema;

  return {
    get_workspace_overview: tool({
      description:
        "Get exact total task counts by area, project, status and priority including deferred tasks. No project containers are counted as tasks.",
      inputSchema: z.object({}),
      execute: async () => {
        markRead("get_workspace_overview");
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
      description: enableTerminalResults
        ? "Filter, sort, then page tasks (including scheduled-only/due-only or exact-time lists). Returns bounded facts (both times, total, next_offset)."
        : "Filter, sort, then page tasks (including scheduled-only/due-only or exact-time lists). Use next_offset if present.",
      inputSchema: queryTasksInputSchema,
      execute: async (input) => {
        markRead("query_tasks");
        const areaKey = input.area_key?.trim()
          ? (resolveAreaConfigByAlias(config, input.area_key.trim())?.key ??
            resolveAreaAliasKey(input.area_key.trim()))
          : undefined;
        const rawResult = enableTerminalResults
          ? (input as { result?: QueryResultMode }).result
          : undefined;
        const rawAnswerFields = enableTerminalResults
          ? (input as { answer_fields?: QueryAnswerField[] }).answer_fields
          : undefined;
        if (rawAnswerFields !== undefined) {
          options.onAnswerFieldsQuery?.();
        }
        if (rawResult === "list" && rawAnswerFields === undefined) {
          options.onLegacyListQuery?.();
        }
        // Legacy result="list" (without answer_fields) degrades to bounded retrieval without terminal exit.
        const passResult =
          rawAnswerFields !== undefined
            ? rawResult
            : rawResult && rawResult !== "list"
              ? rawResult
              : undefined;
        let queryRes: ReturnType<typeof executeTaskQuery>;
        let executedPlan: Readonly<TaskQueryPlan> | undefined;
        try {
          queryRes = executeTaskQuery(
            db,
            { ...input, answer_fields: rawAnswerFields, result: passResult },
            {
              now,
              areaKey,
              scope,
              onExecutedPlan: (plan) => {
                executedPlan = plan;
              },
            },
          );
        } catch (error) {
          options.onToolError?.("query_tasks");
          return {
            status: "error",
            error: error instanceof Error ? error.message : String(error),
            tasks: [],
          };
        }
        const resultMode =
          rawAnswerFields !== undefined ? queryRes.resolved_answer_mode : passResult;
        // Invoke synchronously inside execute so workflows stopWhen sees compiled plan conflicts without stream races.
        if (executedPlan) {
          options.onQuerySucceeded?.(executedPlan, {
            isTerminal: Boolean(resultMode),
            remainingAfter: input.remaining_after,
          });
        }

        if (resultMode && options.onTerminalQuery) {
          const lang = options.lang ?? "en";
          const text = formatTerminalQueryResult(queryRes, resultMode, {
            lang,
            formatArea: (key) => formatAreaDisplay(config, key, lang),
            formatPriority: (prio) => (lang === "zh" ? PRIORITY_LABEL_ZH[prio] : prio),
            formatStatus: (status) => (lang === "zh" ? STATUS_LABEL_ZH[status] : status),
          });
          options.onTerminalQuery(text, resultMode, queryRes.total);
        }

        // Always return bounded structured facts so degraded multi-read steps can synthesize safely.
        const pageLimit = Math.min(executedPlan?.limit ?? DEFAULT_QUERY_LIMIT, 50);
        const boundedItems = queryRes.items.slice(0, pageLimit);
        const boundedNextOffset =
          queryRes.offset + boundedItems.length < queryRes.total
            ? queryRes.offset + boundedItems.length
            : null;
        const tw = executedPlan?.timeWindow;
        const timeWindowFact =
          tw && (tw.startMs !== null || tw.beforeMs !== null)
            ? {
                field: tw.field,
                start: tw.startMs !== null ? formatLocalIsoMs(new Date(tw.startMs)) : null,
                before: tw.beforeMs !== null ? formatLocalIsoMs(new Date(tw.beforeMs)) : null,
                half_open: true,
              }
            : undefined;
        return {
          ...(input.sort ? { sort: input.sort } : {}),
          ...(input.remaining_after ? { remaining_after: input.remaining_after } : {}),
          ...(input.status ? { status_filter: input.status } : {}),
          ...(resultMode ? { result_mode: resultMode } : {}),
          ...(timeWindowFact ? { time_window: timeWindowFact } : {}),
          ...(input.search?.trim() && queryRes.total === 0
            ? {
                search_hint:
                  "No literal match under these filters. For descriptive lookup, retry a short concept term in the snapshot tasks' language; do not substitute exact literals, codes, IDs, or paths.",
              }
            : {}),
          total: queryRes.total,
          offset: queryRes.offset,
          next_offset: boundedNextOffset,
          tasks: boundedItems.map((item, idx) => ({
            ...(input.sort ? { rank: queryRes.offset + idx + 1 } : {}),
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
        markRead("get_task_detail");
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
        markRead("query_deadlines");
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
        "Look up conference deadlines (abstract, full paper, rebuttal, decision, camera-ready) with timezone, source, and year/round. Supports '<ABBR> <YEAR>' or explicit year. Checks local DB first; when missing/stale and online lookup is enabled, checks the public ccf-ddl feed and (for a named edition missing deadlines or verify_official=true) conf.researchr.org read-only without writing to DB.",
      inputSchema: z.object({
        watched_only: z.boolean().optional(),
        query: z
          .string()
          .optional()
          .describe("Public venue name or '<ABBR> <YEAR>' (never private text)."),
        year: z.number().int().min(1990).max(2100).optional(),
        sub: z.string().optional(),
        rank_ccf: z.string().optional(),
        include_past: z.boolean().optional(),
        verify_official: z
          .boolean()
          .optional()
          .describe("Also verify an explicit conference+year on conf.researchr.org."),
      }),
      execute: async (input, execOpts) => {
        markRead("query_conferences");
        const lang = options.lang ?? "en";
        if (scope.restricted) {
          return {
            status: "unavailable",
            sources_checked: [],
            online_lookup_enabled: false,
            note: "Conference lookup is unavailable in restricted scope.",
            conferences: [],
          };
        }
        const serializeEntry = (c: VerifiedConferenceEntry) => ({
          ...conferenceEvidence(c, lang),
          title: c.title,
          edition_id: c.edition_id,
          sub: c.sub,
          rank_ccf: c.rank_ccf,
          place: c.place,
          date_text: c.date_text,
          abstract_countdown: c.abstract_at ? formatCountdown(c.abstract_at, now).text : null,
          full_paper_countdown: c.deadline_at ? formatCountdown(c.deadline_at, now).text : "TBD",
        });
        if (input.watched_only) {
          const watched = filterWatchedConferences(listWatchedConferences(db, nowIso), {
            query: input.query,
            year: input.year,
            sub: input.sub,
            rankCcf: input.rank_ccf,
            upcomingOnly: !input.include_past,
            nowIso,
          });
          const parsed = parseConferenceSearchQuery(input.query ?? "");
          const expected = {
            confKey: parsed.tokens.length === 1 ? parsed.text : null,
            year: input.year ?? parsed.year,
          };
          for (const w of watched) {
            if (!w.catalog || !options.verifiedConferences) continue;
            const entry = catalogToVerifiedEntry(w.catalog);
            if (isEligibleVerifiedConference(entry, nowIso, expected)) {
              options.verifiedConferences.set(entry.id, entry);
            }
          }
          return {
            status: watched.length > 0 ? "found" : "not_found",
            sources_checked: ["local"],
            online_lookup_enabled: Boolean(config.sync.ai_conference_lookup),
            conferences: watched.map((w) => ({
              ...(w.catalog
                ? serializeEntry(catalogToVerifiedEntry(w.catalog))
                : {
                    id: null,
                    conf_key: w.watch.conf_key,
                    year: null,
                    round: null,
                    rank_ccf: null,
                    deadline_at: null,
                    full_paper_countdown: "TBD",
                  }),
              bound_projects: w.bound_project_slugs,
              unread_changes: w.unacknowledged_changes,
            })),
          };
        }
        const lookup = await lookupConferences(
          db,
          config,
          {
            query: input.query,
            year: input.year,
            sub: input.sub,
            rankCcf: input.rank_ccf,
            includePast: input.include_past,
            verifyOfficial: input.verify_official,
            limit: 20,
          },
          {
            now,
            fetchImpl: options.lookupFetchImpl,
            abortSignal: execOpts?.abortSignal ?? options.abortSignal,
            restricted: scope.restricted,
            verifiedConferences: options.verifiedConferences,
          },
        );
        return {
          status: lookup.status,
          sources_checked: lookup.sources_checked,
          online_lookup_enabled: lookup.online_lookup_enabled,
          ...(lookup.has_conflict
            ? { has_conflict: true, conflict_fields: lookup.conflict_fields }
            : {}),
          ...(lookup.note ? { note: lookup.note } : {}),
          conferences: lookup.conferences.map(serializeEntry),
        };
      },
    }),

    query_agenda: tool({
      description:
        "Mixed overview of scheduled, due, and future deferred items in [today 00:00, day N+1 00:00) local (excludes prior days and past deferred). For single-type lists, exact bounds, sorting, counts, or IDs, use query_tasks.",
      inputSchema: z.object({
        days: z.number().int().min(1).max(60).optional(),
        event_type: z
          .enum(["scheduled", "due", "defer"])
          .optional()
          .describe("One event type only; omitting mixes all three."),
        ...pageOptions,
        area_key: z.string().optional(),
      }),
      execute: async (input) => {
        markRead("query_agenda");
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
        markRead("query_activity");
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
      description: options.onSubmitIntake
        ? "Stage edits to existing tasks or mixed create+update requests as ONE atomic change plan (project, tasks, task updates, milestones). Does NOT write to disk until approved. For pure new captures prefer submit_intake. There is NO delete tool."
        : "Stage concrete changes (create project, tasks, task updates, milestones) as ONE atomic change plan. Does NOT write to disk until approved. There is NO delete tool.",
      inputSchema: z
        .object({
          note: z.string().optional(),
          create_project: z
            .object({
              slug: z.string().min(1),
              title: z.string().min(1),
              area_key: z.string().optional(),
              notes: z.string().optional(),
            })
            .strict()
            .nullable()
            .optional(),
          create_tasks: z
            .array(
              z
                .object({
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
                  recurrence: z
                    .enum(["daily", "weekly", "monthly", "yearly"])
                    .nullable()
                    .optional(),
                  notes: z.string().optional(),
                  checklist: z.array(StrictDraftChecklistItemSchema).optional(),
                  blocked_by_refs: z.array(z.string().min(1)).optional(),
                })
                .strict(),
            )
            .max(20)
            .optional(),
          update_tasks: z
            .array(
              z
                .object({
                  ref: z.string().min(1),
                  title: z.string().optional(),
                  status: z.enum(["backlog", "in_progress", "waiting", "done"]).optional(),
                  priority: z.enum(["low", "med", "high", "urgent"]).optional(),
                  blocker_note: z.string().nullable().optional(),
                  due_at: z.string().nullable().optional(),
                  defer_until: z.string().nullable().optional(),
                  scheduled_at: z.string().nullable().optional(),
                  notes: z.string().optional(),
                  add_checklist: z.array(StrictDraftChecklistItemSchema).optional(),
                  add_blocked_by_refs: z.array(z.string().min(1)).optional(),
                })
                .strict(),
            )
            .max(20)
            .optional(),
          create_milestones: z
            .array(
              z
                .object({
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
                })
                .strict(),
            )
            .max(10)
            .optional(),
        })
        .strict(),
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
                expected_project_id: existing?.node_type === "project" ? existing.id : null,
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
            expected_revision: snapshotCardRevision(db, target.id),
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

        try {
          validateWritePlan(db, config, plan, scope);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { status: "error", errors: [message] };
        }

        const stagedRefBindings = capturePlanExpectedRefs(db, plan);
        const finalPlan: StagedWritePlan =
          stagedRefBindings.projects || stagedRefBindings.blockers
            ? { ...plan, expected_refs: stagedRefBindings }
            : plan;

        const warnings: string[] = [];
        if (stagedTasks.some((t) => t.recurrence && !t.scheduled_at && !t.due_at)) {
          warnings.push("Recurring task has no scheduled reminder until a start time is set.");
        }

        options.onStagePlan(finalPlan);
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
        "Create pure new tasks. Supply root shape, archetype and items. EACH item MUST repeat its own archetype (event, deliverable or chore) and title, including single_card. Flat fields only. For conference submission projects (shape='tree'), pass the verified id from query_conferences in project.conference_id so the program generates exact milestones without copying dates to tasks. Prefer items[].times[] (at most one 'scheduled' and one 'due'; keep original calendar phrase or YYYY-MM-DD in date, optional HH:mm/UTC/GMT±HH:mm/vague window or '中午之前'/'before noon' in time_window, contiguous user time phrase in evidence; set before=true only for strict exclusive date bounds on role='due', never for month-end or exact noon; never mix with outer date/time_window). Unknown = null; explicitly undecided = 'tbd'. single_card has one item with checklist steps. Independently actionable tasks use standalone_list. Never invent details.",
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
          options.userTexts,
          options.verifiedConferences,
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
      description: options.onSubmitIntake
        ? "Ask only when the user requests confirmation, the target or a required choice is unclear, or a safe action is impossible. Optional details are not blockers. For pure new tasks use submit_intake; for edits or mixed create+update requests use one propose_changes. No preamble."
        : "Ask only when the user requests confirmation, the target or a required choice is unclear, or a safe action is impossible. Optional details are not blockers. Use propose_changes for concrete actions. No preamble.",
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
