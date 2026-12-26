import type { Database } from "bun:sqlite";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { IntakeSpec } from "../config/intake.ts";
import type { SlatuiConfig } from "../config/schema.ts";
import {
  formatConferenceVenueLabel,
  type VerifiedConferenceEntry,
} from "../core/repos/conferences.ts";
import { normalizeDraftTaskTimes, normalizeOptionalTime } from "../core/repos/inbox.ts";
import { derivePhasesFromCatalog } from "../core/repos/milestones.ts";
import {
  getNodeBySlug,
  listNodes,
  listProjects,
  resolveNodeRef,
  resolveProjectRef,
} from "../core/repos/nodes.ts";
import { DraftChecklistItemSchema, normalizeDraftChecklistItem } from "../core/schemas/draft.ts";
import {
  CONF_TZ_ABBR_OFFSETS,
  parseConferenceDeadline,
  parseTimeInput,
} from "../core/services/time.ts";
import type { NodePriority, NodeStatus, RecurrenceRule } from "../core/types.ts";
import { capturePlanExpectedRefs, validateWritePlan } from "../core/write-plan.ts";
import {
  findVerifiedCalendarEvidence,
  hasLaterConflictingDate,
  isNoonDeadlineWindow,
  resolveCalendarDate,
  subtractOneCalendarDay,
  userTextsMentionDate,
} from "./calendar.ts";
import type { WorkspaceScope } from "./scope.ts";
import { composeIntakeMergePrompt } from "./skills.ts";
import { generateStructuredObject } from "./structured.ts";
import {
  type ClarificationOption,
  type ClarificationQuestionItem,
  formatPreviewTime,
  type PromptLanguage,
  resolveAreaConfigByAlias,
  type StagedMilestone,
  type StagedProject,
  type StagedTask,
  type StagedWritePlan,
} from "./tools.ts";

export const SlotValueSchema = z.object({
  state: z.enum(["known", "tbd", "missing"]),
  value: z.string().nullable().optional(),
});

export type SlotValue = z.infer<typeof SlotValueSchema>;

export const MISSING_SLOT: SlotValue = { state: "missing", value: null };
export const TBD_SLOT: SlotValue = { state: "tbd", value: null };

const DEFAULT_SLOTS = {
  title: MISSING_SLOT,
  area: MISSING_SLOT,
  date: MISSING_SLOT,
  time_window: MISSING_SLOT,
  location_or_format: MISSING_SLOT,
  scope: MISSING_SLOT,
  prep_steps: MISSING_SLOT,
  blocker: MISSING_SLOT,
  project_ref: MISSING_SLOT,
  recurrence: MISSING_SLOT,
  external_ref: MISSING_SLOT,
};

export const IntakeItemSlotsSchema = z
  .object({
    title: SlotValueSchema.default(MISSING_SLOT),
    area: SlotValueSchema.default(MISSING_SLOT),
    date: SlotValueSchema.default(MISSING_SLOT),
    time_window: SlotValueSchema.default(MISSING_SLOT),
    location_or_format: SlotValueSchema.default(MISSING_SLOT),
    scope: SlotValueSchema.default(MISSING_SLOT),
    prep_steps: SlotValueSchema.default(MISSING_SLOT),
    blocker: SlotValueSchema.default(MISSING_SLOT),
    project_ref: SlotValueSchema.default(MISSING_SLOT),
    recurrence: SlotValueSchema.default(MISSING_SLOT),
    external_ref: SlotValueSchema.default(MISSING_SLOT),
  })
  .default(DEFAULT_SLOTS);

export const IntakeTimeEntrySchema = z
  .object({
    role: z.enum(["scheduled", "due"]),
    date: z.string().trim().min(1),
    time_window: z.string().nullable().optional(),
    before: z.boolean().optional(),
    evidence: z.string().nullable().optional(),
  })
  .strict();

export type IntakeTimeEntry = z.infer<typeof IntakeTimeEntrySchema>;

export const IntakeItemSchema = z.object({
  archetype: z.enum(["event", "deliverable", "chore"]),
  stage_title: z.string().nullable().default(null),
  kind: z.string().default("misc"),
  priority: z.enum(["low", "med", "high", "urgent"]).default("med"),
  status: z.enum(["backlog", "in_progress", "waiting"]).default("backlog"),
  slots: IntakeItemSlotsSchema,
  times: z.array(IntakeTimeEntrySchema).max(2).optional(),
  checklist: z.array(DraftChecklistItemSchema).default([]),
  blocked_by_refs: z.array(z.string().min(1)).default([]),
  notes: z.string().default(""),
});

export const IntakeProjectSchema = z.object({
  slug: z.string().nullable().default(null),
  title: SlotValueSchema.default(MISSING_SLOT),
  area: SlotValueSchema.default(MISSING_SLOT),
  existing_ref: z.string().nullable().default(null),
  conference_id: z.string().nullable().optional(),
  deadline: SlotValueSchema.default(MISSING_SLOT),
  deadline_venue: z.string().nullable().optional(),
});

export const IntakeStateSchema = z.object({
  shape: z.enum(["single_card", "tree", "standalone_list"]),
  archetype: z.enum(["event", "deliverable", "plan", "chore"]),
  project: IntakeProjectSchema.nullable().optional(),
  items: z.array(IntakeItemSchema).min(1).max(15),
  note: z.string().nullable().optional(),
});

export type IntakeItem = z.infer<typeof IntakeItemSchema>;
export type IntakeProject = z.infer<typeof IntakeProjectSchema>;
export type IntakeState = z.infer<typeof IntakeStateSchema>;

// Flat wire schemas sent to LLMs (no nested `slots` wrapper and no `z.union`).
export const IntakeChecklistWireItemSchema = z
  .object({
    title: z.string().trim().min(1),
    done: z.boolean().optional(),
  })
  .strict();

export const IntakeItemWireSchema = z
  .object({
    archetype: z.enum(["event", "deliverable", "chore"]),
    stage_title: z.string().nullable().optional(),
    kind: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Task kind matching the area: research='paper'|'exp'|'read'|'meet'|'review'|'code'|'doc'; oss='code'|'pr'|'bug'|'review'|'release'|'doc'|'meet'; life='errand'|'finance'|'health'|'trip'|'meet'.",
      ),
    priority: z.enum(["low", "med", "high", "urgent"]).nullable().optional(),
    status: z.enum(["backlog", "in_progress", "waiting"]).nullable().optional(),
    title: z.string().nullable().optional(),
    area: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Area key: 'research' (科研) | 'oss' (开源) | 'life' (生活), or null if unmentioned.",
      ),
    date: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Legacy date field (use items[].times[] instead; do not mix with times). Local YYYY-MM-DD, source-zone date when zoned, 'tbd', or null.",
      ),
    time_window: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Legacy clock/window field (use items[].times[] instead; do not mix with times). Explicit HH:mm (or HH:mm UTC / HH:mm GMT±HH:mm), vague window, 'tbd', or null.",
      ),
    times: z
      .array(IntakeTimeEntrySchema)
      .max(2)
      .optional()
      .describe(
        "Structured item times (at most one 'scheduled' and one 'due'). Prefer the user's original calendar phrase (or YYYY-MM-DD) in date; optional time_window (HH:mm, HH:mm UTC/GMT±HH:mm, vague window, or '中午之前'/'before noon' for role='due' only); optional evidence (exact contiguous user time phrase, verified with full token boundaries); optional before=true ONLY for strict exclusive date bounds on role='due' (never for month-end or exact noon; keep the original date). Do not mix with outer date/time_window.",
      ),
    location_or_format: z.string().nullable().optional(),
    scope: z.string().nullable().optional(),
    prep_steps: z.string().nullable().optional(),
    blocker: z.string().nullable().optional(),
    project_ref: z.string().nullable().optional(),
    recurrence: z.string().nullable().optional(),
    external_ref: z.string().nullable().optional(),
    checklist: z.array(IntakeChecklistWireItemSchema).optional(),
    blocked_by_refs: z.array(z.string().min(1)).optional(),
    notes: z.string().nullable().optional(),
  })
  .strict();

export const IntakeProjectWireSchema = z
  .object({
    slug: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Short meaningful lowercase ASCII kebab-case slug like 'cvpr-2027' or 'zephyr-collab' whenever creating a project.",
      ),
    title: z.string().nullable().optional(),
    area: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Area key: 'research' (科研) | 'oss' (开源) | 'life' (生活), or null if unmentioned.",
      ),
    existing_ref: z.string().nullable().optional(),
    conference_id: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Verified conference record id returned by query_conferences in this conversation. Program derives exact milestones automatically; do NOT copy conference dates into deadline or individual tasks.",
      ),
    deadline: z.string().nullable().optional(),
    deadline_venue: z.string().nullable().optional(),
  })
  .strict();

export const IntakeStateWireSchema = z
  .object({
    shape: z.enum(["single_card", "tree", "standalone_list"]),
    archetype: z.enum(["event", "deliverable", "plan", "chore"]),
    project: IntakeProjectWireSchema.nullable().optional(),
    items: z.array(IntakeItemWireSchema).min(1).max(15),
    note: z.string().nullable().optional(),
  })
  .strict();

export type IntakeItemWire = z.infer<typeof IntakeItemWireSchema>;
export type IntakeProjectWire = z.infer<typeof IntakeProjectWireSchema>;
export type IntakeStateWire = z.infer<typeof IntakeStateWireSchema>;

const TBD_TOKENS = new Set([
  "tbd",
  "unknown",
  "unsure",
  "uncertain",
  "none",
  "n/a",
  "na",
  "待定",
  "待确认",
  "不确定",
  "未知",
  "无",
  "暂无",
  "没有",
]);

export function normalizeWireSlot(raw: string | null | undefined): SlotValue {
  if (raw === null || raw === undefined) return MISSING_SLOT;
  const trimmed = raw.trim();
  if (!trimmed) return MISSING_SLOT;
  if (TBD_TOKENS.has(trimmed.toLowerCase())) return TBD_SLOT;
  return { state: "known", value: trimmed };
}

function toWireSlot(slot: SlotValue | undefined): string | null {
  if (!slot || slot.state === "missing") return null;
  if (slot.state === "tbd") return "tbd";
  return slot.value?.trim() || null;
}

export function normalizeIntakeWireState(wire: IntakeStateWire): IntakeState {
  const project: IntakeProject | null = wire.project
    ? {
        slug: wire.project.slug?.trim() || null,
        title: normalizeWireSlot(wire.project.title),
        area: normalizeWireSlot(wire.project.area),
        existing_ref: wire.project.existing_ref?.trim() || null,
        conference_id: wire.project.conference_id?.trim() || null,
        deadline: normalizeWireSlot(wire.project.deadline),
        deadline_venue: wire.project.deadline_venue?.trim() || null,
      }
    : null;

  const items: IntakeItem[] = wire.items.map((it) => ({
    archetype: it.archetype,
    stage_title: it.stage_title?.trim() || null,
    kind: it.kind?.trim() || "misc",
    priority: it.priority ?? "med",
    status: it.status ?? "backlog",
    slots: {
      title: normalizeWireSlot(it.title),
      area: normalizeWireSlot(it.area),
      date: normalizeWireSlot(it.date),
      time_window: normalizeWireSlot(it.time_window),
      location_or_format: normalizeWireSlot(it.location_or_format),
      scope: normalizeWireSlot(it.scope),
      prep_steps: normalizeWireSlot(it.prep_steps),
      blocker: normalizeWireSlot(it.blocker),
      project_ref: normalizeWireSlot(it.project_ref),
      recurrence: normalizeWireSlot(it.recurrence),
      external_ref: normalizeWireSlot(it.external_ref),
    },
    ...(it.times !== undefined
      ? {
          times: it.times.map((t) => ({
            role: t.role,
            date: t.date.trim(),
            ...(t.time_window !== undefined ? { time_window: t.time_window?.trim() || null } : {}),
            ...(t.before !== undefined ? { before: t.before } : {}),
            ...(t.evidence !== undefined ? { evidence: t.evidence?.trim() || null } : {}),
          })),
        }
      : {}),
    checklist: (it.checklist ?? [])
      .map((c) => ({ title: c.title.trim(), done: Boolean(c.done) }))
      .filter((c) => c.title.length > 0),
    blocked_by_refs: (it.blocked_by_refs ?? []).map((r) => r.trim()).filter(Boolean),
    notes: it.notes?.trim() ?? "",
  }));

  return {
    shape: wire.shape,
    archetype: wire.archetype,
    project,
    items,
    note: wire.note?.trim() || null,
  };
}

export function toWireIntakeState(state: IntakeState): IntakeStateWire {
  return {
    shape: state.shape,
    archetype: state.archetype,
    project: state.project
      ? {
          slug: state.project.slug,
          title: toWireSlot(state.project.title),
          area: toWireSlot(state.project.area),
          existing_ref: state.project.existing_ref,
          conference_id: state.project.conference_id ?? null,
          deadline: toWireSlot(state.project.deadline),
          deadline_venue: state.project.deadline_venue ?? null,
        }
      : null,
    items: state.items.map((it) => ({
      archetype: it.archetype,
      stage_title: it.stage_title,
      kind: it.kind,
      priority: it.priority,
      status: it.status,
      title: toWireSlot(it.slots.title),
      area: toWireSlot(it.slots.area),
      date: toWireSlot(it.slots.date),
      time_window: toWireSlot(it.slots.time_window),
      location_or_format: toWireSlot(it.slots.location_or_format),
      scope: toWireSlot(it.slots.scope),
      prep_steps: toWireSlot(it.slots.prep_steps),
      blocker: toWireSlot(it.slots.blocker),
      project_ref: toWireSlot(it.slots.project_ref),
      recurrence: toWireSlot(it.slots.recurrence),
      external_ref: toWireSlot(it.slots.external_ref),
      ...(it.times !== undefined ? { times: it.times } : {}),
      checklist: it.checklist.map(normalizeDraftChecklistItem),
      blocked_by_refs: it.blocked_by_refs,
      notes: it.notes || null,
    })),
    note: state.note ?? null,
  };
}

export interface IntakeQuestion {
  slotKey: string;
  text: string;
  allowTbd: boolean;
  required: boolean;
}

export interface IntakeEvaluation {
  ready: boolean;
  capturedSummary: string;
  questions: IntakeQuestion[];
}

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const AREA_LABEL_ZH: Record<string, string> = {
  research: "科研",
  oss: "开源",
  life: "生活",
};

const EXPLICIT_CLOCK_RE = /\b([01]?\d|2[0-3]):([0-5]\d)\b/;
const DATE_ONLY_RE = /^(\d{4}-\d{2}-\d{2})$/;
const VALID_RECURRENCES = new Set<RecurrenceRule>(["daily", "weekly", "monthly", "yearly"]);

function hasKnownValue(slot: SlotValue | undefined): boolean {
  return slot?.state === "known" && Boolean(slot.value?.trim());
}

function isSlotResolved(slot: SlotValue | undefined): boolean {
  if (!slot) return false;
  if (slot.state === "tbd") return true;
  return slot.state === "known" && Boolean(slot.value?.trim());
}

function findTimeEntryForSlot(
  item: IntakeItem,
  slotName: "date" | "due_date" | "time_window",
): IntakeTimeEntry | undefined {
  if (!item.times || item.times.length === 0) return undefined;
  if (slotName === "due_date") {
    return item.times.find((t) => t.role === "due");
  }
  if (item.archetype === "event") {
    return (
      item.times.find((t) => t.role === "scheduled") ?? item.times.find((t) => t.role === "due")
    );
  }
  return item.times.find((t) => t.role === "due") ?? item.times.find((t) => t.role === "scheduled");
}

function getItemSlotBySpecName(item: IntakeItem, slotName: string): SlotValue | undefined {
  switch (slotName) {
    case "title":
      return item.slots.title;
    case "area":
      return item.slots.area;
    case "date":
    case "due_date":
      if (item.times && item.times.length > 0) {
        const entry = findTimeEntryForSlot(item, slotName);
        return entry ? normalizeWireSlot(entry.date) : MISSING_SLOT;
      }
      return item.slots.date;
    case "time_window":
      if (item.times && item.times.length > 0) {
        const entry = findTimeEntryForSlot(item, "time_window");
        if (!entry) return MISSING_SLOT;
        return entry.time_window?.trim() ? normalizeWireSlot(entry.time_window) : MISSING_SLOT;
      }
      return item.slots.time_window;
    case "location_or_format":
      return item.slots.location_or_format;
    case "scope":
      return item.slots.scope;
    case "prep_steps":
      if (item.checklist.length > 0) {
        return { state: "known", value: `${item.checklist.length}` };
      }
      return item.slots.prep_steps;
    case "blocker":
      return item.slots.blocker;
    case "project_ref":
      return item.slots.project_ref;
    case "recurrence":
      return item.slots.recurrence;
    case "external_ref":
      return item.slots.external_ref;
    default:
      return undefined;
  }
}

function formatAreaHuman(config: SlatuiConfig, areaKey: string, lang: PromptLanguage): string {
  const matched = resolveAreaConfigByAlias(config, areaKey);
  if (lang === "zh") {
    return AREA_LABEL_ZH[(matched?.key ?? areaKey).toLowerCase()] ?? matched?.label ?? areaKey;
  }
  return matched?.label ?? areaKey;
}

function formatDateSummary(rawDate: string, lang: PromptLanguage): string {
  const trimmed = rawDate.trim();
  const m = DATE_ONLY_RE.exec(trimmed);
  if (m?.[1]) {
    const dt = new Date(`${m[1]}T12:00:00`);
    if (!Number.isNaN(dt.getTime())) {
      const wd = (lang === "zh" ? WEEKDAYS_ZH : WEEKDAYS_EN)[dt.getDay()] ?? "";
      return wd ? `${m[1]} (${wd})` : m[1];
    }
  }
  return trimmed;
}

function buildCapturedSummary(
  state: IntakeState,
  spec: IntakeSpec,
  config: SlatuiConfig,
  lang: PromptLanguage,
): string {
  const isZh = lang === "zh";
  const archSpec = spec.archetypes[state.archetype];
  const archLabel = archSpec ? (isZh ? archSpec.label_zh : archSpec.label_en) : state.archetype;

  if (state.shape === "tree") {
    const projTitle = hasKnownValue(state.project?.title)
      ? state.project?.title.value?.trim()
      : isZh
        ? "未命名项目"
        : "Untitled project";
    const parts = [
      isZh ? `已识别（${archLabel}）：「${projTitle}」` : `Captured (${archLabel}): "${projTitle}"`,
    ];
    if (hasKnownValue(state.project?.area) && state.project?.area.value) {
      parts.push(
        `${isZh ? "领域" : "Area"}: ${formatAreaHuman(config, state.project.area.value, lang)}`,
      );
    }
    if (state.items.length > 0) {
      parts.push(isZh ? `${state.items.length} 个子任务` : `${state.items.length} subtask(s)`);
    }
    if (hasKnownValue(state.project?.deadline) && state.project?.deadline.value) {
      parts.push(
        `${isZh ? "截止" : "Deadline"}: ${formatDateSummary(state.project.deadline.value, lang)}`,
      );
    }
    return parts.join(" · ");
  }

  if (state.items.length === 1 && state.items[0]) {
    const item = state.items[0];
    const title = hasKnownValue(item.slots.title)
      ? item.slots.title.value?.trim()
      : isZh
        ? "待命名事项"
        : "Untitled";
    const parts = [
      isZh ? `已识别（${archLabel}）：「${title}」` : `Captured (${archLabel}): "${title}"`,
    ];
    if (item.times && item.times.length > 0) {
      const formatted = item.times
        .map((t) => {
          const label = t.role === "scheduled" ? (isZh ? "日程" : "Sched") : isZh ? "截止" : "Due";
          const beforeTag = t.before ? (isZh ? "（不含当日）" : " (excl.)") : "";
          const dateSlot = normalizeWireSlot(t.date);
          const dateText =
            dateSlot.state === "tbd" ? (isZh ? "待定" : "TBD") : formatDateSummary(t.date, lang);
          const twSlot = normalizeWireSlot(t.time_window);
          const tw =
            twSlot.state === "known" && twSlot.value?.trim()
              ? ` ${twSlot.value.trim()}`
              : twSlot.state === "tbd"
                ? isZh
                  ? " 时段待定"
                  : " time TBD"
                : "";
          return `${label}: ${dateText}${tw}${beforeTag}`;
        })
        .join(" · ");
      parts.push(formatted);
    } else if (hasKnownValue(item.slots.date) && item.slots.date.value) {
      parts.push(`${isZh ? "日期" : "Date"}: ${formatDateSummary(item.slots.date.value, lang)}`);
    } else if (item.slots.date.state === "tbd") {
      parts.push(isZh ? "日期: 待定" : "Date: TBD");
    }
    if (
      !item.times?.length &&
      hasKnownValue(item.slots.time_window) &&
      item.slots.time_window.value
    ) {
      parts.push(`${isZh ? "时段" : "Time"}: ${item.slots.time_window.value.trim()}`);
    }
    if (hasKnownValue(item.slots.area) && item.slots.area.value) {
      parts.push(
        `${isZh ? "领域" : "Area"}: ${formatAreaHuman(config, item.slots.area.value, lang)}`,
      );
    }
    if (item.checklist.length > 0) {
      parts.push(
        isZh ? `清单 ${item.checklist.length} 项` : `${item.checklist.length} checklist item(s)`,
      );
    }
    return parts.join(" · ");
  }

  return isZh
    ? `已识别 ${state.items.length} 项独立事项`
    : `Captured ${state.items.length} standalone item(s)`;
}

export function evaluateIntakeState(
  state: IntakeState,
  spec: IntakeSpec,
  config: SlatuiConfig,
  lang: PromptLanguage,
  round: number,
  askedSlotKeys: Set<string>,
  verifiedConferences?: ReadonlyMap<string, VerifiedConferenceEntry>,
): IntakeEvaluation {
  const isZh = lang === "zh";
  const capturedSummary = buildCapturedSummary(state, spec, config, lang);
  const questions: IntakeQuestion[] = [];
  const seenKeys = new Set<string>();

  const pushQuestion = (q: IntakeQuestion) => {
    if (questions.length >= 3) return;
    if (seenKeys.has(q.slotKey)) return;
    if (!q.text.trim()) return;
    seenKeys.add(q.slotKey);
    questions.push(q);
  };

  if (state.shape === "tree") {
    const planSpec = spec.archetypes.plan;
    if (planSpec) {
      const checkPlanSlot = (slotName: string, slotValue: SlotValue | undefined) => {
        const slotSpec = planSpec.slots[slotName];
        if (!slotSpec) return;
        const resolved = isSlotResolved(slotValue);
        if (resolved) return;

        const key = `plan:${slotName}`;
        // Required slots keep asking while missing (until known/tbd/skip/max rounds);
        // optional ask_if_missing slots are asked at most once.
        const shouldAsk =
          slotSpec.required || (round === 0 && slotSpec.ask_if_missing && !askedSlotKeys.has(key));
        if (!shouldAsk) return;

        pushQuestion({
          slotKey: key,
          text: isZh ? slotSpec.ask_zh || slotSpec.label_zh : slotSpec.ask_en || slotSpec.label_en,
          allowTbd: slotSpec.allow_tbd,
          required: slotSpec.required,
        });
      };

      const titleSlot = state.project?.existing_ref
        ? { state: "known" as const, value: state.project.existing_ref }
        : state.project?.title;
      checkPlanSlot("project_title", titleSlot);
      checkPlanSlot("area", state.project?.area);

      const tasksResolved =
        state.items.length >= 1 && state.items.every((it) => hasKnownValue(it.slots.title));
      checkPlanSlot("tasks", tasksResolved ? { state: "known", value: "ok" } : MISSING_SLOT);
      const rawConfId = state.project?.conference_id?.trim() || "";
      const verifiedConf =
        rawConfId && verifiedConferences ? verifiedConferences.get(rawConfId) : undefined;
      checkPlanSlot(
        "deadline",
        verifiedConf
          ? { state: "known", value: formatConferenceVenueLabel(verifiedConf) }
          : state.project?.deadline,
      );
    }

    return {
      ready: questions.length === 0,
      capturedSummary,
      questions,
    };
  }

  for (let i = 0; i < state.items.length; i += 1) {
    const item = state.items[i];
    if (!item) continue;
    const archSpec = spec.archetypes[item.archetype];
    if (!archSpec) continue;

    for (const [slotName, slotSpec] of Object.entries(archSpec.slots)) {
      const slotValue = getItemSlotBySpecName(item, slotName);
      if (isSlotResolved(slotValue)) continue;

      const slotKey = state.items.length === 1 ? slotName : `item${i}:${slotName}`;
      const isOptionalRound0 =
        round === 0 && slotSpec.ask_if_missing && !askedSlotKeys.has(slotKey);
      // Required slots keep asking while missing; optional ask_if_missing slots ask at most once.
      const isRequiredMissing = slotSpec.required;

      if (!isRequiredMissing && !isOptionalRound0) continue;

      const rawPrompt = isZh
        ? slotSpec.ask_zh || slotSpec.label_zh
        : slotSpec.ask_en || slotSpec.label_en;
      const itemLabel = hasKnownValue(item.slots.title) ? item.slots.title.value?.trim() : "";
      const text =
        state.items.length > 1 && itemLabel
          ? isZh
            ? `「${itemLabel}」${rawPrompt}`
            : `[${itemLabel}] ${rawPrompt}`
          : rawPrompt;

      pushQuestion({
        slotKey,
        text,
        allowTbd: slotSpec.allow_tbd,
        required: slotSpec.required,
      });
    }
  }

  return {
    ready: questions.length === 0,
    capturedSummary,
    questions,
  };
}

function setItemSlotBySpecName(item: IntakeItem, slotName: string, nextValue: SlotValue): void {
  if (
    item.times &&
    item.times.length > 0 &&
    (slotName === "date" || slotName === "due_date" || slotName === "time_window")
  ) {
    const encoded = toWireSlot(nextValue);
    const existing = findTimeEntryForSlot(item, slotName);
    if (existing) {
      if (slotName === "time_window") {
        existing.time_window = encoded;
      } else if (encoded !== null) {
        existing.date = encoded;
        // Clear stale model evidence so user quick-pick/skip overrides are never reverted.
        existing.evidence = null;
      } else {
        item.times = item.times.filter((t) => t !== existing);
      }
    } else if (encoded !== null) {
      const targetRole: IntakeTimeEntry["role"] =
        slotName === "due_date" ? "due" : item.archetype === "event" ? "scheduled" : "due";
      if (slotName === "time_window") {
        item.times.push({ role: targetRole, date: "tbd", time_window: encoded });
      } else {
        item.times.push({ role: targetRole, date: encoded });
      }
    }
    return;
  }
  switch (slotName) {
    case "title":
      item.slots.title = nextValue;
      break;
    case "area":
      item.slots.area = nextValue;
      break;
    case "date":
    case "due_date":
      item.slots.date = nextValue;
      break;
    case "time_window":
      item.slots.time_window = nextValue;
      break;
    case "location_or_format":
      item.slots.location_or_format = nextValue;
      break;
    case "scope":
      item.slots.scope = nextValue;
      break;
    case "prep_steps":
      item.slots.prep_steps = nextValue;
      break;
    case "blocker":
      item.slots.blocker = nextValue;
      break;
    case "project_ref":
      item.slots.project_ref = nextValue;
      break;
    case "recurrence":
      item.slots.recurrence = nextValue;
      break;
    case "external_ref":
      item.slots.external_ref = nextValue;
      break;
  }
}

export function resolveSkippedIntakeState(
  state: IntakeState,
  spec: IntakeSpec,
  config: SlatuiConfig,
  scope?: WorkspaceScope,
): IntakeState {
  const next = structuredClone(state);

  if (next.shape === "tree") {
    const planDefaultArea =
      scope?.areaKey ?? spec.archetypes.plan?.default_area ?? config.general.default_area;
    if (next.project) {
      if (next.project.area.state === "missing") {
        next.project.area = { state: "known", value: planDefaultArea };
      }
      if (next.project.deadline.state === "missing") {
        next.project.deadline = TBD_SLOT;
      }
    }
    const projectArea = hasKnownValue(next.project?.area)
      ? (next.project?.area.value as string)
      : planDefaultArea;
    for (const item of next.items) {
      if (item.slots.area.state === "missing") {
        const fallbackArea =
          scope?.areaKey ?? spec.archetypes[item.archetype]?.default_area ?? projectArea;
        item.slots.area = { state: "known", value: fallbackArea };
      }
    }
    return next;
  }

  for (const item of next.items) {
    const archSpec = spec.archetypes[item.archetype];
    const defaultArea = scope?.areaKey ?? archSpec?.default_area ?? config.general.default_area;
    if (item.slots.area.state === "missing") {
      item.slots.area = { state: "known", value: defaultArea };
    }
    if (!archSpec) continue;
    for (const [slotName, slotSpec] of Object.entries(archSpec.slots)) {
      if (!slotSpec.required && !slotSpec.ask_if_missing) continue;
      if (slotName === "area" || slotName === "title") continue;
      const cur = getItemSlotBySpecName(item, slotName);
      if (cur?.state === "missing") {
        setItemSlotBySpecName(item, slotName, TBD_SLOT);
      }
    }
  }

  return next;
}

function normalizeAreaKey(config: SlatuiConfig, raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return config.general.default_area;
  return resolveAreaConfigByAlias(config, trimmed)?.key ?? config.general.default_area;
}

const KIND_KEYWORD_RULES: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "pr", pattern: /\bpr\s*#?\d+\b|合入\s*pr|合并\s*pr|提交\s*pr/i },
  { kind: "release", pattern: /发版|\brelease\b|\btag\b|\bchangelog\b/i },
  { kind: "doc", pattern: /\breleasenote\b|\breadme\b|文档/i },
  {
    kind: "bug",
    pattern: /\bissue\s*#?\d*\b|内存泄漏|报错|截断|超时|\bbug\b|ci\s*挂|ci\s*失败|修一下/i,
  },
  { kind: "health", pattern: /洗牙|体检|医院|口腔|看病/i },
  { kind: "finance", pattern: /房租|电费|水费|账单|报销/i },
  { kind: "trip", pattern: /高铁|机票|出差|回老家|行程/i },
  { kind: "paper", pattern: /写作|\bmethod\b|论文|架构图|\brebuttal\b|摘要|终稿/i },
  { kind: "read", pattern: /调研|精读|文献|\bpaper\s+reading\b/i },
];

const STRONG_NON_MEET_KINDS = new Set(["health", "finance", "trip"]);

function inferKindFromText(haystack: string): string | null {
  for (const rule of KIND_KEYWORD_RULES) {
    if (rule.pattern.test(haystack)) return rule.kind;
  }
  return null;
}

function resolveDefaultKindForArea(
  archetype: IntakeItem["archetype"],
  resolvedArea: string,
  spec: IntakeSpec,
): string {
  if (archetype === "event") return "meet";
  if (archetype === "chore") return "errand";
  if (archetype === "deliverable") {
    if (resolvedArea === "oss") return "code";
    if (resolvedArea === "life") return "errand";
    return "exp";
  }
  return spec.archetypes[archetype]?.default_kind ?? "misc";
}

export function resolveItemKind(
  item: Pick<IntakeItem, "archetype" | "kind" | "stage_title" | "slots">,
  resolvedArea: string,
  spec: IntakeSpec,
): string {
  const rawKind = item.kind.trim().toLowerCase();
  const haystack = [
    item.slots.title.value ?? "",
    item.stage_title ?? "",
    item.slots.external_ref.value ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  const keywordKind = haystack ? inferKindFromText(haystack) : null;

  if (!rawKind || rawKind === "misc") {
    return keywordKind ?? resolveDefaultKindForArea(item.archetype, resolvedArea, spec);
  }

  if (rawKind === "exp") {
    if (keywordKind) return keywordKind;
    if (resolvedArea === "oss" || resolvedArea === "life") {
      return resolveDefaultKindForArea(item.archetype, resolvedArea, spec);
    }
    return rawKind;
  }

  if (rawKind === "meet" && keywordKind && STRONG_NON_MEET_KINDS.has(keywordKind)) {
    return keywordKind;
  }

  return rawKind;
}

export function stripRedundantStagePrefix(title: string, stageTitle: string | null): string {
  const cleanTitle = title.trim();
  const cleanStage = stageTitle?.trim();
  if (!cleanTitle || !cleanStage) return cleanTitle;
  const escaped = cleanStage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = cleanTitle.replace(new RegExp(`^${escaped}[:：\\-—\\s]+`, "i"), "").trim();
  return stripped.length > 0 ? stripped : cleanTitle;
}

function buildAsciiSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned) return cleaned.slice(0, 32);
  return `plan-${Date.now().toString(36).slice(-5)}`;
}

const DATE_TBD_RE = /日期.*(待定|未定|待确认)|date\s+tbd/i;
const TIME_TBD_RE = /(时段|时间).*(待定|未定|待确认)|time\s+tbd/i;
const FORMAT_TBD_RE = /(形式|线上|线下|地点).*(待定|未定|待确认)|format\s+tbd/i;
const SCOPE_DENIED_MSG = "Target unavailable in the requested scope.";

function resolveDateOnlyYmd(rawDate: string, now: Date): string | null {
  return resolveCalendarDate(rawDate, now)?.ymd ?? null;
}

const EXACT_SINGLE_CLOCK_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const TIME_RANGE_BODY_RE = /^([01]?\d|2[0-3]):([0-5]\d)\s*[-–—~]\s*([01]?\d|2[0-3]):([0-5]\d)$/;
const EXPLICIT_TZ_TOKEN_SRC = "(?:Z|AoE|(?:UTC|GMT)(?:\\s*[+-]\\s*\\d{1,2}(?::\\d{2})?)?)";
const PREFIX_EXPLICIT_TZ_RE = new RegExp(`^(${EXPLICIT_TZ_TOKEN_SRC})\\s+(.+)$`, "i");
const SUFFIX_EXPLICIT_TZ_RE = new RegExp(`^(.+?)\\s*(${EXPLICIT_TZ_TOKEN_SRC})$`, "i");
const SUFFIX_OFFSET_TZ_RE = /^(.+?)(?:\s+([+-]\d{2}:?\d{2})|\+(\d{2}:?\d{2}))$/;
const PREFIX_AMBIG_TZ_RE = /^([A-Z]{2,5})\s+(.+)$/i;
const SUFFIX_AMBIG_TZ_RE = /^(.+?)\s+([A-Z]{2,5})$/i;
const EXPLICIT_TZ_ABBRS = new Set(["UTC", "GMT", "AOE"]);
// Reuse core timezone abbreviations (excluding explicit UTC/GMT/AoE) plus common ambiguous North American zones.
const AMBIGUOUS_TZ_ABBRS = new Set([
  ...Object.keys(CONF_TZ_ABBR_OFFSETS).filter((k) => !EXPLICIT_TZ_ABBRS.has(k)),
  "CT",
  "CST",
  "CDT",
  "MT",
  "MST",
  "MDT",
]);
const MERIDIEM_EN_CLOCK_RE = /\b([01]?\d|2[0-3]):([0-5]\d)\s*(AM|PM)\b/i;
const MERIDIEM_ZH_CLOCK_RE = /(上午|早晨|早上|凌晨|下午|晚上|傍晚|晚)\s*([01]?\d|2[0-3]):([0-5]\d)/;

function extractClockTime(
  body: string,
  allowNoonDeadline = false,
): { hh: string; mm: string } | null {
  if (allowNoonDeadline && isNoonDeadlineWindow(body)) {
    return { hh: "12", mm: "00" };
  }
  const firstClock = EXPLICIT_CLOCK_RE.exec(body);
  const enMatch = MERIDIEM_EN_CLOCK_RE.exec(body);
  if (
    enMatch?.[1] &&
    enMatch?.[2] &&
    enMatch?.[3] &&
    (!firstClock || enMatch.index === firstClock.index)
  ) {
    let hour = Number(enMatch[1]);
    const isPm = enMatch[3].toUpperCase() === "PM";
    if (hour >= 1 && hour <= 12) {
      if (isPm && hour < 12) hour += 12;
      else if (!isPm && hour === 12) hour = 0;
    }
    return { hh: String(hour).padStart(2, "0"), mm: enMatch[2] };
  }
  const zhMatch = MERIDIEM_ZH_CLOCK_RE.exec(body);
  if (
    zhMatch?.[1] &&
    zhMatch?.[2] &&
    zhMatch?.[3] &&
    (!firstClock || zhMatch.index <= firstClock.index)
  ) {
    let hour = Number(zhMatch[2]);
    const period = zhMatch[1];
    if (/^(下午|晚上|傍晚|晚)$/.test(period) && hour >= 1 && hour <= 11) hour += 12;
    else if (period === "凌晨" && hour === 12) hour = 0;
    return { hh: String(hour).padStart(2, "0"), mm: zhMatch[3] };
  }
  if (firstClock?.[1] && firstClock?.[2]) {
    return { hh: firstClock[1].padStart(2, "0"), mm: firstClock[2] };
  }
  return null;
}

function splitTimeWindowTimezone(raw: string): {
  body: string;
  namedTz: string | null;
  offsetTz: string | null;
} {
  const tw = raw.trim();
  const prefixMatch = PREFIX_EXPLICIT_TZ_RE.exec(tw);
  if (prefixMatch?.[1] && prefixMatch?.[2] && EXPLICIT_CLOCK_RE.test(prefixMatch[2])) {
    return {
      body: prefixMatch[2].trim(),
      namedTz: prefixMatch[1].replace(/\s+/g, ""),
      offsetTz: null,
    };
  }
  const suffixMatch = SUFFIX_EXPLICIT_TZ_RE.exec(tw);
  if (suffixMatch?.[1] && suffixMatch?.[2] && EXPLICIT_CLOCK_RE.test(suffixMatch[1])) {
    const named = suffixMatch[2].replace(/\s+/g, "");
    // Avoid swallowing a bare trailing "z" from unrelated words unless it attaches directly to digits/space.
    if (named.toUpperCase() !== "Z" || /\d\s*Z$/i.test(tw)) {
      return { body: suffixMatch[1].trim(), namedTz: named, offsetTz: null };
    }
  }
  // Keep bare `HH:mm-HH:mm` / `HH:mm -HH:mm` as time ranges instead of negative UTC offsets.
  if (!TIME_RANGE_BODY_RE.test(tw)) {
    const offMatch = SUFFIX_OFFSET_TZ_RE.exec(tw);
    const offsetRaw = offMatch?.[2] ?? (offMatch?.[3] ? `+${offMatch[3]}` : null);
    if (offMatch?.[1] && offsetRaw && EXPLICIT_CLOCK_RE.test(offMatch[1])) {
      return { body: offMatch[1].trim(), namedTz: null, offsetTz: offsetRaw };
    }
  }
  for (const [re, idx] of [
    [PREFIX_AMBIG_TZ_RE, 1],
    [SUFFIX_AMBIG_TZ_RE, 2],
  ] as const) {
    const m = re.exec(tw);
    const abbr = m?.[idx];
    const other = m?.[idx === 1 ? 2 : 1];
    if (
      abbr &&
      other &&
      AMBIGUOUS_TZ_ABBRS.has(abbr.toUpperCase()) &&
      EXPLICIT_CLOCK_RE.test(other)
    ) {
      throw new Error(
        `Ambiguous timezone "${abbr}" in time_window "${raw}". Use UTC, GMT, Z, AoE, or an explicit offset like +08:00.`,
      );
    }
  }
  return { body: tw, namedTz: null, offsetTz: null };
}

const ANY_CLOCK_TOKEN_RE = /\b(\d{1,2}):(\d{2})\b/g;

function findInvalidClockToken(body: string): string | null {
  for (const m of body.matchAll(ANY_CLOCK_TOKEN_RE)) {
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 23 || min > 59) return m[0];
  }
  return null;
}

function parseIntakeDateRaw(
  rawDate: string,
  timeWindow: string | null | undefined,
  now: Date,
  allowNoonDeadline = false,
): string {
  const trimmed = rawDate.trim();
  const ymd = resolveDateOnlyYmd(trimmed, now);
  if (ymd && timeWindow) {
    const { body, namedTz, offsetTz } = splitTimeWindowTimezone(timeWindow);
    const invalidClock = findInvalidClockToken(body);
    if (invalidClock) {
      throw new Error(
        `Invalid clock time "${invalidClock}" in time_window "${timeWindow}". Use valid 00:00-23:59.`,
      );
    }
    const clock = extractClockTime(body, allowNoonDeadline);
    if (clock) {
      if (namedTz) {
        if (namedTz.toUpperCase() === "Z") {
          return parseTimeInput(`${ymd}T${clock.hh}:${clock.mm}:00Z`, now);
        }
        const normalizedTz = namedTz.replace(/^GMT/i, "UTC");
        const converted = parseConferenceDeadline(
          `${ymd} ${clock.hh}:${clock.mm}:00`,
          normalizedTz,
        );
        if (!converted) {
          throw new Error(`Invalid timezone in time_window "${timeWindow}".`);
        }
        return converted;
      }
      if (offsetTz) {
        const normalizedOffset = offsetTz.includes(":")
          ? offsetTz
          : `${offsetTz.slice(0, 3)}:${offsetTz.slice(3)}`;
        return parseTimeInput(`${ymd}T${clock.hh}:${clock.mm}:00${normalizedOffset}`, now);
      }
      const combined = `${ymd} ${clock.hh}:${clock.mm}`;
      parseTimeInput(combined, now);
      return combined;
    }
  }
  if (ymd) {
    parseTimeInput(ymd, now);
    return ymd;
  }
  const parsed = normalizeOptionalTime(trimmed, now);
  if (!parsed) {
    throw new Error(`Invalid date "${rawDate}".`);
  }
  return trimmed;
}

function resolveIntakeAreaKeyStrict(config: SlatuiConfig, raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return resolveAreaConfigByAlias(config, trimmed)?.key ?? trimmed.toLowerCase();
}

function checkStageScope(
  db: Database,
  projectId: string,
  stageTitle: string | null,
  scope: WorkspaceScope | undefined,
  errors: string[],
): void {
  if (!stageTitle || !scope) return;
  const existingStage = listNodes(db, { parentId: projectId, nodeType: "stage" }).find(
    (s) => s.title.toLowerCase() === stageTitle.toLowerCase(),
  );
  if (existingStage && !scope.node(existingStage)) {
    errors.push(SCOPE_DENIED_MSG);
  }
}

const PREP_PLACEHOLDER_RE = /^(?:done|ready|completed|finished|ok|yes|已准备|已完成|准备好|\d+)$/i;

function resolveDateAndNotes(
  item: IntakeItem,
  now: Date,
  lang: PromptLanguage,
  errors: string[],
): { rawForNormalize: string | null; extraNotes: string[] } {
  const isZh = lang === "zh";
  const extraNotes: string[] = [];
  let rawForNormalize: string | null = null;
  const combinedExisting = () => [item.notes, ...extraNotes].join(" ");

  let parsedKnownDate = false;
  if (hasKnownValue(item.slots.date) && item.slots.date.value) {
    const tw =
      hasKnownValue(item.slots.time_window) && item.slots.time_window.value
        ? item.slots.time_window.value
        : null;
    try {
      rawForNormalize = parseIntakeDateRaw(item.slots.date.value, tw, now);
      parsedKnownDate = true;
    } catch (error) {
      const label =
        hasKnownValue(item.slots.title) && item.slots.title.value
          ? `task "${item.slots.title.value.trim()}"`
          : "task";
      const message = error instanceof Error ? error.message : "";
      errors.push(
        /timezone|clock|time_window/i.test(message)
          ? message
          : `Invalid ${label} date "${item.slots.date.value}".`,
      );
    }
  } else if (item.slots.date.state === "tbd" && !DATE_TBD_RE.test(combinedExisting())) {
    extraNotes.push(isZh ? "日期待定" : "date TBD");
  }

  if (hasKnownValue(item.slots.time_window) && item.slots.time_window.value) {
    const tw = item.slots.time_window.value.trim();
    // Only omit time_window from notes when it was fully consumed as a single local clock on a known date.
    if (!(parsedKnownDate && EXACT_SINGLE_CLOCK_RE.test(tw))) {
      extraNotes.push(tw);
    }
  } else if (
    item.slots.time_window.state === "tbd" &&
    item.archetype === "event" &&
    !TIME_TBD_RE.test(combinedExisting())
  ) {
    extraNotes.push(isZh ? "具体时段待定" : "time TBD");
  }

  if (hasKnownValue(item.slots.location_or_format) && item.slots.location_or_format.value) {
    extraNotes.push(item.slots.location_or_format.value.trim());
  } else if (
    item.slots.location_or_format.state === "tbd" &&
    item.archetype === "event" &&
    !FORMAT_TBD_RE.test(combinedExisting())
  ) {
    extraNotes.push(isZh ? "形式待定" : "format TBD");
  }

  if (hasKnownValue(item.slots.scope) && item.slots.scope.value) {
    extraNotes.push(item.slots.scope.value.trim());
  } else if (item.slots.scope.state === "tbd" && item.archetype === "deliverable") {
    extraNotes.push(isZh ? "具体范围待定" : "scope TBD");
  }

  // Preserve explicit prep details verbatim unless they are placeholders or already in the checklist.
  if (hasKnownValue(item.slots.prep_steps) && item.slots.prep_steps.value) {
    const prep = item.slots.prep_steps.value.trim();
    const prepLower = prep.toLowerCase();
    const coveredByChecklist = item.checklist.some((c) =>
      normalizeDraftChecklistItem(c).title.trim().toLowerCase().includes(prepLower),
    );
    if (prep && !PREP_PLACEHOLDER_RE.test(prep) && !coveredByChecklist) {
      extraNotes.push(prep);
    }
  }

  return { rawForNormalize, extraNotes };
}

function mergeNotes(base: string, extras: string[]): string {
  const parts: string[] = [];
  const baseTrimmed = base.trim();
  if (baseTrimmed) parts.push(baseTrimmed);
  for (const extra of extras) {
    const t = extra.trim();
    if (!t) continue;
    if (parts.some((p) => p.toLowerCase().includes(t.toLowerCase()))) continue;
    parts.push(t);
  }
  return parts.join("；");
}

function resolveScopedProject(
  db: Database,
  rawRef: string,
  scope: WorkspaceScope | undefined,
  errors: string[],
): { id: string; ref: string; areaKey: string } | null {
  const trimmed = rawRef.trim();
  const proj = resolveProjectRef(db, trimmed);
  if (proj) {
    if (scope && !scope.node(proj)) {
      errors.push(SCOPE_DENIED_MSG);
      return null;
    }
    return {
      id: proj.id,
      ref: proj.slug ? `@${proj.slug}` : `#${proj.seq_id}`,
      areaKey: proj.area_key,
    };
  }
  // Allow unambiguous exact localized project title within visible scope.
  const lower = trimmed.toLowerCase();
  const titleMatches = listProjects(db)
    .filter((p) => !scope || scope.node(p))
    .filter((p) => p.title.trim().toLowerCase() === lower);
  if (titleMatches.length === 1 && titleMatches[0]) {
    const matched = titleMatches[0];
    return {
      id: matched.id,
      ref: matched.slug ? `@${matched.slug}` : `#${matched.seq_id}`,
      areaKey: matched.area_key,
    };
  }
  if (titleMatches.length > 1) {
    errors.push(
      `Ambiguous project "${trimmed}": matches ${titleMatches.length} visible projects. Use @slug or #seq_id.`,
    );
    return null;
  }
  errors.push(`Project not found: "${trimmed}".`);
  return null;
}

function validateItemTimes(item: IntakeItem): string | null {
  if (!item.times || item.times.length === 0) return null;
  if (item.slots.date.state !== "missing" || item.slots.time_window.state !== "missing") {
    return "Cannot mix times[] with outer date or time_window on the same item.";
  }
  const seenRoles = new Set<string>();
  for (const entry of item.times) {
    if (seenRoles.has(entry.role)) {
      return `Duplicate time role "${entry.role}" in times[]. Allow at most one scheduled and one due per item.`;
    }
    seenRoles.add(entry.role);
    if (entry.time_window?.trim()) {
      try {
        const { body } = splitTimeWindowTimezone(entry.time_window);
        const invalidClock = findInvalidClockToken(body);
        if (invalidClock) {
          return `Invalid clock time "${invalidClock}" in time_window "${entry.time_window}". Use valid 00:00-23:59.`;
        }
      } catch (err) {
        return err instanceof Error ? err.message : `Invalid time_window "${entry.time_window}".`;
      }
    }
    if (entry.before) {
      if (entry.role !== "due") {
        return 'before=true is only supported on role="due" exclusive date upper bounds.';
      }
      if (normalizeWireSlot(entry.date).state !== "known") {
        return "before=true requires a concrete calendar date.";
      }
      if (entry.time_window?.trim() && EXPLICIT_CLOCK_RE.test(entry.time_window)) {
        return "before=true is only for date-only exclusive upper bounds; keep exact clock deadlines without before=true.";
      }
    }
  }
  return null;
}

function resolveStructuredTimesAndNotes(
  item: IntakeItem,
  now: Date,
  lang: PromptLanguage,
  userTexts: readonly string[] | undefined,
  errors: string[],
): { scheduledRaw: string | null; dueRaw: string | null; extraNotes: string[] } {
  const isZh = lang === "zh";
  const extraNotes: string[] = [];
  let scheduledRaw: string | null = null;
  let dueRaw: string | null = null;
  const combinedExisting = () => [item.notes, ...extraNotes].join(" ");

  for (const entry of item.times ?? []) {
    const dateSlot = normalizeWireSlot(entry.date);
    const twSlot = normalizeWireSlot(entry.time_window);
    const tw = twSlot.state === "known" ? (twSlot.value?.trim() ?? null) : null;

    if (dateSlot.state === "tbd") {
      const hasKnownOther = (item.times ?? []).some(
        (other) => other !== entry && normalizeWireSlot(other.date).state === "known",
      );
      if (!DATE_TBD_RE.test(combinedExisting())) {
        extraNotes.push(
          entry.role === "due" && hasKnownOther
            ? isZh
              ? "截止日期待定"
              : "due date TBD"
            : isZh
              ? "日期待定"
              : "date TBD",
        );
      }
      if (tw) extraNotes.push(tw);
      else if (
        twSlot.state === "tbd" &&
        item.archetype === "event" &&
        !TIME_TBD_RE.test(combinedExisting())
      ) {
        extraNotes.push(isZh ? "具体时段待定" : "time TBD");
      }
      continue;
    }

    const parsedDate = resolveCalendarDate(entry.date, now);
    if (!parsedDate) {
      errors.push(`Invalid ${entry.role} date "${entry.date}".`);
      continue;
    }

    // Verify quote against real user utterances with full token-boundary checks (rejects truncated substrings).
    const evidenceRaw = entry.evidence?.trim() || "";
    const evidenceHint =
      evidenceRaw && userTexts && userTexts.length > 0
        ? findVerifiedCalendarEvidence(evidenceRaw, userTexts, now)
        : null;
    const isNoonBefore = entry.role === "due" && isNoonDeadlineWindow(tw);
    const hasExactClock = Boolean(tw && (EXPLICIT_CLOCK_RE.test(tw) || isNoonBefore));
    const modelTargetYmd =
      entry.before && entry.role === "due" && !parsedDate.isMonthEnd && !hasExactClock
        ? subtractOneCalendarDay(parsedDate.ymd)
        : parsedDate.ymd;

    let targetYmd: string = modelTargetYmd;
    if (evidenceHint) {
      const expectedFromEvidence =
        entry.role === "due" &&
        !evidenceHint.isMonthEnd &&
        !hasExactClock &&
        (evidenceHint.hasBefore || entry.before)
          ? subtractOneCalendarDay(evidenceHint.ymd)
          : evidenceHint.ymd;
      const sameBaseOrPreAdjusted =
        parsedDate.ymd === evidenceHint.ymd ||
        (entry.role === "due" &&
          !hasExactClock &&
          (evidenceHint.hasBefore || evidenceHint.isMonthEnd) &&
          parsedDate.ymd === subtractOneCalendarDay(evidenceHint.ymd));
      const modelMatchesUserDate =
        userTexts !== undefined &&
        !sameBaseOrPreAdjusted &&
        modelTargetYmd !== expectedFromEvidence &&
        userTextsMentionDate(userTexts, parsedDate.ymd, now);
      const isStale =
        userTexts !== undefined &&
        modelTargetYmd !== expectedFromEvidence &&
        hasLaterConflictingDate(userTexts, evidenceHint.userTextIndex, evidenceHint.ymd, now);

      if (
        modelMatchesUserDate ||
        isStale ||
        (!evidenceHint.isMonthEnd &&
          (evidenceHint.explicitYear || !parsedDate.explicitYear) &&
          !sameBaseOrPreAdjusted)
      ) {
        errors.push(
          `Date "${entry.date}" conflicts with ${isStale ? "stale " : ""}evidence "${evidenceRaw}" (expected ${expectedFromEvidence}).`,
        );
        continue;
      }
      targetYmd = expectedFromEvidence;
    }

    let rawForNormalize: string;
    let parsedKnownDate = false;
    try {
      rawForNormalize = parseIntakeDateRaw(targetYmd, tw, now, entry.role === "due");
      parsedKnownDate = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      errors.push(
        /timezone|clock|time_window/i.test(message)
          ? message
          : `Invalid ${entry.role} date "${entry.date}".`,
      );
      continue;
    }

    if (entry.role === "scheduled") {
      scheduledRaw = rawForNormalize;
    } else {
      dueRaw = rawForNormalize;
    }

    if (tw && !(parsedKnownDate && EXACT_SINGLE_CLOCK_RE.test(tw))) {
      extraNotes.push(tw);
    } else if (
      twSlot.state === "tbd" &&
      item.archetype === "event" &&
      !TIME_TBD_RE.test(combinedExisting())
    ) {
      extraNotes.push(isZh ? "具体时段待定" : "time TBD");
    }
  }

  return { scheduledRaw, dueRaw, extraNotes };
}

function checkSingleCardItemCount(state: {
  shape: IntakeState["shape"];
  items: readonly unknown[];
}): string | null {
  if (state.shape === "single_card" && state.items.length !== 1) {
    return `shape 'single_card' requires exactly 1 item (got ${state.items.length}). Use 'standalone_list' for separate tasks, or combine steps for one goal into a single item's checklist.`;
  }
  return null;
}

const IntakeMergeWireSchema = IntakeStateWireSchema.superRefine((data, ctx) => {
  const shapeError = checkSingleCardItemCount(data);
  if (shapeError) {
    ctx.addIssue({ code: "custom", path: ["items"], message: shapeError });
  }
  const normalized = normalizeIntakeWireState(data);
  for (let i = 0; i < normalized.items.length; i += 1) {
    const it = normalized.items[i];
    if (!it) continue;
    const err = validateItemTimes(it);
    if (err) {
      ctx.addIssue({ code: "custom", path: ["items", i, "times"], message: err });
    }
  }
});

function compileItemToStagedTask(
  item: IntakeItem,
  spec: IntakeSpec,
  db: Database,
  config: SlatuiConfig,
  now: Date,
  lang: PromptLanguage,
  forcedProjectRef: string | null,
  forcedAreaKey: string | null,
  allowStageTitle: boolean,
  scope: WorkspaceScope | undefined,
  errors: string[],
  forcedProjectId: string | null = null,
  requireTitle = true,
  userTexts?: readonly string[],
): StagedTask {
  let targetProjectRef: string | null = forcedProjectRef;
  let targetProjectId: string | null = forcedProjectId;
  const archetypeDefaultArea =
    scope?.areaKey ?? spec.archetypes[item.archetype]?.default_area ?? config.general.default_area;
  let resolvedArea =
    forcedAreaKey ??
    (hasKnownValue(item.slots.area)
      ? (resolveIntakeAreaKeyStrict(config, item.slots.area.value) ??
        normalizeAreaKey(config, archetypeDefaultArea))
      : normalizeAreaKey(config, archetypeDefaultArea));

  if (!targetProjectRef && hasKnownValue(item.slots.project_ref) && item.slots.project_ref.value) {
    const resolved = resolveScopedProject(db, item.slots.project_ref.value, scope, errors);
    if (resolved) {
      targetProjectRef = resolved.ref;
      targetProjectId = resolved.id;
      resolvedArea = resolved.areaKey;
    }
  }
  if (scope && !scope.area(resolvedArea)) {
    errors.push(SCOPE_DENIED_MSG);
  }

  const targetStageTitle = allowStageTitle ? item.stage_title?.trim() || null : null;
  if (targetProjectId && targetStageTitle) {
    checkStageScope(db, targetProjectId, targetStageTitle, scope, errors);
  }

  const kind = resolveItemKind(item, resolvedArea, spec);

  let scheduledRaw: string | null = null;
  let dueRaw: string | null = null;
  let extraNotes: string[] = [];

  if (item.times && item.times.length > 0) {
    const timeErr = validateItemTimes(item);
    if (timeErr) {
      errors.push(timeErr);
    } else {
      const structured = resolveStructuredTimesAndNotes(item, now, lang, userTexts, errors);
      scheduledRaw = structured.scheduledRaw;
      dueRaw = structured.dueRaw;
      extraNotes = structured.extraNotes;
      // Reuse shared note preservation for location/format, scope, and prep_steps.
      const restItem: IntakeItem = {
        ...item,
        slots: { ...item.slots, date: MISSING_SLOT, time_window: MISSING_SLOT },
      };
      extraNotes.push(...resolveDateAndNotes(restItem, now, lang, errors).extraNotes);
    }
  } else {
    const legacy = resolveDateAndNotes(item, now, lang, errors);
    const isEvent = item.archetype === "event" || kind === "meet";
    scheduledRaw = isEvent ? legacy.rawForNormalize : null;
    dueRaw = isEvent ? null : legacy.rawForNormalize;
    extraNotes = legacy.extraNotes;
  }

  const mergedBaseNotes = mergeNotes(item.notes, extraNotes);
  const normalizedTimes = normalizeDraftTaskTimes(
    {
      scheduled_at: scheduledRaw,
      due_at: dueRaw,
      notes: mergedBaseNotes,
    },
    now,
  );

  let status: Exclude<NodeStatus, "done"> = item.status;
  let blockerNote: string | null = null;
  if (hasKnownValue(item.slots.blocker) && item.slots.blocker.value) {
    blockerNote = item.slots.blocker.value.trim();
    status = "waiting";
  }

  let recurrence: RecurrenceRule | null = null;
  if (hasKnownValue(item.slots.recurrence) && item.slots.recurrence.value) {
    const candidate = item.slots.recurrence.value.trim().toLowerCase() as RecurrenceRule;
    if (VALID_RECURRENCES.has(candidate)) {
      recurrence = candidate;
    }
  }

  const externalRef =
    hasKnownValue(item.slots.external_ref) && item.slots.external_ref.value
      ? item.slots.external_ref.value.trim()
      : null;

  const rawTitle = hasKnownValue(item.slots.title) ? (item.slots.title.value?.trim() ?? "") : "";
  if (requireTitle && !rawTitle) {
    errors.push("Every task needs a concrete title.");
  }
  const title = stripRedundantStagePrefix(rawTitle, targetStageTitle);

  const blockedByRefs = item.blocked_by_refs.map((r) => r.trim()).filter(Boolean);
  for (const ref of blockedByRefs) {
    const blocker = resolveNodeRef(db, ref);
    if (blocker && scope && !scope.node(blocker)) {
      errors.push(SCOPE_DENIED_MSG);
    }
  }

  return {
    title,
    area_key: resolvedArea,
    target_project_ref: targetProjectRef,
    target_stage_title: targetStageTitle,
    kind,
    priority: item.priority as NodePriority,
    status,
    due_at: normalizedTimes.due_at,
    scheduled_at: normalizedTimes.scheduled_at,
    defer_until: null,
    external_ref: externalRef,
    blocker_note: blockerNote,
    recurrence,
    notes: normalizedTimes.notes,
    checklist: item.checklist.map(normalizeDraftChecklistItem).filter((c) => c.title.length > 0),
    blocked_by_refs: blockedByRefs,
  };
}

export function formatConferenceReference(
  c: VerifiedConferenceEntry,
  lang: PromptLanguage,
): string {
  const zh = lang === "zh";
  let source = "CCF-DDL";
  if (c.source === "researchr") source = zh ? "会议官网" : "Official site";
  if (c.source === "custom") source = zh ? "自定义会议表" : "Custom catalog";
  const round = c.round_key === "main" ? "" : c.round_label || c.round_key;
  const tbd = !c.deadline_at && (zh ? "全文截止待定" : "Paper deadline TBD");
  return [`${c.conf_key} ${c.year}`, c.track, round, source, c.link, tbd]
    .filter(Boolean)
    .join(" · ");
}

function compileIntakeInternal(
  state: IntakeState,
  spec: IntakeSpec,
  db: Database,
  config: SlatuiConfig,
  now: Date,
  lang: PromptLanguage,
  scope?: WorkspaceScope,
  requireTitle = true,
  userTexts?: readonly string[],
  verifiedConferences?: ReadonlyMap<string, VerifiedConferenceEntry>,
): { plan: StagedWritePlan | null; errors: string[] } {
  const errors: string[] = [];

  const finalize = (plan: StagedWritePlan) => {
    let boundPlan = plan;
    if (errors.length === 0 && requireTitle) {
      try {
        validateWritePlan(db, config, plan, scope);
        const refs = capturePlanExpectedRefs(db, plan);
        if (refs.projects || refs.blockers) {
          boundPlan = { ...plan, expected_refs: refs };
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return { plan: boundPlan, errors: Array.from(new Set(errors)) };
  };

  if (state.shape !== "tree" && state.project?.conference_id?.trim()) {
    errors.push(
      'project.conference_id requires shape="tree" so conference milestones attach to a project.',
    );
  }

  if (state.shape === "single_card") {
    const shapeError = checkSingleCardItemCount(state);
    if (shapeError) {
      return { plan: null, errors: [shapeError] };
    }
    const primary = state.items[0];
    if (!primary) {
      return { plan: null, errors: ["Intake state has no items to compile."] };
    }

    const rawRootRef = state.project?.existing_ref?.trim() || "";
    const rawItemRef =
      hasKnownValue(primary.slots.project_ref) && primary.slots.project_ref.value
        ? primary.slots.project_ref.value.trim()
        : "";
    let forcedProjectRef: string | null = null;
    let forcedProjectId: string | null = null;
    let forcedAreaKey: string | null = null;
    if (rawRootRef) {
      const rootProj = resolveScopedProject(db, rawRootRef, scope, errors);
      if (rawItemRef) {
        const itemProj = resolveScopedProject(db, rawItemRef, scope, errors);
        if (rootProj && itemProj && rootProj.id !== itemProj.id) {
          errors.push(`Conflicting project references: "${rawRootRef}" and "${rawItemRef}".`);
        }
      }
      if (rootProj) {
        forcedProjectRef = rootProj.ref;
        forcedProjectId = rootProj.id;
        forcedAreaKey = rootProj.areaKey;
      }
    }

    const task = compileItemToStagedTask(
      primary,
      spec,
      db,
      config,
      now,
      lang,
      forcedProjectRef,
      forcedAreaKey,
      false,
      scope,
      errors,
      forcedProjectId,
      requireTitle,
      userTexts,
    );
    return finalize({
      note: state.note?.trim() || null,
      create_project: null,
      create_tasks: [task],
      update_tasks: [],
      create_milestones: [],
    });
  }

  if (state.shape === "tree" && spec.structure.multi_task_mode === "tree") {
    const projectSpec = state.project;
    let createProject: StagedProject | null = null;
    let forcedProjectRef: string | null = null;
    let forcedProjectId: string | null = null;
    let forcedAreaKey: string | null = null;

    if (projectSpec?.existing_ref?.trim()) {
      const existing = resolveScopedProject(db, projectSpec.existing_ref, scope, errors);
      if (existing) {
        forcedProjectRef = existing.ref;
        forcedProjectId = existing.id;
        forcedAreaKey = existing.areaKey;
      }
    } else {
      const projTitle =
        hasKnownValue(projectSpec?.title) && projectSpec?.title.value
          ? projectSpec.title.value.trim()
          : hasKnownValue(state.items[0]?.slots.title) && state.items[0]?.slots.title.value
            ? state.items[0].slots.title.value.trim()
            : lang === "zh"
              ? "新计划"
              : "New Plan";
      const areaKey =
        resolveIntakeAreaKeyStrict(
          config,
          projectSpec?.area.value ?? state.items[0]?.slots.area.value,
        ) ??
        scope?.areaKey ??
        config.general.default_area;
      const slug = buildAsciiSlug(projectSpec?.slug || projTitle);
      const existingBySlug = getNodeBySlug(db, slug);
      if (existingBySlug) {
        if (scope && !scope.node(existingBySlug)) {
          errors.push(SCOPE_DENIED_MSG);
        } else if (existingBySlug.node_type !== "project") {
          errors.push(
            `Project slug "${slug}" collides with existing ${existingBySlug.node_type} #${existingBySlug.seq_id}.`,
          );
        } else {
          forcedProjectId = existingBySlug.id;
        }
      }
      const resolvedProjArea =
        existingBySlug?.node_type === "project" ? existingBySlug.area_key : areaKey;
      if (scope && !scope.area(resolvedProjArea)) {
        errors.push(SCOPE_DENIED_MSG);
      }
      createProject = {
        slug,
        title: projTitle,
        area_key: resolvedProjArea,
        notes: "",
        existing_seq_id: existingBySlug?.node_type === "project" ? existingBySlug.seq_id : null,
        expected_project_id: existingBySlug?.node_type === "project" ? existingBySlug.id : null,
      };
      forcedProjectRef = `@${slug}`;
      forcedAreaKey = createProject.area_key;
    }

    const createTasks = state.items.map((item) =>
      compileItemToStagedTask(
        item,
        spec,
        db,
        config,
        now,
        lang,
        forcedProjectRef,
        forcedAreaKey,
        true,
        scope,
        errors,
        forcedProjectId,
        true,
        userTexts,
      ),
    );

    const createMilestones: StagedMilestone[] = [];
    let planNote = state.note?.trim() || null;
    const rawConfId = projectSpec?.conference_id?.trim() || "";
    if (rawConfId) {
      const verified = verifiedConferences?.get(rawConfId);
      if (!verified) {
        errors.push(
          `Conference id "${rawConfId}" was not verified in this conversation. Call query_conferences first and pass the returned id.`,
        );
      } else {
        const msArea = forcedAreaKey ?? scope?.areaKey ?? config.general.default_area;
        if (scope && !scope.area(msArea)) {
          errors.push(SCOPE_DENIED_MSG);
        }
        const venue = formatConferenceVenueLabel(verified);
        for (const { phase, deadline_at } of derivePhasesFromCatalog(verified)) {
          createMilestones.push({
            area_key: msArea,
            target_project_ref: forcedProjectRef,
            venue,
            phase,
            deadline_at,
            timezone: verified.timezone ?? "local",
          });
        }
        // Keep a single source reference in both the review and the Inbox summary.
        planNote = [formatConferenceReference(verified, lang), planNote]
          .filter(Boolean)
          .join(" · ");
      }
    } else if (hasKnownValue(projectSpec?.deadline) && projectSpec?.deadline.value) {
      const msArea = forcedAreaKey ?? scope?.areaKey ?? config.general.default_area;
      if (scope && !scope.area(msArea)) {
        errors.push(SCOPE_DENIED_MSG);
      }
      try {
        const deadlineIso = normalizeOptionalTime(projectSpec.deadline.value.trim(), now);
        if (!deadlineIso) throw new Error("empty");
        createMilestones.push({
          area_key: msArea,
          target_project_ref: forcedProjectRef,
          venue:
            projectSpec.deadline_venue?.trim() ||
            createProject?.title ||
            (lang === "zh" ? "项目截止" : "Project deadline"),
          phase: "deadline",
          deadline_at: deadlineIso,
          timezone: "local",
        });
      } catch {
        errors.push(`Invalid project deadline "${projectSpec.deadline.value}".`);
      }
    }

    return finalize({
      note: planNote,
      create_project: createProject,
      create_tasks: createTasks,
      update_tasks: [],
      create_milestones: createMilestones,
    });
  }

  // standalone_list (or tree downgraded to flat via intake.yaml)
  const createTasks = state.items.map((item) =>
    compileItemToStagedTask(
      item,
      spec,
      db,
      config,
      now,
      lang,
      null,
      null,
      false,
      scope,
      errors,
      null,
      true,
      userTexts,
    ),
  );
  return finalize({
    note: state.note?.trim() || null,
    create_project: null,
    create_tasks: createTasks,
    update_tasks: [],
    create_milestones: [],
  });
}

export function validateIntakeState(
  state: IntakeState,
  spec: IntakeSpec,
  db: Database,
  config: SlatuiConfig,
  now: Date,
  scope?: WorkspaceScope,
  userTexts?: readonly string[],
  verifiedConferences?: ReadonlyMap<string, VerifiedConferenceEntry>,
): string[] {
  const allowMissingSingleTitle =
    state.items.length === 1 &&
    state.shape !== "tree" &&
    state.items[0] !== undefined &&
    state.items[0].checklist.length === 0 &&
    state.items[0].notes.trim().length === 0;
  return compileIntakeInternal(
    state,
    spec,
    db,
    config,
    now,
    "en",
    scope,
    !allowMissingSingleTitle,
    userTexts,
    verifiedConferences,
  ).errors;
}

export function compileIntakeToStagedPlan(
  state: IntakeState,
  spec: IntakeSpec,
  db: Database,
  config: SlatuiConfig,
  now: Date = new Date(),
  lang: PromptLanguage = "zh",
  scope?: WorkspaceScope,
  userTexts?: readonly string[],
  verifiedConferences?: ReadonlyMap<string, VerifiedConferenceEntry>,
): StagedWritePlan {
  const { plan, errors } = compileIntakeInternal(
    state,
    spec,
    db,
    config,
    now,
    lang,
    scope,
    true,
    userTexts,
    verifiedConferences,
  );
  if (errors.length > 0 || !plan) {
    throw new Error(errors.join(" ") || "Failed to compile intake state.");
  }
  return plan;
}

const ITEM_SLOT_TO_WIRE: Record<string, string> = { due_date: "date" };
const PLAN_SLOT_TO_WIRE: Record<string, string> = {
  project_title: "project.title",
  area: "project.area",
  tasks: "items",
  deadline: "project.deadline",
};

function mapSpecSlotToWireName(slotName: string, archetypeKey: string): string {
  const map = archetypeKey === "plan" ? PLAN_SLOT_TO_WIRE : ITEM_SLOT_TO_WIRE;
  return map[slotName] ?? slotName;
}

export function buildIntakeSchemaPrompt(spec: IntakeSpec, lang: PromptLanguage): string {
  const isZh = lang === "zh";
  const archLines = Object.entries(spec.archetypes).map(([key, arch]) => {
    const reqSet = new Set<string>();
    const askSet = new Set<string>();
    for (const [k, s] of Object.entries(arch.slots)) {
      if (s.required) reqSet.add(mapSpecSlotToWireName(k, key));
    }
    for (const [k, s] of Object.entries(arch.slots)) {
      if (s.required || !s.ask_if_missing) continue;
      const wireName = mapSpecSlotToWireName(k, key);
      if (!reqSet.has(wireName)) askSet.add(wireName);
    }
    return `- \`${key}\` (${isZh ? arch.label_zh : arch.label_en}, shape=${arch.default_shape}, kind=${arch.default_kind}): required=[${[...reqSet].join(", ")}]${askSet.size > 0 ? `, ask_if_missing=[${[...askSet].join(", ")}]` : ""}`;
  });

  return [
    isZh
      ? "声明式录入规范（`intake.yaml`）：纯新建仅使用 `submit_intake` 定义的平铺字段（勿嵌套 `slots`、勿混用 `propose_changes` 参数）；时间优先用 `items[].times[]`（`role: 'scheduled'|'due'`、`date`、`time_window`、`before`、`evidence`，勿与外层 `date`/`time_window` 混用）；具体值=`known`，明示待定/不确定/无=`'tbd'`，未提及=`null`。"
      : "Declarative Intake Spec (`intake.yaml`): for pure new captures use only `submit_intake` flat fields (no nested `slots`, do not mix in `propose_changes` parameters); prefer `items[].times[]` (`role: 'scheduled'|'due'`, `date`, `time_window`, `before`, `evidence`; never mix with outer `date`/`time_window`); concrete string=`known`, explicit TBD/none=`'tbd'`, unmentioned=`null`.",
    ...archLines,
  ].join("\n");
}

export function buildClarificationItems(
  questions: IntakeQuestion[],
  config: SlatuiConfig,
  now: Date,
  lang: PromptLanguage,
  scope?: WorkspaceScope,
): ClarificationQuestionItem[] {
  const isZh = lang === "zh";

  const formatLocalYmd = (offsetDays: number): { ymd: string; wd: string } => {
    const dt = new Date(now);
    dt.setHours(12, 0, 0, 0);
    dt.setDate(dt.getDate() + offsetDays);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const d = String(dt.getDate()).padStart(2, "0");
    const wd = (isZh ? WEEKDAYS_ZH : WEEKDAYS_EN)[dt.getDay()] ?? "";
    return { ymd: `${y}-${m}-${d}`, wd };
  };

  const baseSlotName = (slotKey: string): string => {
    const idx = slotKey.indexOf(":");
    return idx >= 0 ? slotKey.slice(idx + 1) : slotKey;
  };

  return questions.map((q) => {
    const slotName = baseSlotName(q.slotKey);
    let options: ClarificationOption[] | undefined;

    if (slotName === "area") {
      options = config.areas
        .filter((area) => !scope || scope.area(area.key))
        .map((area) => ({
          label: formatAreaHuman(config, area.key, lang),
          value: area.key,
          slotValue: area.key,
        }));
    } else if (slotName === "date" || slotName === "due_date" || slotName === "deadline") {
      const today = formatLocalYmd(0);
      const tmr = formatLocalYmd(1);
      const in3d = formatLocalYmd(3);
      const nextWeek = formatLocalYmd(7);
      const isPlanDeadline = q.slotKey === "plan:deadline";
      options = [
        {
          label: isZh ? `今天 (${today.ymd} ${today.wd})` : `Today (${today.ymd} ${today.wd})`,
          value: today.ymd,
          slotValue: today.ymd,
        },
        {
          label: isZh ? `明天 (${tmr.ymd} ${tmr.wd})` : `Tomorrow (${tmr.ymd} ${tmr.wd})`,
          value: tmr.ymd,
          slotValue: tmr.ymd,
        },
        {
          label: isZh ? `3天后 (${in3d.ymd} ${in3d.wd})` : `In 3 days (${in3d.ymd} ${in3d.wd})`,
          value: in3d.ymd,
          slotValue: in3d.ymd,
        },
        {
          label: isZh
            ? `下周 (${nextWeek.ymd} ${nextWeek.wd})`
            : `Next week (${nextWeek.ymd} ${nextWeek.wd})`,
          value: nextWeek.ymd,
          slotValue: nextWeek.ymd,
        },
        {
          label: isPlanDeadline ? (isZh ? "无" : "None") : isZh ? "待定" : "TBD",
          value: "tbd",
          slotValue: "tbd",
        },
      ];
    } else if (slotName === "time_window") {
      options = [
        {
          label: isZh ? "上午" : "Morning",
          value: isZh ? "上午" : "morning",
          slotValue: isZh ? "上午" : "morning",
        },
        {
          label: isZh ? "下午" : "Afternoon",
          value: isZh ? "下午" : "afternoon",
          slotValue: isZh ? "下午" : "afternoon",
        },
        {
          label: isZh ? "晚上" : "Evening",
          value: isZh ? "晚上" : "evening",
          slotValue: isZh ? "晚上" : "evening",
        },
        { label: isZh ? "待定" : "TBD", value: "tbd", slotValue: "tbd" },
      ];
    } else if (slotName === "recurrence") {
      options = [
        { label: isZh ? "每天" : "Daily", value: "daily", slotValue: "daily" },
        { label: isZh ? "每周" : "Weekly", value: "weekly", slotValue: "weekly" },
        { label: isZh ? "每月" : "Monthly", value: "monthly", slotValue: "monthly" },
        { label: isZh ? "每年" : "Yearly", value: "yearly", slotValue: "yearly" },
        { label: isZh ? "不重复" : "No repeat", value: "tbd", slotValue: "tbd" },
      ];
    }

    return {
      text: q.text,
      slotKey: q.slotKey,
      allowTbd: q.allowTbd,
      options,
    };
  });
}

export function applyDeterministicSlotAnswers(
  state: IntakeState,
  slotAnswers: Record<string, string>,
  _spec: IntakeSpec,
): IntakeState {
  const next = structuredClone(state);

  for (const [slotKey, rawValue] of Object.entries(slotAnswers)) {
    const slotVal = normalizeWireSlot(rawValue);
    if (slotKey.startsWith("plan:")) {
      const planSlot = slotKey.slice("plan:".length);
      if (!next.project) {
        next.project = {
          slug: null,
          title: MISSING_SLOT,
          area: MISSING_SLOT,
          existing_ref: null,
          deadline: MISSING_SLOT,
          deadline_venue: null,
        };
      }
      if (planSlot === "area") {
        next.project.area = slotVal;
      } else if (planSlot === "deadline") {
        next.project.deadline = slotVal;
      } else if (planSlot === "project_title") {
        next.project.title = slotVal;
      }
      continue;
    }

    const itemMatch = /^item(\d+):(.+)$/.exec(slotKey);
    if (itemMatch?.[1] && itemMatch[2]) {
      const idx = Number.parseInt(itemMatch[1], 10);
      const targetItem = next.items[idx];
      if (targetItem) {
        setItemSlotBySpecName(targetItem, itemMatch[2], slotVal);
      }
      continue;
    }

    const firstItem = next.items[0];
    if (firstItem) {
      setItemSlotBySpecName(firstItem, slotKey, slotVal);
    }
  }

  return next;
}

export function syncEditedPlanToIntake(
  intake: IntakeState,
  editedPlan: StagedWritePlan,
): IntakeState {
  const next = structuredClone(intake);
  next.note = editedPlan.note;

  if (next.shape === "single_card") {
    const editedTask = editedPlan.create_tasks[0];
    const primary = next.items[0];
    if (primary && editedTask) {
      primary.checklist = editedTask.checklist.map((c) => ({ title: c.title, done: c.done }));
      next.items = [primary];
    } else if (!editedTask) {
      next.items = [];
    }
    return next;
  }

  const remaining = new Map<number, StagedTask>();
  editedPlan.create_tasks.forEach((task, idx) => {
    remaining.set(idx, task);
  });
  const keptItems: IntakeItem[] = [];

  for (const item of next.items) {
    const itemTitle = item.slots.title.value?.trim().toLowerCase() ?? "";
    const itemStage = item.stage_title?.trim().toLowerCase() ?? "";
    let matchedKey: number | null = null;

    for (const [key, task] of remaining.entries()) {
      const taskTitle = task.title.trim().toLowerCase();
      const taskStage = task.target_stage_title?.trim().toLowerCase() ?? "";
      if (taskTitle === itemTitle && taskStage === itemStage) {
        matchedKey = key;
        break;
      }
    }
    if (matchedKey === null) {
      for (const [key, task] of remaining.entries()) {
        if (task.title.trim().toLowerCase() === itemTitle) {
          matchedKey = key;
          break;
        }
      }
    }

    if (matchedKey !== null) {
      const matchedTask = remaining.get(matchedKey);
      remaining.delete(matchedKey);
      if (matchedTask) {
        item.checklist = matchedTask.checklist.map((c) => ({ title: c.title, done: c.done }));
      }
      keptItems.push(item);
    }
  }

  if (keptItems.length > 0) {
    next.items = keptItems;
  }

  if (
    next.project &&
    (hasKnownValue(next.project.deadline) || next.project.conference_id) &&
    editedPlan.create_milestones.length === 0
  ) {
    next.project.deadline = TBD_SLOT;
    next.project.conference_id = null;
  }

  return next;
}

export async function mergeIntakeReply(params: {
  model: LanguageModel;
  currentIntake: IntakeState;
  askedQuestions: string[];
  userReply: string;
  spec: IntakeSpec;
  config: SlatuiConfig;
  now: Date;
  lang: PromptLanguage;
  skeleton: string;
  verifiedConferenceSummary?: string;
  temperature?: number;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}): Promise<IntakeState> {
  const system = [
    composeIntakeMergePrompt(params.lang, { itemTimes: true }),
    `Current local time: ${formatPreviewTime(params.now.toISOString(), params.lang)}`,
    "",
    "Workspace snapshot:",
    params.skeleton,
    ...(params.verifiedConferenceSummary ? ["", params.verifiedConferenceSummary] : []),
  ].join("\n");

  const prompt = [
    "Current IntakeState JSON:",
    JSON.stringify(toWireIntakeState(params.currentIntake)),
    params.askedQuestions.length > 0
      ? `\nQuestions just asked:\n${params.askedQuestions.map((q, i) => `${i + 1}. ${q}`).join("\n")}`
      : "",
    `\nUser reply / feedback:\n${params.userReply}`,
  ]
    .filter(Boolean)
    .join("\n");

  const { data } = await generateStructuredObject({
    model: params.model,
    schema: IntakeMergeWireSchema,
    system,
    prompt,
    temperature: params.temperature,
    timeoutMs: params.timeoutMs,
    abortSignal: params.abortSignal,
  });

  return normalizeIntakeWireState(data);
}
