import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { APICallError, type ModelMessage, stepCountIs, streamText } from "ai";
import { loadIntakeSpec } from "../config/intake.ts";
import { type CliWriteMode, getAreaConfig, type SlatuiConfig } from "../config/schema.ts";
import {
  getSyncMeta,
  setSyncMeta,
  type VerifiedConferenceEntry,
} from "../core/repos/conferences.ts";
import {
  createInboxDraft,
  type InboxDraftRecord,
  type InboxSource,
  normalizeDraftTaskTimes,
  normalizeOptionalTime,
} from "../core/repos/inbox.ts";
import {
  getNodeById,
  getNodeDetail,
  listBoardTasks,
  resolveProjectRef,
} from "../core/repos/nodes.ts";
import { DecomposeDraftModelSchema } from "../core/schemas/draft.ts";
import {
  DEFAULT_QUERY_LIMIT,
  resolveQueryRankRange,
  type TaskQueryPlan,
} from "../core/services/query.ts";
import { buildReport, formatReportMarkdown, type ReportData } from "../core/services/report.ts";
import type { NodeStatus } from "../core/types.ts";
import type { FetchLike } from "../sync/ccfddl.ts";
import { buildWorkspaceContextSkeleton } from "./context.ts";
import {
  applyDeterministicSlotAnswers,
  buildClarificationItems,
  buildIntakeSchemaPrompt,
  compileIntakeToStagedPlan,
  evaluateIntakeState,
  type IntakeState,
  mergeIntakeReply,
  resolveSkippedIntakeState,
  syncEditedPlanToIntake,
} from "./intake.ts";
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
  type ExplicitRouteChoice,
} from "./schemas.ts";
import { type WorkspaceScope, workspaceScope } from "./scope.ts";
import { captureItemCheckRule, composeSkillPrompt, queryAccountingRule } from "./skills.ts";
import {
  createThinkStreamFilter,
  generateStructuredObject,
  stripThinkTags,
  unwrapOuterAnswerTag,
} from "./structured.ts";
import {
  buildReadTools,
  buildStagingTool,
  type ClarificationAnswer,
  type ClarificationRequest,
  commitStagedPlan,
  conferenceEvidence,
  detectPromptLanguage,
  formatConferenceSummary,
  formatPreviewTime,
  formatStagedPlanPreview,
  hasStagedMutations,
  isSimpleSmartAutoCommit,
  mergeStagedPlans,
  PlanConflictError,
  type PlanReviewDecision,
  type PromptLanguage,
  type ReceiptEffectEntry,
  type StagedWritePlan,
  saveStagedPlanToInbox,
} from "./tools.ts";

function toRemainingScope(plan: Readonly<TaskQueryPlan>, targetStatus: NodeStatus) {
  const { status: _status, ...boardScope } = plan.boardOptions;
  const { unfinished_only: _unfinished, ...filters } = plan.filters;
  return {
    targetStatus,
    boardScope: { ...boardScope, search: boardScope.search?.trim() || undefined },
    excludedProjectId: plan.excludedProjectId,
    filters,
    timeWindow: plan.timeWindow,
  };
}

function collectAnswerLiterals(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    if (value.toLowerCase().includes("<answer>")) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAnswerLiterals(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectAnswerLiterals(entry, out);
  }
}

function normalizeQueryTasksInput(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value !== undefined) normalized[key] = value;
  }
  if (
    normalized.rank_range !== undefined &&
    normalized.offset === undefined &&
    normalized.limit === undefined
  ) {
    const resolved = resolveQueryRankRange(normalized.rank_range);
    if (resolved.ok) {
      normalized.offset = resolved.offset;
      normalized.limit = resolved.limit;
      delete normalized.rank_range;
    }
  }
  if (normalized.offset === undefined) normalized.offset = 0;
  if (normalized.include_deferred === undefined) normalized.include_deferred = false;
  if (normalized.limit === undefined && (!normalized.result || normalized.result === "list")) {
    normalized.limit = DEFAULT_QUERY_LIMIT;
  }
  if (
    Array.isArray(normalized.answer_fields) &&
    normalized.answer_fields.every((v) => typeof v === "string")
  ) {
    normalized.answer_fields = [...normalized.answer_fields].sort();
  }
  return normalized;
}

function isConsecutiveDuplicateQuery(
  steps: ReadonlyArray<{
    toolCalls: ReadonlyArray<{ toolName: string; input?: unknown }>;
    toolResults: ReadonlyArray<{ toolName: string; input?: unknown; output?: unknown }>;
  }>,
): boolean {
  if (steps.length < 2) return false;
  const prev = steps[steps.length - 2];
  const curr = steps[steps.length - 1];
  if (!prev || !curr) return false;
  if (
    prev.toolCalls.length !== 1 ||
    curr.toolCalls.length !== 1 ||
    prev.toolResults.length !== 1 ||
    curr.toolResults.length !== 1
  ) {
    return false;
  }
  const pr = prev.toolResults[0];
  const cr = curr.toolResults[0];
  if (!pr || !cr || pr.toolName !== "query_tasks" || cr.toolName !== "query_tasks") {
    return false;
  }
  const isErrorOutput = (out: unknown) =>
    !out || typeof out !== "object" || (out as { status?: unknown }).status === "error";
  if (isErrorOutput(pr.output) || isErrorOutput(cr.output)) return false;
  return (
    isDeepStrictEqual(normalizeQueryTasksInput(pr.input), normalizeQueryTasksInput(cr.input)) &&
    isDeepStrictEqual(pr.output, cr.output)
  );
}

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
  scopeNodeId?: string;
  readOnly?: boolean;
  enableTerminalResults?: boolean;
  writeMode?: CliWriteMode;
  isTTY?: boolean;
  lang?: PromptLanguage;
  intakeSpecFile?: string;
  askUser?: (request: ClarificationRequest) => Promise<ClarificationAnswer>;
  onClarifyResume?: (skipped: boolean) => void;
  onTurnComplete?: (info: { elapsedMs: number; kind: "plan" | "clarify" | "text" }) => void;
  reviewPlan?: (plan: StagedWritePlan, previewText: string) => Promise<PlanReviewDecision>;
  onReviseStart?: (round: number) => void;
  onToolCall?: (name: string) => void;
  onStartRoute?: (route: ResolvedAiRoute) => void;
  onTextDelta?: (delta: string) => void;
  lookupFetchImpl?: FetchLike;
}

export interface NaturalLanguageCliResult {
  text: string;
  route: ResolvedAiRoute;
  writeEffects: string[];
  effectEntries?: ReceiptEffectEntry[];
  undoableCount: number;
  savedToInbox: boolean;
  cancelled: boolean;
  plan: StagedWritePlan | null;
}

export interface DecomposeOptions extends CommonAiWorkflowOptions {
  scopeNodeId?: string;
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
  db?: Database;
  projectRef?: string;
  lang?: "zh" | "en";
  onStartRoute?: (route: ResolvedAiRoute) => void;
  onTextDelta?: (delta: string) => void;
}

export interface ReportPolishResult {
  text: string;
  route: ResolvedAiRoute;
}

const MAX_PLAN_REVISIONS = 10;
const MAX_CLARIFICATION_ROUNDS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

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

// Guard against models claiming a write succeeded when zero tools wrote or staged anything.
// Avoid matching status summaries ("已完成"), negations ("未记录"), or offers ("需要我帮你记录吗").
const ZH_WRITE_CLAIM_RE =
  /(?:^|[，,。！!；;\n]\s*)(?:好的[，,、！!\s]*)?(?:我|任务|待办|卡片)?(?:已|已经)(?:帮你|为你|为您)?(?:记录|记下|添加|创建|新建|写入|保存|更新|修改|挂上|入库)(?!的)(?:了|好|「|『|“|"|#|到|至|进|入|任务|待办|卡片|$)/;
const ZH_WRITE_NEG_RE =
  /(?:未|没|没有|不|尚未|无法|未能|如果|若|是否)(?:帮你|为你|为您)?(?:已|已经)?(?:记录|记下|添加|创建|新建|写入|保存|更新|修改|挂上|入库)/;
const EN_WRITE_CLAIM_RE =
  /(?:^|[.!;\n]\s*)(?:ok(?:ay)?[.,!\s]+|done[.,!\s]+|got it[.,!\s]+)?(?:i(?:'ve| have)\s+|i\s+)?(?:added|created|recorded|saved|updated|logged|captured|scheduled)\s+(?:the\s+|this\s+|a\s+|an\s+|your\s+|it\b|task\b|card\b|#\d+|["“「])/i;
const EN_WRITE_NEG_RE =
  /\b(?:not|never|haven't|didn't|don't|cannot|can't|unable to|if|whether)\s+(?:yet\s+)?(?:added|created|recorded|saved|updated|logged|captured|scheduled)\b/i;

function claimsUnwrittenMutation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  for (const clause of trimmed.split(/[。！？!?;\n]+/)) {
    const c = clause.trim();
    if (!c) continue;
    if (ZH_WRITE_CLAIM_RE.test(c) && !ZH_WRITE_NEG_RE.test(c)) return true;
    if (EN_WRITE_CLAIM_RE.test(c) && !EN_WRITE_NEG_RE.test(c)) return true;
  }
  return false;
}

function formatStreamError(error: unknown): string {
  return APICallError.isInstance(error)
    ? `AI request failed (HTTP ${error.statusCode ?? "unknown"}). ${error.statusCode === 401 ? "Check the selected profile's credentials." : error.message}`
    : error instanceof Error
      ? error.message
      : "AI request failed.";
}

async function readReply(
  parts: AsyncIterable<{ type: string; text?: string; error?: unknown }>,
  onTextDelta?: (delta: string) => void,
  effects: string[] = [],
) {
  const filter = createThinkStreamFilter((delta) => onTextDelta?.(delta));
  let rawText = "";
  try {
    for await (const part of parts) {
      if (part.type === "error") throw part.error;
      if (part.type === "abort") throw new Error("AI request aborted or timed out.");
      if (part.type !== "text-delta" || !part.text) continue;
      rawText += part.text;
      filter.push(part.text);
    }
    filter.flush();
    const visible = stripThinkTags(rawText);
    if (!visible && !effects.length) throw new Error("AI returned no answer. No changes made.");
    return visible;
  } catch (error) {
    const reason = formatStreamError(error);
    if (effects.length)
      throw new Error(
        `${reason}\nAlready applied: ${effects.join("; ")}. Check the board before retrying.`,
      );
    throw new Error(reason);
  }
}

function summarizePlanForAssistant(plan: StagedWritePlan): string {
  return JSON.stringify({
    note: plan.note,
    create_project: plan.create_project
      ? {
          slug: plan.create_project.slug,
          title: plan.create_project.title,
          area_key: plan.create_project.area_key,
          notes: plan.create_project.notes,
        }
      : null,
    create_tasks: plan.create_tasks,
    update_tasks: plan.update_tasks.map((u) => ({
      ref: `#${u.target_seq_id}`,
      title: u.title,
      status: u.status,
      priority: u.priority,
      scheduled_at: u.scheduled_at,
      due_at: u.due_at,
      defer_until: u.defer_until,
      blocker_note: u.blocker_note,
      notes: u.notes,
      add_checklist: u.add_checklist,
      add_blocked_by_refs: u.add_blocked_by_refs,
    })),
    create_milestones: plan.create_milestones,
  });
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
  const lang: PromptLanguage = options.lang ?? detectPromptLanguage(trimmed);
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

  const scope = workspaceScope(db, config, areaKey, route.trust === "cloud", options.scopeNodeId);
  if (
    !scope.permitsReferences(trimmed) ||
    (options.scopeNodeId && !scope.node(getNodeById(db, options.scopeNodeId)))
  )
    throw new PrivacyRouteError("Scope unavailable for this model. Choose a private profile.");
  const factory = options.modelFactory ?? defaultLanguageModelFactory;
  const model = factory(route.profile, route.profileName, options.env);
  const skeleton = buildWorkspaceContextSkeleton(db, config, now, scope);
  // Only load intake.yaml when intake/write tools are enabled so read-only `slt ask` never fails on bad intake config.
  const intakeSpec = options.readOnly
    ? undefined
    : loadIntakeSpec(options.intakeSpecFile, options.env).spec;

  const enableTerminalResults = Boolean(options.enableTerminalResults);
  const writeMode = options.writeMode ?? config.ai.cli_write_mode;
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const canClarify = !options.readOnly && isTTY && Boolean(options.askUser);

  const intakeSchemaPrompt = intakeSpec ? buildIntakeSchemaPrompt(intakeSpec, lang) : undefined;
  const userTexts: string[] = [trimmed];
  const verifiedConferences = new Map<string, VerifiedConferenceEntry>();
  const formatVerifiedConferencesBlock = (): string => {
    if (verifiedConferences.size === 0) return "";
    const items = Array.from(verifiedConferences.values(), (c) => conferenceEvidence(c, lang));
    return [
      "Verified conference records from this conversation (reference by project.conference_id; do not transcribe dates onto tasks or relabel local times as the source timezone):",
      JSON.stringify(items),
    ].join("\n");
  };
  const buildTurnSystem = (allowClarification: boolean): string => {
    const confBlock = formatVerifiedConferencesBlock();
    return [
      composeSkillPrompt(options.readOnly ? "read_query" : "capture_and_revise", {
        lang,
        allowClarification,
        intakeSchemaPrompt,
      }),
      "",
      "Workspace snapshot:",
      skeleton,
      ...(confBlock ? ["", confBlock] : []),
      queryAccountingRule(lang, { terminalResults: enableTerminalResults }),
      ...(options.readOnly ? [] : [captureItemCheckRule(lang, { itemTimes: true })]),
    ].join("\n");
  };

  const runTurn = async (
    messages: ModelMessage[],
    allowClarification: boolean,
  ): Promise<{
    text: string;
    stagedPlan: StagedWritePlan | null;
    stagedIntake: IntakeState | null;
    clarification: ClarificationRequest | null;
    terminalText: string | null;
    deferredText: string | null;
  }> => {
    const turnStartedAt = Date.now();
    let stagedPlan: StagedWritePlan | null = null;
    let stagedIntake: IntakeState | null = null;
    let pendingClarification: ClarificationRequest | null = null;
    let terminalText: string | null = null;
    const protectedLiterals: string[] = [];
    collectAnswerLiterals(skeleton, protectedLiterals);
    for (const msg of messages) {
      if (msg.role === "user") collectAnswerLiterals(msg.content, protectedLiterals);
    }
    let degradedTerminal = false;
    let stepReadCount = 0;
    let turnReadCalls = 0;
    let turnNonConfRead = false;
    let turnConfLookupInvalid = false;
    const turnConfIds = new Set<string>();
    let stepPlanCount = 0;
    let stepIntakeCount = 0;
    let stepClarifyCount = 0;
    let stepTerminalCount = 0;
    let stepLegacyListCount = 0;
    let stepAnswerFieldsCount = 0;
    let stepNonTerminalAnswerFields = false;
    let stepConflictsWithRemainingAfter = false;
    const remainingAfterScopes: Array<ReturnType<typeof toRemainingScope>> = [];
    let stepSawQueryToolError = false;
    let sawOutputContract = false;
    let stepTerminalText: string | null = null;
    let stepHasWriteError = false;
    let stepMergeError: string | null = null;
    let stepBufferedDeltas: string[] = [];
    const isWriteTool = (name: string) => name === "propose_changes" || name === "submit_intake";
    const system = buildTurnSystem(allowClarification);
    const turnReadTools = buildReadTools(db, config, now, scope, {
      enableTerminalResults,
      lang,
      verifiedConferences,
      lookupFetchImpl: options.lookupFetchImpl,
      abortSignal: options.abortSignal,
      onReadToolCall: (toolName) => {
        stepReadCount += 1;
        turnReadCalls += 1;
        if (toolName !== "query_conferences") {
          turnNonConfRead = true;
        }
      },
      onToolError: () => {
        stepHasWriteError = true;
      },
      onLegacyListQuery: () => {
        stepLegacyListCount += 1;
      },
      onAnswerFieldsQuery: () => {
        stepAnswerFieldsCount += 1;
        sawOutputContract = true;
      },
      onQuerySucceeded: (plan, meta) => {
        if (meta.remainingAfter) {
          remainingAfterScopes.push(toRemainingScope(plan, meta.remainingAfter));
        } else if (meta.isTerminal && plan.boardOptions.status) {
          const candidate = toRemainingScope(plan, plan.boardOptions.status);
          if (remainingAfterScopes.some((prev) => isDeepStrictEqual(prev, candidate))) {
            stepConflictsWithRemainingAfter = true;
          }
        }
      },
      onTerminalQuery: (text) => {
        stepTerminalCount += 1;
        stepTerminalText = text;
      },
    });
    const readToolNames = Object.keys(turnReadTools);
    const hasOwnDefinedKey = (input: unknown, key: "result" | "answer_fields"): boolean =>
      Boolean(
        input &&
          typeof input === "object" &&
          Object.hasOwn(input, key) &&
          (input as Record<string, unknown>)[key] !== undefined,
      );
    const inputHasAnswerFields = (input: unknown): boolean =>
      hasOwnDefinedKey(input, "answer_fields");
    const inputRequestsOutputContract = (input: unknown): boolean =>
      hasOwnDefinedKey(input, "result") || hasOwnDefinedKey(input, "answer_fields");
    const stepRequestsOutputContract = (step: {
      toolCalls: ReadonlyArray<{ toolName: string; input?: unknown }>;
    }): boolean =>
      step.toolCalls.some(
        (tc) => tc.toolName === "query_tasks" && inputRequestsOutputContract(tc.input),
      );
    const tools = options.readOnly
      ? turnReadTools
      : {
          ...turnReadTools,
          ...buildStagingTool(db, config, {
            now,
            scope,
            intakeSpec,
            userTexts,
            verifiedConferences,
            allowClarification,
            onStagePlan: (plan) => {
              stepPlanCount += 1;
              try {
                stagedPlan = mergeStagedPlans(stagedPlan, plan);
              } catch (error) {
                stepMergeError = error instanceof Error ? error.message : String(error);
              }
            },
            onSubmitIntake: (intake) => {
              stepIntakeCount += 1;
              stagedIntake = intake;
            },
            onAskUser: (req) => {
              stepClarifyCount += 1;
              pendingClarification = req;
            },
          }),
        };

    const stream = streamText({
      model,
      system,
      messages,
      tools,
      toolCallConcurrency: 1,
      onStepEnd: ({ toolCalls }) => {
        for (const call of toolCalls) options.onToolCall?.(call.toolName);
      },
      prepareStep: ({ stepNumber, steps, messages: stepMessages }) => {
        if (
          stepNumber >= config.ai.max_tool_steps ||
          steps.reduce((n, step) => n + step.toolCalls.length, 0) >= 12 ||
          (options.readOnly && isConsecutiveDuplicateQuery(steps))
        ) {
          return {
            activeTools: [],
            toolChoice: "none",
            messages: [
              ...stepMessages,
              {
                role: "user",
                content:
                  "Answer my original request now in its language, using only the results above. No more tools. If uncertain, explain what is missing or ask a single clarifying question.",
              },
            ],
          };
        }
        // Any turn that explicitly passed result or answer_fields (including errors/legacy "list") stays read-only.
        if (degradedTerminal || sawOutputContract || steps.some(stepRequestsOutputContract)) {
          return {
            activeTools: readToolNames,
          };
        }
        return {};
      },
      stopWhen: [
        stepCountIs(config.ai.max_tool_steps + 1),
        () => {
          const hasResultIntent =
            stepTerminalCount > 0 || stepLegacyListCount > 0 || stepAnswerFieldsCount > 0;
          const stopForTerminal =
            !degradedTerminal &&
            ((stepTerminalCount > 0 &&
              (stepHasWriteError ||
                stepPlanCount > 0 ||
                stepIntakeCount > 0 ||
                stepClarifyCount > 0 ||
                (stepReadCount === 1 && !stepConflictsWithRemainingAfter))) ||
              (hasResultIntent &&
                (stepPlanCount > 0 || stepIntakeCount > 0 || stepClarifyCount > 0)));
          return (
            terminalText !== null ||
            stopForTerminal ||
            hasStagedMutations(stagedPlan) ||
            stagedIntake !== null ||
            pendingClarification !== null
          );
        },
      ],
      onError: () => {
        // Handled explicitly below without dumping SDK requests or credentials.
      },
      temperature: route.profile.temperature,
      abortSignal: combineSignal(options.abortSignal, config.ai.timeout_ms),
    });

    let emittedInStep = false;
    let needsStepSeparator = false;
    let rawText = "";
    const clearBufferedText = () => {
      rawText = "";
      stepBufferedDeltas = [];
      emittedInStep = false;
      needsStepSeparator = false;
    };
    const emitVisible = (chunk: string) => {
      if (enableTerminalResults) {
        stepBufferedDeltas.push(chunk);
      } else {
        options.onTextDelta?.(chunk);
      }
    };
    const filter = createThinkStreamFilter((visible) => {
      if (!visible) return;
      if (needsStepSeparator) {
        if (!visible.startsWith("\n")) {
          emitVisible("\n");
        }
        needsStepSeparator = false;
      }
      emittedInStep = true;
      emitVisible(visible);
    });

    const isFinalPlainText = () =>
      enableTerminalResults &&
      terminalText === null &&
      !hasStagedMutations(stagedPlan) &&
      stagedIntake === null &&
      pendingClarification === null;
    try {
      for await (const part of stream.fullStream) {
        if (part.type === "tool-error") {
          stepHasWriteError = true;
          if (part.toolName === "query_conferences") {
            turnConfLookupInvalid = true;
          } else if (readToolNames.includes(part.toolName)) {
            turnNonConfRead = true;
          }
          if (part.toolName === "query_tasks") {
            stepSawQueryToolError = true;
            if (inputRequestsOutputContract(part.input)) {
              sawOutputContract = true;
              if (inputHasAnswerFields(part.input)) {
                stepAnswerFieldsCount += 1;
              }
            }
          }
        } else if (part.type === "tool-result") {
          collectAnswerLiterals(part.output, protectedLiterals);
          if (part.toolName === "query_conferences") {
            const out = part.output as {
              status?: unknown;
              has_conflict?: unknown;
              conferences?: ReadonlyArray<{ id?: unknown }>;
            } | null;
            if (
              !out ||
              typeof out !== "object" ||
              out.status !== "found" ||
              out.has_conflict === true ||
              !Array.isArray(out.conferences) ||
              out.conferences.length !== 1
            ) {
              turnConfLookupInvalid = true;
            } else {
              const id = out.conferences[0]?.id;
              if (typeof id === "string" && id.trim().length > 0) {
                turnConfIds.add(id.trim());
              } else {
                turnConfLookupInvalid = true;
              }
            }
          }
          if (
            (isWriteTool(part.toolName) || part.toolName === "query_tasks") &&
            part.output &&
            typeof part.output === "object" &&
            "status" in part.output &&
            (part.output as { status?: unknown }).status === "error"
          ) {
            stepHasWriteError = true;
          } else if (
            part.toolName === "query_tasks" &&
            inputHasAnswerFields(part.input) &&
            part.output &&
            typeof part.output === "object" &&
            (part.output as { result_mode?: unknown }).result_mode === undefined
          ) {
            stepNonTerminalAnswerFields = true;
          }
        } else if (part.type === "finish-step") {
          filter.flush();
          if (stepMergeError) {
            stagedPlan = null;
            stagedIntake = null;
            pendingClarification = null;
            stepBufferedDeltas = [];
            throw new Error(stepMergeError);
          }
          if (
            !degradedTerminal &&
            ((stepTerminalCount > 0 &&
              (stepPlanCount > 0 ||
                stepIntakeCount > 0 ||
                stepClarifyCount > 0 ||
                stepHasWriteError)) ||
              ((stepLegacyListCount > 0 || stepAnswerFieldsCount > 0) &&
                (stepPlanCount > 0 || stepIntakeCount > 0 || stepClarifyCount > 0)))
          ) {
            stagedPlan = null;
            stagedIntake = null;
            pendingClarification = null;
            stepBufferedDeltas = [];
            rawText = "";
            throw new Error(
              "AI mixed a terminal query_tasks result with another action or error in one turn. No changes were written. Please retry.",
            );
          }
          if (stepIntakeCount > 1) {
            stagedPlan = null;
            stagedIntake = null;
            stepBufferedDeltas = [];
            throw new Error(
              `AI emitted ${stepIntakeCount} separate submit_intake calls in one turn. No changes were written to avoid dropping items. Please retry and submit one complete plan (use standalone_list for multiple tasks).`,
            );
          }
          if (stepIntakeCount > 0 && stepPlanCount > 0) {
            stagedPlan = null;
            stagedIntake = null;
            stepBufferedDeltas = [];
            throw new Error(
              "AI mixed submit_intake and propose_changes in one turn. No changes were written to avoid dropping part of the request. Please retry with a single complete plan.",
            );
          }
          if (stepClarifyCount > 0 && (stepIntakeCount > 0 || stepPlanCount > 0)) {
            stagedPlan = null;
            stagedIntake = null;
            pendingClarification = null;
            stepBufferedDeltas = [];
            throw new Error(
              "AI combined ask_user with a staged write in one turn. No changes were written. Please retry.",
            );
          }
          if (stepHasWriteError && (stepPlanCount > 0 || stepIntakeCount > 0)) {
            stagedPlan = null;
            stagedIntake = null;
            stepBufferedDeltas = [];
            throw new Error(
              "One write tool call in this turn failed validation while another succeeded. No changes were written to avoid partial updates. Please retry with a single valid plan.",
            );
          }
          if (
            !degradedTerminal &&
            (stepTerminalCount > 1 ||
              (stepTerminalCount === 1 && stepReadCount > 1) ||
              stepLegacyListCount > 0 ||
              stepNonTerminalAnswerFields ||
              stepConflictsWithRemainingAfter)
          ) {
            // Multiple pure-read calls, legacy result="list", non-exact answer_fields, or status=X after remaining_after=X degrade to read-only synthesis.
            degradedTerminal = true;
            clearBufferedText();
          } else if (
            !degradedTerminal &&
            stepTerminalCount === 1 &&
            stepReadCount === 1 &&
            stepTerminalText !== null
          ) {
            // Discard any guessed text from this or earlier steps; emit only the exact query result.
            clearBufferedText();
            terminalText = stepTerminalText;
          } else if (
            enableTerminalResults &&
            (stepPlanCount > 0 ||
              stepIntakeCount > 0 ||
              ((stepReadCount > 0 || stepSawQueryToolError) && stepClarifyCount === 0))
          ) {
            // Suppress model preambles on staged writes and pure-read/invalid query steps so only verified receipts/answers show.
            clearBufferedText();
          }
          stepReadCount = 0;
          stepPlanCount = 0;
          stepIntakeCount = 0;
          stepClarifyCount = 0;
          stepTerminalCount = 0;
          stepLegacyListCount = 0;
          stepAnswerFieldsCount = 0;
          stepNonTerminalAnswerFields = false;
          stepConflictsWithRemainingAfter = false;
          stepSawQueryToolError = false;
          stepTerminalText = null;
          stepHasWriteError = false;
          stepMergeError = null;
          if (emittedInStep) {
            needsStepSeparator = true;
            emittedInStep = false;
          }
        } else if (part.type === "text-delta") {
          rawText += part.text;
          filter.push(part.text);
        } else if (part.type === "error") {
          throw part.error;
        } else if (part.type === "abort") {
          throw new Error("AI request aborted or timed out.");
        }
      }
      filter.flush();
      const [onlyConfId] = turnConfIds;
      const verifiedClarifyConf =
        enableTerminalResults &&
        allowClarification &&
        !options.readOnly &&
        pendingClarification !== null &&
        terminalText === null &&
        !hasStagedMutations(stagedPlan) &&
        stagedIntake === null &&
        turnReadCalls > 0 &&
        !turnNonConfRead &&
        !turnConfLookupInvalid &&
        turnConfIds.size === 1 &&
        onlyConfId
          ? verifiedConferences.get(onlyConfId)
          : undefined;
      if (verifiedClarifyConf && pendingClarification !== null) {
        clearBufferedText();
        const prev: ClarificationRequest = pendingClarification;
        pendingClarification = {
          ...prev,
          reason: formatConferenceSummary(verifiedClarifyConf, lang),
          conference: verifiedClarifyConf,
        };
      }
      const finalPlain = isFinalPlainText();
      if (terminalText !== null) {
        options.onTextDelta?.(terminalText);
      } else if (enableTerminalResults && !finalPlain && stepBufferedDeltas.length > 0) {
        for (const chunk of stepBufferedDeltas) {
          options.onTextDelta?.(chunk);
        }
      }
      stepBufferedDeltas = [];
    } catch (error) {
      throw new Error(formatStreamError(error));
    }

    const kind: "plan" | "clarify" | "text" =
      terminalText !== null
        ? "text"
        : hasStagedMutations(stagedPlan) || stagedIntake !== null
          ? "plan"
          : pendingClarification !== null
            ? "clarify"
            : "text";
    options.onTurnComplete?.({ elapsedMs: Date.now() - turnStartedAt, kind });

    const finalPlain = isFinalPlainText();
    const finalText =
      terminalText !== null
        ? terminalText
        : finalPlain
          ? unwrapOuterAnswerTag(stripThinkTags(rawText), protectedLiterals)
          : stripThinkTags(rawText);

    return {
      text: finalText,
      stagedPlan,
      stagedIntake,
      clarification: pendingClarification,
      terminalText,
      deferredText: finalPlain ? finalText : null,
    };
  };

  const history: ModelMessage[] = [{ role: "user", content: trimmed }];
  let clarificationRounds = 0;
  let lastResult = await runTurn(history, canClarify);
  let activePlan = lastResult.stagedPlan;
  let currentIntake: IntakeState | null = lastResult.stagedIntake;
  const writeEffects: string[] = [];
  const effectEntries: ReceiptEffectEntry[] = [];
  let undoableCount = 0;
  let savedToInbox = false;
  let cancelled = false;

  const resolveIntake = async (
    initialIntake: IntakeState,
    allowIntakeClarify: boolean,
  ): Promise<{
    intake: IntakeState;
    plan: StagedWritePlan | null;
    wasCancelled: boolean;
  }> => {
    let working = initialIntake;
    if (!intakeSpec) {
      throw new Error("Intake spec unavailable.");
    }
    const askedSlotKeys = new Set<string>();
    for (let round = 0; ; round += 1) {
      const evaluation = evaluateIntakeState(
        working,
        intakeSpec,
        config,
        lang,
        round,
        askedSlotKeys,
        verifiedConferences,
      );

      if (
        evaluation.ready ||
        !allowIntakeClarify ||
        !isTTY ||
        !options.askUser ||
        round >= intakeSpec.max_clarify_rounds
      ) {
        if (!evaluation.ready) {
          working = resolveSkippedIntakeState(working, intakeSpec, config, scope);
        }
        return {
          intake: working,
          plan: compileIntakeToStagedPlan(
            working,
            intakeSpec,
            db,
            config,
            now,
            lang,
            scope,
            userTexts,
            verifiedConferences,
          ),
          wasCancelled: false,
        };
      }

      for (const q of evaluation.questions) {
        askedSlotKeys.add(q.slotKey);
      }
      const reply = await options.askUser({
        reason: evaluation.capturedSummary,
        questions: evaluation.questions.map((q) => q.text),
        items: buildClarificationItems(evaluation.questions, config, now, lang, scope),
      });
      if (reply.action === "cancel") {
        return { intake: working, plan: null, wasCancelled: true };
      }
      if (reply.action === "skip") {
        working = resolveSkippedIntakeState(working, intakeSpec, config, scope);
        return {
          intake: working,
          plan: compileIntakeToStagedPlan(
            working,
            intakeSpec,
            db,
            config,
            now,
            lang,
            scope,
            userTexts,
            verifiedConferences,
          ),
          wasCancelled: false,
        };
      }

      if (reply.deterministicOnly && reply.slotAnswers) {
        working = applyDeterministicSlotAnswers(working, reply.slotAnswers, intakeSpec);
        continue;
      }

      if (!scope.permitsReferences(reply.text)) {
        throw new PrivacyRouteError("Scope unavailable for this model. Choose a private profile.");
      }
      userTexts.push(reply.text);

      options.onClarifyResume?.(false);
      const mergeStart = Date.now();
      working = await mergeIntakeReply({
        model,
        currentIntake: working,
        askedQuestions: evaluation.questions.map((q) => q.text),
        userReply: reply.text,
        spec: intakeSpec,
        config,
        now,
        lang,
        skeleton,
        verifiedConferenceSummary: formatVerifiedConferencesBlock() || undefined,
        temperature: route.profile.temperature,
        timeoutMs: config.ai.timeout_ms,
        abortSignal: options.abortSignal,
      });
      options.onTurnComplete?.({ elapsedMs: Date.now() - mergeStart, kind: "plan" });
    }
  };

  if (!options.readOnly && currentIntake) {
    const resolved = await resolveIntake(currentIntake, canClarify);
    currentIntake = resolved.intake;
    activePlan = resolved.plan;
    cancelled = resolved.wasCancelled;
  } else {
    while (
      canClarify &&
      !hasStagedMutations(activePlan) &&
      !lastResult.stagedIntake &&
      lastResult.clarification &&
      options.askUser &&
      clarificationRounds < MAX_CLARIFICATION_ROUNDS
    ) {
      const req = lastResult.clarification;
      const reply = await options.askUser(
        lastResult.text.trim().length > 0 ? { reason: null, questions: req.questions } : req,
      );
      if (reply.action === "cancel") {
        cancelled = true;
        break;
      }

      clarificationRounds += 1;
      const askedText = req.questions.map((q, i) => `${i + 1}. ${q}`).join("\n");
      history.push({ role: "assistant", content: askedText });

      if (reply.action === "skip") {
        history.push({
          role: "user",
          content:
            "User skipped clarification. Proceed immediately with the best minimal, faithful plan using available information (use submit_intake for pure new tasks, or one propose_changes for explicit edits / mixed create+update requests; do not ask again).",
        });
        options.onClarifyResume?.(true);
        lastResult = await runTurn(history, false);
        if (lastResult.stagedIntake) {
          const resolved = await resolveIntake(lastResult.stagedIntake, false);
          currentIntake = resolved.intake;
          activePlan = resolved.plan;
          cancelled = resolved.wasCancelled;
          break;
        }
      } else {
        if (!scope.permitsReferences(reply.text)) {
          throw new PrivacyRouteError(
            "Scope unavailable for this model. Choose a private profile.",
          );
        }
        userTexts.push(reply.text);
        const stillAllow = clarificationRounds < MAX_CLARIFICATION_ROUNDS;
        history.push({
          role: "user",
          content: stillAllow
            ? `User clarification: ${reply.text}\nProceed with the complete structured plan (use submit_intake for pure new tasks, or one propose_changes for explicit edits / mixed create+update requests; call ask_user only if a critical ambiguity still remains).`
            : `User clarification: ${reply.text}\nProceed with the complete structured plan (use submit_intake for pure new tasks, or one propose_changes for explicit edits / mixed create+update requests; do not ask again).`,
        });
        options.onClarifyResume?.(false);
        lastResult = await runTurn(history, stillAllow);
        if (lastResult.stagedIntake) {
          const resolved = await resolveIntake(lastResult.stagedIntake, stillAllow);
          currentIntake = resolved.intake;
          activePlan = resolved.plan;
          cancelled = resolved.wasCancelled;
          break;
        }
      }
      activePlan = lastResult.stagedPlan;
    }
  }

  const recordOutcome = (outcome: {
    effects: string[];
    effectEntries?: ReceiptEffectEntry[];
    undoableCount: number;
    savedToInbox: boolean;
  }) => {
    writeEffects.push(...outcome.effects);
    if (outcome.effectEntries) {
      effectEntries.push(...outcome.effectEntries);
    } else {
      for (const text of outcome.effects) effectEntries.push({ kind: "text", text });
    }
    undoableCount += outcome.undoableCount;
    if (outcome.savedToInbox) savedToInbox = true;
  };

  if (!cancelled && !options.readOnly && hasStagedMutations(activePlan) && activePlan) {
    if (!isTTY || writeMode === "inbox") {
      recordOutcome(
        saveStagedPlanToInbox(
          db,
          config,
          activePlan,
          {
            routeUsed: route.trust,
            modelUsed: route.profile.model,
            rawInput: trimmed,
            lang,
          },
          scope,
        ),
      );
    } else if (writeMode === "smart" && isSimpleSmartAutoCommit(activePlan)) {
      recordOutcome(commitStagedPlan(db, config, activePlan, now, lang, scope));
    } else if (!options.reviewPlan) {
      recordOutcome(
        saveStagedPlanToInbox(
          db,
          config,
          activePlan,
          {
            routeUsed: route.trust,
            modelUsed: route.profile.model,
            rawInput: trimmed,
            lang,
          },
          scope,
        ),
      );
    } else {
      for (let round = 0; round <= MAX_PLAN_REVISIONS; round += 1) {
        if (!activePlan || !hasStagedMutations(activePlan)) break;
        const previewText = formatStagedPlanPreview(activePlan, config, now, lang);
        const decision = await options.reviewPlan(activePlan, previewText);

        if (decision.action === "yes") {
          const planToCommit = decision.plan ?? activePlan;
          if (!hasStagedMutations(planToCommit)) {
            cancelled = true;
            break;
          }
          activePlan = planToCommit;
          try {
            recordOutcome(commitStagedPlan(db, config, activePlan, now, lang, scope));
          } catch (error) {
            if (error instanceof PlanConflictError) {
              // Preserve both the latest card and the original proposal (with its base revision) in Inbox.
              const saved = saveStagedPlanToInbox(
                db,
                config,
                activePlan,
                {
                  routeUsed: route.trust,
                  modelUsed: route.profile.model,
                  rawInput: trimmed,
                  lang,
                  skipRevisionCheck: true,
                },
                scope,
              );
              recordOutcome({
                effects: [error.message, ...saved.effects],
                undoableCount: 0,
                savedToInbox: true,
              });
              break;
            }
            throw error;
          }
          break;
        }
        if (decision.action === "inbox") {
          const planToSave = decision.plan ?? activePlan;
          if (!hasStagedMutations(planToSave)) {
            cancelled = true;
            break;
          }
          activePlan = planToSave;
          try {
            recordOutcome(
              saveStagedPlanToInbox(
                db,
                config,
                activePlan,
                {
                  routeUsed: route.trust,
                  modelUsed: route.profile.model,
                  rawInput: trimmed,
                  lang,
                },
                scope,
              ),
            );
          } catch (error) {
            if (error instanceof PlanConflictError) {
              const saved = saveStagedPlanToInbox(
                db,
                config,
                activePlan,
                {
                  routeUsed: route.trust,
                  modelUsed: route.profile.model,
                  rawInput: trimmed,
                  lang,
                  skipRevisionCheck: true,
                },
                scope,
              );
              recordOutcome({
                effects: [error.message, ...saved.effects],
                undoableCount: 0,
                savedToInbox: true,
              });
              break;
            }
            throw error;
          }
          break;
        }
        if (decision.action === "no") {
          cancelled = true;
          break;
        }

        if (round === MAX_PLAN_REVISIONS) {
          cancelled = true;
          break;
        }

        if (decision.plan) {
          activePlan = decision.plan;
        }

        if (!scope.permitsReferences(decision.feedback)) {
          throw new PrivacyRouteError(
            "Scope unavailable for this model. Choose a private profile.",
          );
        }
        userTexts.push(decision.feedback);

        if (currentIntake) {
          if (!intakeSpec) {
            throw new Error("Intake spec unavailable.");
          }
          if (decision.plan) {
            currentIntake = syncEditedPlanToIntake(currentIntake, decision.plan);
          }
          options.onReviseStart?.(round + 1);
          const reviseStart = Date.now();
          currentIntake = await mergeIntakeReply({
            model,
            currentIntake,
            askedQuestions: [],
            userReply: decision.feedback,
            spec: intakeSpec,
            config,
            now,
            lang,
            skeleton,
            verifiedConferenceSummary: formatVerifiedConferencesBlock() || undefined,
            temperature: route.profile.temperature,
            timeoutMs: config.ai.timeout_ms,
            abortSignal: options.abortSignal,
          });
          options.onTurnComplete?.({ elapsedMs: Date.now() - reviseStart, kind: "plan" });
          activePlan = compileIntakeToStagedPlan(
            currentIntake,
            intakeSpec,
            db,
            config,
            now,
            lang,
            scope,
            userTexts,
            verifiedConferences,
          );
        } else {
          history.push({ role: "assistant", content: summarizePlanForAssistant(activePlan) });
          history.push({
            role: "user",
            content: `Revise the plan based on feedback: ${decision.feedback}. Submit the complete updated plan (use submit_intake for pure new tasks, or one propose_changes for explicit edits / mixed create+update requests).`,
          });
          options.onReviseStart?.(round + 1);
          lastResult = await runTurn(history, false);
          if (lastResult.stagedIntake) {
            const resolved = await resolveIntake(lastResult.stagedIntake, false);
            currentIntake = resolved.intake;
            activePlan = resolved.plan;
            cancelled = resolved.wasCancelled;
            if (cancelled) break;
          } else {
            activePlan = lastResult.stagedPlan;
          }
        }
      }
    }
  }

  if (lastResult.terminalText !== null) {
    return {
      text: lastResult.terminalText,
      route,
      writeEffects: [],
      undoableCount: 0,
      savedToInbox: false,
      cancelled: false,
      plan: null,
    };
  }

  if (
    !cancelled &&
    !hasStagedMutations(activePlan) &&
    !currentIntake &&
    !lastResult.clarification &&
    writeEffects.length === 0
  ) {
    if (!lastResult.text.trim()) {
      throw new Error("AI returned no answer. No changes made.");
    }
    if (!options.readOnly && claimsUnwrittenMutation(lastResult.text)) {
      throw new Error(
        "AI claimed changes were saved, but no changes were applied. Please retry or use `slt add` / `slt do`.",
      );
    }
    // Emit buffered final plain text only after empty and fake-receipt guards pass.
    if (lastResult.deferredText) {
      options.onTextDelta?.(lastResult.deferredText);
    }
  }

  return {
    text: lastResult.text,
    route,
    writeEffects,
    ...(effectEntries.length > 0 ? { effectEntries } : {}),
    undoableCount,
    savedToInbox,
    cancelled,
    plan: activePlan,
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
  const lang = detectPromptLanguage(trimmed);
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

  const scope = workspaceScope(db, config, areaKey, route.trust === "cloud", options.scopeNodeId);
  if (
    !scope.permitsReferences(trimmed) ||
    (options.scopeNodeId && !scope.node(getNodeById(db, options.scopeNodeId)))
  )
    throw new PrivacyRouteError("Scope unavailable for this model. Choose a private profile.");
  const factory = options.modelFactory ?? defaultLanguageModelFactory;
  const model = factory(route.profile, route.profileName, options.env);
  const skeleton = buildWorkspaceContextSkeleton(db, config, now, scope);

  const system = [
    composeSkillPrompt("decompose_ingest", { lang }),
    "",
    "Workspace snapshot:",
    skeleton,
  ].join("\n");

  const { data, layer } = await generateStructuredObject({
    model,
    schema: DecomposeDraftModelSchema,
    system,
    prompt: trimmed,
    temperature: route.profile.temperature,
    timeoutMs: config.ai.timeout_ms,
    abortSignal: options.abortSignal,
  });

  // Capture relative dates now so reopening a draft tomorrow cannot shift them.
  for (const task of data.tasks) Object.assign(task, normalizeDraftTaskTimes(task, now));
  for (const milestone of data.milestones) {
    milestone.deadline_at =
      normalizeOptionalTime(milestone.deadline_at, now) ?? milestone.deadline_at;
  }
  if (options.scopeNodeId && !data.create_project) {
    const target = getNodeById(db, options.scopeNodeId);
    const project =
      target?.node_type === "project"
        ? target
        : target?.node_type === "stage" && target.parent_id
          ? getNodeById(db, target.parent_id)
          : null;
    if (project) {
      for (const item of [...data.tasks, ...data.milestones]) {
        if (item.target_project_ref) continue;
        item.target_project_ref = project.slug ? `@${project.slug}` : `#${project.seq_id}`;
        item.area_key = project.area_key;
        if (target?.node_type === "stage" && "target_stage_title" in item)
          item.target_stage_title ??= target.title;
      }
    }
  }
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
    const routeUsed = resolvedRoute?.trust ?? "private";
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
  const scope = workspaceScope(db, config, areaKey, route.trust === "cloud");
  const skeleton = buildWorkspaceContextSkeleton(db, config, now, scope);
  const report = buildSummaryForTriage(db, config, areaKey, now, scope);

  const system = [
    composeSkillPrompt("daily_triage", { lang: "en" }),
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
  scope: WorkspaceScope,
): Record<string, unknown> {
  const nowIso = now.toISOString();
  const report = scope.report(
    buildReport(db, config, {
      since: "7d",
      areaKey,
      nowIso,
    }),
  );
  const horizon = now.getTime() + 86400000;
  const agenda = listBoardTasks(db, { areaKey, includeDeferred: true, nowIso })
    .filter(scope.node)
    .filter((t) => t.status !== "done")
    .map((t) => ({
      seq_id: t.seq_id,
      title: t.title,
      due_at: t.due_at,
      scheduled_at: t.scheduled_at,
      blocked: t.blocker_count > 0 || !!t.blocker_note,
      at: Math.min(...[t.due_at, t.scheduled_at].map((d) => (d ? Date.parse(d) : Infinity))),
    }))
    .filter((t) => t.at <= horizon || t.blocked)
    .sort((a, b) => a.at - b.at)
    .slice(0, 25)
    .map(({ at, ...item }) => item);
  const horizonMs = now.getTime() + 14 * DAY_MS;
  const upcomingBacklog = listBoardTasks(db, {
    areaKey,
    status: "backlog",
    includeDeferred: false,
    nowIso,
  })
    .filter(scope.node)
    .filter((t) => {
      const dueMs = t.due_at ? new Date(t.due_at).getTime() : Number.POSITIVE_INFINITY;
      const schedMs = t.scheduled_at
        ? new Date(t.scheduled_at).getTime()
        : Number.POSITIVE_INFINITY;
      const earliest = Math.min(dueMs, schedMs);
      return Number.isFinite(earliest) && earliest <= horizonMs;
    })
    .sort((a, b) => {
      const aEarliest = Math.min(
        a.due_at ? new Date(a.due_at).getTime() : Number.POSITIVE_INFINITY,
        a.scheduled_at ? new Date(a.scheduled_at).getTime() : Number.POSITIVE_INFINITY,
      );
      const bEarliest = Math.min(
        b.due_at ? new Date(b.due_at).getTime() : Number.POSITIVE_INFINITY,
        b.scheduled_at ? new Date(b.scheduled_at).getTime() : Number.POSITIVE_INFINITY,
      );
      return aEarliest - bEarliest;
    })
    .slice(0, 10)
    .map((t) => ({
      seq_id: t.seq_id,
      title: t.title,
      area_key: t.area_key,
      kind: t.kind,
      priority: t.priority,
      ...(t.due_at ? { due_at: formatPreviewTime(t.due_at) } : {}),
      ...(t.scheduled_at ? { scheduled_at: formatPreviewTime(t.scheduled_at) } : {}),
    }));
  return {
    agenda,
    in_progress: report.in_progress.slice(0, 15).map((t) => ({
      seq_id: t.seq_id,
      title: t.title,
      area_key: t.area_key,
      project: t.project_label,
      checklist: `${t.checklist_done}/${t.checklist_total}`,
      ...(t.due_at ? { due_at: formatPreviewTime(t.due_at) } : {}),
      ...(t.scheduled_at ? { scheduled_at: formatPreviewTime(t.scheduled_at) } : {}),
    })),
    waiting: report.waiting.slice(0, 15).map((t) => ({
      seq_id: t.seq_id,
      title: t.title,
      area_key: t.area_key,
      waiting_duration: t.waiting_duration,
      blocker_note: t.blocker_note,
      ...(t.due_at ? { due_at: formatPreviewTime(t.due_at) } : {}),
      ...(t.scheduled_at ? { scheduled_at: formatPreviewTime(t.scheduled_at) } : {}),
    })),
    upcoming_backlog: upcomingBacklog,
    upcoming_milestones: report.upcoming_milestones.slice(0, 10).map((ms) => ({
      area_key: ms.area_key,
      venue: ms.venue || ms.phase,
      phase: ms.phase,
      deadline_at: formatPreviewTime(ms.deadline_at),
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

  if (route.trust === "cloud" && !workspaceScope(db, config, target.area_key, true).node(target))
    throw new PrivacyRouteError("Private tasks require a private profile.");
  const factory = options.modelFactory ?? defaultLanguageModelFactory;
  const model = factory(route.profile, route.profileName, options.env);
  const existingSteps =
    detail?.checklists.map((c) => `- [${c.done ? "x" : " "}] ${c.title}`).join("\n") || "(none)";

  const system = composeSkillPrompt("checklist_split", {
    lang: detectPromptLanguage(target.title),
  });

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
    targetNode:
      options.db && options.projectRef ? resolveProjectRef(options.db, options.projectRef) : null,
    areaKey,
    explicitRoute: options.explicitRoute,
    explicitProfile: options.explicitProfile,
    freeText: !areaKey,
  });

  options.onStartRoute?.(route);

  const factory = options.modelFactory ?? defaultLanguageModelFactory;
  const model = factory(route.profile, route.profileName, options.env);
  const lang = options.lang ?? "zh";
  if (route.trust === "cloud") {
    if (!options.db || reportData.area_filter !== areaKey)
      throw new PrivacyRouteError("Cloud reports require a verified area.");
    reportData = workspaceScope(options.db, config, areaKey, true).report(reportData);
  }
  const deterministicMd = formatReportMarkdown(reportData, config);

  const system = composeSkillPrompt("report_polish", { lang });

  const stream = streamText({
    model,
    system,
    prompt: deterministicMd,
    temperature: route.profile.temperature,
    abortSignal: combineSignal(options.abortSignal, config.ai.timeout_ms),
    onError: () => {
      // readReply consumes error events.
    },
  });
  return { text: await readReply(stream.stream, options.onTextDelta), route };
}
