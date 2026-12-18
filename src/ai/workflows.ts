import type { Database } from "bun:sqlite";
import { stepCountIs, streamText } from "ai";
import { type CliWriteMode, getAreaConfig, type SlatuiConfig } from "../config/schema.ts";
import { getSyncMeta, setSyncMeta } from "../core/repos/conferences.ts";
import { createInboxDraft, type InboxDraftRecord, type InboxSource } from "../core/repos/inbox.ts";
import { getNodeById, getNodeDetail } from "../core/repos/nodes.ts";
import { buildReport, formatReportMarkdown, type ReportData } from "../core/services/report.ts";
import { buildWorkspaceContextSkeleton } from "./context.ts";
import {
  defaultLanguageModelFactory,
  type LanguageModelFactory,
  PrivacyRouteError,
  type ResolvedAiRoute,
  resolveAiRoute,
} from "./router.ts";
import {
  type AiTaskRouteKey,
  type ChecklistSplit,
  ChecklistSplitSchema,
  type DailyTriage,
  DailyTriageSchema,
  type DecomposeDraft,
  DecomposeDraftSchema,
  type ExplicitRouteChoice,
} from "./schemas.ts";
import { createThinkStreamFilter, generateStructuredObject, stripThinkTags } from "./structured.ts";
import { buildReadTools, buildWriteTools, type WriteConfirmationDecision } from "./tools.ts";

export interface CommonAiWorkflowOptions {
  areaKey?: string;
  explicitRoute?: ExplicitRouteChoice;
  explicitProfile?: string;
  modelFactory?: LanguageModelFactory;
  env?: NodeJS.ProcessEnv;
  abortSignal?: AbortSignal;
  now?: Date;
}

export interface NaturalLanguageCliOptions extends CommonAiWorkflowOptions {
  readOnly?: boolean;
  writeMode?: CliWriteMode;
  isTTY?: boolean;
  confirmWrite?: (summary: string) => Promise<WriteConfirmationDecision>;
  onStartRoute?: (route: ResolvedAiRoute) => void;
  onTextDelta?: (delta: string) => void;
}

export interface NaturalLanguageCliResult {
  text: string;
  route: ResolvedAiRoute;
  writeEffects: string[];
}

export interface DecomposeOptions extends CommonAiWorkflowOptions {
  task?: AiTaskRouteKey;
  resolvedRoute?: ResolvedAiRoute;
}

export interface DecomposeResult {
  draft: DecomposeDraft;
  route: ResolvedAiRoute;
  layer: 1 | 2 | 3;
}

export interface IngestOptions extends CommonAiWorkflowOptions {
  source?: InboxSource;
}

export interface IngestResult {
  draft: InboxDraftRecord;
  fellBackToUnparsed: boolean;
  route: ResolvedAiRoute | null;
  error: string | null;
}

export interface DailyTriageOptions extends CommonAiWorkflowOptions {
  refresh?: boolean;
}

export interface DailyTriageResult {
  triage: DailyTriage;
  cached: boolean;
  route: ResolvedAiRoute | null;
}

export interface ChecklistSplitResult {
  result: ChecklistSplit;
  route: ResolvedAiRoute;
  layer: 1 | 2 | 3;
}

export interface ReportPolishOptions extends CommonAiWorkflowOptions {
  lang?: "zh" | "en";
  onStartRoute?: (route: ResolvedAiRoute) => void;
  onTextDelta?: (delta: string) => void;
}

export interface ReportPolishResult {
  text: string;
  route: ResolvedAiRoute;
}

function combineSignal(abortSignal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined {
  if (abortSignal && timeoutMs) {
    return AbortSignal.any([abortSignal, AbortSignal.timeout(timeoutMs)]);
  }
  if (abortSignal) return abortSignal;
  if (timeoutMs) return AbortSignal.timeout(timeoutMs);
  return undefined;
}

function dateKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export async function runNaturalLanguageCli(
  db: Database,
  config: SlatuiConfig,
  input: string,
  options: NaturalLanguageCliOptions = {},
): Promise<NaturalLanguageCliResult> {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Input prompt cannot be empty.");
  }

  const now = options.now ?? new Date();
  const areaKey = options.areaKey?.trim()
    ? (getAreaConfig(config, options.areaKey.trim())?.key ?? options.areaKey.trim())
    : undefined;

  const route = resolveAiRoute(config, {
    task: "cli_nl",
    freeText: true,
    areaKey,
    explicitRoute: options.explicitRoute,
    explicitProfile: options.explicitProfile,
  });

  options.onStartRoute?.(route);

  const factory = options.modelFactory ?? defaultLanguageModelFactory;
  const model = factory(route.profile, route.profileName, options.env);
  const skeleton = buildWorkspaceContextSkeleton(db, config, now);

  const writeEffects: string[] = [];
  const readTools = buildReadTools(db, config, now);
  const tools = options.readOnly
    ? readTools
    : {
        ...readTools,
        ...buildWriteTools(db, config, {
          writeMode: options.writeMode ?? config.ai.cli_write_mode,
          isTTY: options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
          confirmWrite: options.confirmWrite,
          routeUsed: route.trust,
          modelUsed: route.profile.model,
          rawInput: trimmed,
          now,
          onWriteEffect: (summary) => writeEffects.push(summary),
        }),
      };

  const modeNote = options.readOnly
    ? "You are in READ-ONLY mode (`slt ask`). Answer strictly using the read tools. Do not claim to have modified any tasks."
    : "You may inspect the workspace with read tools and propose safe task/project/milestone creations or updates using the write tools. There is NO delete tool; never claim to delete data.";

  const system = [
    "You are slatui's concise terminal assistant for multi-area personal work (research, OSS, life).",
    modeNote,
    "Reply concisely in the same language as the user. Always cite #seq_id when mentioning tasks.",
    "",
    "Workspace snapshot:",
    skeleton,
  ].join("\n");

  const stream = streamText({
    model,
    system,
    prompt: trimmed,
    tools,
    stopWhen: stepCountIs(config.ai.max_tool_steps),
    temperature: route.profile.temperature,
    abortSignal: combineSignal(options.abortSignal, config.ai.timeout_ms),
  });

  const filter = createThinkStreamFilter((visible) => {
    options.onTextDelta?.(visible);
  });
  let rawText = "";
  for await (const delta of stream.textStream) {
    rawText += delta;
    filter.push(delta);
  }
  filter.flush();

  return {
    text: stripThinkTags(rawText),
    route,
    writeEffects,
  };
}

export async function runDecompose(
  db: Database,
  config: SlatuiConfig,
  rawText: string,
  options: DecomposeOptions = {},
): Promise<DecomposeResult> {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Input text for decomposition cannot be empty.");
  }

  const now = options.now ?? new Date();
  const areaKey = options.areaKey?.trim()
    ? (getAreaConfig(config, options.areaKey.trim())?.key ?? options.areaKey.trim())
    : undefined;

  const route =
    options.resolvedRoute ??
    resolveAiRoute(config, {
      task: options.task ?? "decompose",
      areaKey,
      explicitRoute: options.explicitRoute,
      explicitProfile: options.explicitProfile,
      freeText: !areaKey,
    });

  const factory = options.modelFactory ?? defaultLanguageModelFactory;
  const model = factory(route.profile, route.profileName, options.env);
  const skeleton = buildWorkspaceContextSkeleton(db, config, now);

  const system = [
    "You convert unstructured notes, emails, or messages into structured slatui tasks, optional project creation, and optional hard milestones.",
    "Reuse an existing project slug in `target_project_ref` (e.g. `@cvpr-paper`) whenever applicable instead of inventing a new project.",
    "Only fill `create_project` if the text clearly starts a brand-new project not listed below.",
    "Keep task titles concise and actionable; put concrete sub-steps inside `checklist`.",
    "Convert relative dates using the current local time shown below.",
    "",
    "Workspace snapshot:",
    skeleton,
  ].join("\n");

  const { data, layer } = await generateStructuredObject({
    model,
    schema: DecomposeDraftSchema,
    system,
    prompt: trimmed,
    temperature: route.profile.temperature,
    timeoutMs: config.ai.timeout_ms,
    abortSignal: options.abortSignal,
  });

  return { draft: data, route, layer };
}

export async function runIngest(
  db: Database,
  config: SlatuiConfig,
  rawText: string,
  options: IngestOptions = {},
): Promise<IngestResult> {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Ingest input cannot be empty.");
  }

  const source: InboxSource = options.source ?? "pipe";
  const areaKey = options.areaKey?.trim()
    ? (getAreaConfig(config, options.areaKey.trim())?.key ?? options.areaKey.trim())
    : null;

  let resolvedRoute: ResolvedAiRoute | null = null;
  try {
    resolvedRoute = resolveAiRoute(config, {
      task: "ingest",
      areaKey,
      explicitRoute: options.explicitRoute,
      explicitProfile: options.explicitProfile,
      freeText: areaKey === null,
    });

    const { draft } = await runDecompose(db, config, trimmed, {
      ...options,
      task: "ingest",
      resolvedRoute,
      areaKey: areaKey ?? undefined,
    });

    const saved = createInboxDraft(db, {
      area_key: areaKey ?? draft.tasks[0]?.area_key ?? null,
      source,
      route_used: resolvedRoute.trust,
      model_used: resolvedRoute.profile.model,
      parse_state: "parsed",
      raw_text: trimmed,
      parsed_payload: draft as unknown as Record<string, unknown>,
    });

    return { draft: saved, fellBackToUnparsed: false, route: resolvedRoute, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Fail-closed: never fall back to a cloud provider on private/unspecified input.
    const routeUsed =
      resolvedRoute?.trust ?? (error instanceof PrivacyRouteError ? "private" : "private");
    const saved = createInboxDraft(db, {
      area_key: areaKey,
      source,
      route_used: routeUsed,
      model_used: resolvedRoute?.profile.model ?? "",
      parse_state: "unparsed",
      raw_text: trimmed,
      parsed_payload: {
        error: message,
      },
    });
    return {
      draft: saved,
      fellBackToUnparsed: true,
      route: resolvedRoute,
      error: message,
    };
  }
}

export async function runDailyTriage(
  db: Database,
  config: SlatuiConfig,
  options: DailyTriageOptions = {},
): Promise<DailyTriageResult> {
  const now = options.now ?? new Date();
  const areaKey = options.areaKey?.trim()
    ? (getAreaConfig(config, options.areaKey.trim())?.key ?? options.areaKey.trim())
    : undefined;
  const cacheKey = `daily_triage_${dateKey(now)}_${areaKey ?? "all"}`;

  if (!options.refresh) {
    const cachedRaw = getSyncMeta(db, cacheKey);
    if (cachedRaw) {
      try {
        const parsed = DailyTriageSchema.safeParse(JSON.parse(cachedRaw));
        if (parsed.success) {
          return { triage: parsed.data, cached: true, route: null };
        }
      } catch {
        // Ignore corrupted cache entry and regenerate.
      }
    }
  }

  const route = resolveAiRoute(config, {
    task: "triage",
    areaKey,
    explicitRoute: options.explicitRoute,
    explicitProfile: options.explicitProfile,
    freeText: !areaKey,
  });

  const factory = options.modelFactory ?? defaultLanguageModelFactory;
  const model = factory(route.profile, route.profileName, options.env);
  const skeleton = buildWorkspaceContextSkeleton(db, config, now);
  const report = buildSummaryForTriage(db, config, areaKey, now);

  const system = [
    "You are a concise daily planner. Pick at most 3 `top_focus` tasks for today (each with `seq_id`, `reason`, and concrete `next_action`), and add up to 5 deadline/stale-waiting/conflict items in `warnings` (each with `severity`, `area_key`, `message`, optional `seq_id`).",
    "Always reference existing task `seq_id` integers from the workspace data below. Do not invent seq_ids.",
    "",
    "Workspace snapshot:",
    skeleton,
    "",
    "Active task data:",
    JSON.stringify(report),
  ].join("\n");

  const { data } = await generateStructuredObject({
    model,
    schema: DailyTriageSchema,
    system,
    prompt: areaKey
      ? `Generate today's triage plan focused on area "${areaKey}".`
      : "Generate today's cross-area triage plan.",
    temperature: route.profile.temperature,
    timeoutMs: config.ai.timeout_ms,
    abortSignal: options.abortSignal,
  });

  setSyncMeta(db, cacheKey, JSON.stringify(data));
  return { triage: data, cached: false, route };
}

function buildSummaryForTriage(
  db: Database,
  config: SlatuiConfig,
  areaKey: string | undefined,
  now: Date,
): Record<string, unknown> {
  const report = buildReport(db, config, {
    since: "7d",
    areaKey,
    nowIso: now.toISOString(),
  });
  return {
    in_progress: report.in_progress.slice(0, 15).map((t) => ({
      seq_id: t.seq_id,
      title: t.title,
      area_key: t.area_key,
      project: t.project_label,
      checklist: `${t.checklist_done}/${t.checklist_total}`,
    })),
    waiting: report.waiting.slice(0, 15).map((t) => ({
      seq_id: t.seq_id,
      title: t.title,
      area_key: t.area_key,
      waiting_duration: t.waiting_duration,
      blocker_note: t.blocker_note,
    })),
    upcoming_milestones: report.upcoming_milestones.slice(0, 10).map((ms) => ({
      area_key: ms.area_key,
      venue: ms.venue || ms.phase,
      phase: ms.phase,
      deadline_at: ms.deadline_at,
    })),
  };
}

export async function runChecklistSplit(
  db: Database,
  config: SlatuiConfig,
  nodeId: string,
  options: CommonAiWorkflowOptions = {},
): Promise<ChecklistSplitResult> {
  const target = getNodeById(db, nodeId);
  if (!target) {
    throw new Error(`Node not found: ${nodeId}`);
  }
  const detail = getNodeDetail(db, target.id);

  const route = resolveAiRoute(config, {
    task: "decompose",
    targetNode: target,
    explicitRoute: options.explicitRoute,
    explicitProfile: options.explicitProfile,
  });

  const factory = options.modelFactory ?? defaultLanguageModelFactory;
  const model = factory(route.profile, route.profileName, options.env);

  const existingSteps =
    detail?.checklists.map((c) => `- [${c.done ? "x" : " "}] ${c.title}`).join("\n") || "(none)";

  const system = [
    "Break the task below into 1 to 8 concrete, ordered, actionable checklist sub-steps.",
    "Avoid duplicating steps already present.",
  ].join("\n");

  const prompt = [
    `Task #${target.seq_id} [${target.area_key}] (${target.kind}): ${target.title}`,
    target.notes ? `Notes: ${target.notes}` : "",
    `Existing checklist:\n${existingSteps}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const { data, layer } = await generateStructuredObject({
    model,
    schema: ChecklistSplitSchema,
    system,
    prompt,
    temperature: route.profile.temperature,
    timeoutMs: config.ai.timeout_ms,
    abortSignal: options.abortSignal,
  });

  return { result: data, route, layer };
}

export async function runReportPolish(
  config: SlatuiConfig,
  reportData: ReportData,
  options: ReportPolishOptions = {},
): Promise<ReportPolishResult> {
  const areaKey = options.areaKey?.trim()
    ? (getAreaConfig(config, options.areaKey.trim())?.key ?? options.areaKey.trim())
    : (reportData.area_filter ?? undefined);

  const route = resolveAiRoute(config, {
    task: "report",
    areaKey,
    explicitRoute: options.explicitRoute,
    explicitProfile: options.explicitProfile,
    freeText: !areaKey,
  });

  options.onStartRoute?.(route);

  const factory = options.modelFactory ?? defaultLanguageModelFactory;
  const model = factory(route.profile, route.profileName, options.env);
  const lang = options.lang ?? "zh";
  const deterministicMd = formatReportMarkdown(reportData, config);

  const system =
    lang === "zh"
      ? "你是一名简洁准确的周报编辑。请基于以下确定性数据润色为结构清晰的中文 Markdown 周报（已完成、进行中、阻塞与风险、近期里程碑、下周建议）。严禁捏造未出现的任务编号、进度或日期。"
      : "You are a concise progress-report editor. Polish the deterministic report below into a crisp English Markdown update (Completed, In Progress, Waiting/Risks, Upcoming Milestones, Next Week Focus). Never invent task IDs, metrics, or dates.";

  const stream = streamText({
    model,
    system,
    prompt: deterministicMd,
    temperature: route.profile.temperature,
    abortSignal: combineSignal(options.abortSignal, config.ai.timeout_ms),
  });

  const filter = createThinkStreamFilter((visible) => {
    options.onTextDelta?.(visible);
  });
  let rawText = "";
  for await (const delta of stream.textStream) {
    rawText += delta;
    filter.push(delta);
  }
  filter.flush();

  return {
    text: stripThinkTags(rawText),
    route,
  };
}
