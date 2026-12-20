import type { Database } from "bun:sqlite";
import { APICallError, type ModelMessage, stepCountIs, streamText } from "ai";
import { loadIntakeSpec } from "../config/intake.ts";
import { type CliWriteMode, getAreaConfig, type SlatuiConfig } from "../config/schema.ts";
import { getSyncMeta, setSyncMeta } from "../core/repos/conferences.ts";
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
import { buildReport, formatReportMarkdown, type ReportData } from "../core/services/report.ts";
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
  DecomposeDraftSchema,
  type ExplicitRouteChoice,
} from "./schemas.ts";
import { type WorkspaceScope, workspaceScope } from "./scope.ts";
import { createThinkStreamFilter, generateStructuredObject, stripThinkTags } from "./structured.ts";
import {
  buildReadTools,
  buildStagingTool,
  type ClarificationAnswer,
  type ClarificationRequest,
  commitStagedPlan,
  detectPromptLanguage,
  formatPreviewTime,
  formatStagedPlanPreview,
  hasStagedMutations,
  isSimpleSmartAutoCommit,
  mergeStagedPlans,
  type PlanReviewDecision,
  type PromptLanguage,
  type StagedWritePlan,
  saveStagedPlanToInbox,
} from "./tools.ts";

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
}

export interface NaturalLanguageCliResult {
  text: string;
  route: ResolvedAiRoute;
  writeEffects: string[];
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

function buildGroomingRules(lang: PromptLanguage): string {
  if (lang === "zh") {
    return [
      "任务专业化整理（严格忠实于用户陈述的事实，严禁编造未提及的技术细节或多余卡片）：",
      "- **卡片粒度（最高优先级规则）：默认 1 件事 / 1 个目标 / 1 个交付物 = 1 张看板卡片。** 该事件所属的全部准备步骤、材料制作、审阅跟进与收尾动作，一律放进**同一张卡片的 `checklist`**（已完成的步骤设为 `{ title: '...', done: true }`，未完成的设为 `{ title: '...', done: false }`），**严禁拆成多张散落的看板卡片**！",
      "- 如果该卡片目前在等待他人确认/审核（如等老师看 slides），直接在这**同一张卡片**上设置 `status: 'waiting'` + `blocker_note`（不要另建一张「等待…」卡片）。",
      "- **仅在以下两种情况才创建多张卡片**：(1) 用户明确提到彼此**完全独立**的多个事件/任务（如「周三交电费，下个月1号交房租」或「明天跟张老师开会，晚上买猫粮，后天审 PR」）；(2) 用户**明确要求**单独建卡追踪某个前置任务（如「单独建一张调研卡」「分开记两个任务」）。",
      "- 示例：「下周二下午 ZTE 验收，slides 已准备好待老师审核，还需写项目介绍」→ **只建 1 张卡** `ZTE 第一期验收`（kind: 'meet'，scheduled_at: '2026-12-22'（只写日期，绝不编造时刻！），status: 'waiting'，blocker_note: '等待老师审核验收 slides'，notes: '下午，具体时段待定'，checklist: [{ title: '准备验收 slides', done: true }, { title: '跟进老师审核验收 slides', done: false }, { title: '准备项目介绍材料', done: false }]）。",
      "- **时间规则**：用户未确定具体钟点（如「不确定时间」「时间待定」「下午」未说几点）时，只传**日期字符串**（如 `'2026-12-22'`），**严禁编造 `'14:00'` 或 `'09:00'` 等时刻**，并在 `notes` 注明「具体时段待定」。会议/日程时间放入 `scheduled_at`；**不要**把同一天复制填进 `due_at`（只有存在独立截止日期时才填 `due_at`）。",
      "- 将口语化表述整理为简洁、专业、可直接执行的动宾或名词短语标题（去掉「我要」「顺便」「一下」「目前还不知道」等口语词，保留关键名词和专有名词）。前置依赖（仅当确实是多张独立卡片时）使用 `blocked_by_refs`；按紧迫度设置合理优先级（如 3 天内临近会议/截止设 `high`）。",
      "- 宽泛任务（调研、准备、实验等）可附 2-3 条简短、有依据、非臆造的 checklist 步骤；严禁虚构用户未提及的框架、构建或交付物。",
      "- 所有标题、备注、清单、说明、反问原因与问题、以及回答均必须使用自然简洁的中文；提及领域请用「科研 / 开源 / 生活」，不要暴露 research / oss / life 等内部键名。",
    ].join("\n");
  }
  return [
    "Task grooming (stay 100% faithful to stated facts — NEVER invent unmentioned technical specifics or extra cards):",
    "- **Card granularity (#1 rule): DEFAULT is 1 event / 1 goal / 1 deliverable = 1 single Board card.** Put all preparation steps, materials, review follow-ups, and sub-steps for that same event inside **that single card's `checklist`** (mark already-finished items as `{ title: '...', done: true }`, remaining items as `{ title: '...', done: false }`). Do NOT split one event into multiple scattered Board cards!",
    "- If that card is currently waiting on someone (e.g., advisor reviewing slides), reflect it on the **same card** via `status: 'waiting'` + `blocker_note` — never create a separate 'Wait for...' card.",
    "- **ONLY create multiple cards** when (1) the user mentions **genuinely independent** events/tasks (e.g., 'pay electric bill Wednesday, pay rent on the 1st'), OR (2) the user **explicitly asks** to track a prerequisite as its own separate card (e.g., 'make a separate research card').",
    "- Example: 'ZTE phase-1 review next Tuesday afternoon, slides ready and awaiting advisor review, still need project intro' -> **1 single card** `ZTE phase-1 review` (kind: 'meet', scheduled_at: '2026-12-22' (date-only — never invent a clock time!), status: 'waiting', blocker_note: 'Waiting for advisor to review slides', notes: 'Afternoon, exact time TBD', checklist: [{ title: 'Prepare review slides', done: true }, { title: 'Follow up on advisor slide review', done: false }, { title: 'Prepare project intro material', done: false }]).",
    "- **Time rules**: When the exact clock time is unspecified or uncertain ('afternoon', 'time TBD'), pass **date-only** (e.g., `'2026-12-22'`) — NEVER fabricate `'14:00'` or `'09:00'` — and note `'time TBD'` in `notes`. Put meeting/event dates in `scheduled_at`; do NOT copy the same date into `due_at` unless there is a distinct deadline.",
    "- Turn casual colloquial phrasing into crisp, professional, action-oriented noun/verb-object titles (strip filler like 'I need to', 'just', 'maybe'; preserve key names and terms accurately). Only use `blocked_by_refs` when two genuinely separate cards have a dependency. Assign realistic priority (e.g., `high` for imminent <3d deadlines/meetings).",
    "- For broad tasks (research, preparation, experiments), optionally include 2-3 brief, grounded, non-speculative checklist steps; never hallucinate unmentioned frameworks, builds, or deliverables.",
    "- CRITICAL: Write ALL titles, notes, checklists, explanations, clarification reasons/questions, and answers strictly in English (even if existing workspace tasks are in another language).",
  ].join("\n");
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
  const { spec: intakeSpec } = loadIntakeSpec(options.intakeSpecFile, options.env);

  const readTools = buildReadTools(db, config, now, scope);
  const writeMode = options.writeMode ?? config.ai.cli_write_mode;
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const canClarify = !options.readOnly && isTTY && Boolean(options.askUser);

  const modeNote = options.readOnly
    ? "You are in READ-ONLY mode (`slt ask`). Answer strictly using the workspace snapshot and read tools. Do not claim to have modified any tasks. In Q&A or help replies, conclude cleanly without tacking on a conversational follow-up offer like '需要我帮你排一下顺序吗？' or 'Would you like me to...?'."
    : [
        "For ANY brand-new capture or planning request, call `submit_intake` with NO preamble prose (NEVER call `propose_changes` directly for brand-new captures). For updating existing `#seq_id` tasks, call `propose_changes` (`update_tasks`) directly in ONE batch with NO preamble prose.",
        canClarify
          ? "Clarification decision: For brand-new captures, `submit_intake` lets the deterministic slot engine ask any missing questions from `intake.yaml` — just report every slot honestly as `known`, `tbd`, or `missing`. For updating existing `#seq_id` tasks, call `ask_user` if the target `#seq_id` or update value is ambiguous. Never output raw prose questions without `submit_intake` or `ask_user`."
          : "Do NOT ask follow-up questions or tell the user to reply — this is a non-interactive one-shot command.",
        buildIntakeSchemaPrompt(intakeSpec, lang),
        "Keep `propose_changes.note` / `submit_intake.note` ultra-short (at most 1 short sentence, only when genuinely helpful; omit when obvious).",
        "NEVER mention internal field, tool, or schema names (`blocked_by_refs`, `propose_changes`, `submit_intake`, `ask_user`, `scheduled_at`, `due_at`, `backlog`, `in_progress`, `target_project_ref`, `notes`) in `note`, `notes`, `ask_user` questions, or user-facing answers. Speak plain, natural everyday language.",
        "When updating a previously TBD meeting time to a specific time, remove stale '具体时段待定' / 'time TBD' wording from `notes` if present.",
        "Do NOT invent new projects unless explicitly requested or clearly launching a multi-stage initiative.",
        "Do NOT split a single event/goal into multiple scattered cards — keep its prep, review, and follow-up steps inside ONE card's `checklist` (mark completed ones `done: true`), and put waiting state on that same card.",
        "AI never deletes data directly for safety; if a user asks how to remove/undo items, tell them they can run `slt undo` for recent changes or archive/remove items in the interactive board (`slt`). Never tell beginners 'this tool has no delete feature'.",
        "In Q&A or help replies, conclude cleanly without tacking on a conversational follow-up offer like '需要我帮你排一下顺序吗？' or 'Would you like me to...?'."
      ].join("\n");

  const system = [
    "You are slatui's concise terminal assistant for multi-area personal work (research, OSS, life).",
    "This is a terminal task helper, NOT a rambling chatbot:",
    "- NEVER narrate tool calls (e.g. '我先查一下工作区…', 'Let me check…').",
    "- Check the `Active Tasks` and `Projects` snapshot below first to avoid unnecessary read-tool calls.",
    modeNote,
    "Answer board questions from tool results. Use get_workspace_overview for counts, query_tasks filters for lists, query_agenda for appointments, and get_task_detail only for specific missing details. Check totals before assuming a page is complete.",
    "A card number (卡号) means #seq_id. For a schedule (日程), filter event_type=scheduled. Filter 高优先级 / 优先级高 by priority=high only. For the highest priority (优先级最高) sort by priority instead. For recommendations use status, blockers and dates. Label guesses about feasibility or effort.",
    "Task totals exclude the Inbox. You cannot check the Inbox here. If a keyword search and a broader search both miss, say no matching card was found in the visible scope.",
    buildGroomingRules(lang),
    "Always cite #seq_id when mentioning existing tasks.",
    "",
    "Workspace snapshot:",
    skeleton,
  ].join("\n");

  const runTurn = async (
    messages: ModelMessage[],
    allowClarification: boolean,
  ): Promise<{
    text: string;
    stagedPlan: StagedWritePlan | null;
    stagedIntake: IntakeState | null;
    clarification: ClarificationRequest | null;
  }> => {
    const turnStartedAt = Date.now();
    let stagedPlan: StagedWritePlan | null = null;
    let stagedIntake: IntakeState | null = null;
    let pendingClarification: ClarificationRequest | null = null;
    const tools = options.readOnly
      ? readTools
      : {
          ...readTools,
          ...buildStagingTool(db, config, {
            now,
            scope,
            allowClarification,
            onStagePlan: (plan) => {
              stagedPlan = mergeStagedPlans(stagedPlan, plan);
            },
            onSubmitIntake: (intake) => {
              stagedIntake = intake;
            },
            onAskUser: (req) => {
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
      prepareStep: ({ stepNumber, steps, messages: stepMessages }) =>
        stepNumber >= config.ai.max_tool_steps ||
        steps.reduce((n, step) => n + step.toolCalls.length, 0) >= 12
          ? {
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
            }
          : {},
      stopWhen: [
        stepCountIs(config.ai.max_tool_steps + 1),
        () =>
          hasStagedMutations(stagedPlan) || stagedIntake !== null || pendingClarification !== null,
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
    const filter = createThinkStreamFilter((visible) => {
      if (!visible) return;
      if (needsStepSeparator) {
        if (!visible.startsWith("\n")) {
          options.onTextDelta?.("\n");
        }
        needsStepSeparator = false;
      }
      emittedInStep = true;
      options.onTextDelta?.(visible);
    });

    try {
      for await (const part of stream.fullStream) {
        if (part.type === "finish-step") {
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
    } catch (error) {
      throw new Error(formatStreamError(error));
    }

    const kind: "plan" | "clarify" | "text" =
      hasStagedMutations(stagedPlan) || stagedIntake !== null
        ? "plan"
        : pendingClarification !== null
          ? "clarify"
          : "text";
    options.onTurnComplete?.({ elapsedMs: Date.now() - turnStartedAt, kind });

    return {
      text: stripThinkTags(rawText),
      stagedPlan,
      stagedIntake,
      clarification: pendingClarification,
    };
  };

  const history: ModelMessage[] = [{ role: "user", content: trimmed }];
  let clarificationRounds = 0;
  let lastResult = await runTurn(history, canClarify);
  let activePlan = lastResult.stagedPlan;
  let currentIntake: IntakeState | null = lastResult.stagedIntake;
  const writeEffects: string[] = [];
  let undoableCount = 0;
  let savedToInbox = false;
  let cancelled = false;

  if (!options.readOnly && currentIntake) {
    const askedSlotKeys = new Set<string>();
    for (let round = 0; round <= intakeSpec.max_clarify_rounds; round += 1) {
      const evaluation = evaluateIntakeState(
        currentIntake,
        intakeSpec,
        config,
        lang,
        round,
        askedSlotKeys,
      );

      if (
        evaluation.ready ||
        !isTTY ||
        !options.askUser ||
        round === intakeSpec.max_clarify_rounds
      ) {
        if (!evaluation.ready) {
          currentIntake = resolveSkippedIntakeState(currentIntake, intakeSpec, config);
        }
        activePlan = compileIntakeToStagedPlan(currentIntake, intakeSpec, db, config, now, lang);
        break;
      }

      for (const q of evaluation.questions) {
        askedSlotKeys.add(q.slotKey);
      }
      const reply = await options.askUser({
        reason: evaluation.capturedSummary,
        questions: evaluation.questions.map((q) => q.text),
        items: buildClarificationItems(evaluation.questions, config, now, lang),
      });
      if (reply.action === "cancel") {
        cancelled = true;
        break;
      }
      if (reply.action === "skip") {
        currentIntake = resolveSkippedIntakeState(currentIntake, intakeSpec, config);
        activePlan = compileIntakeToStagedPlan(currentIntake, intakeSpec, db, config, now, lang);
        break;
      }

      if (reply.deterministicOnly && reply.slotAnswers) {
        currentIntake = applyDeterministicSlotAnswers(currentIntake, reply.slotAnswers, intakeSpec);
        continue;
      }

      options.onClarifyResume?.(false);
      const mergeStart = Date.now();
      currentIntake = await mergeIntakeReply({
        model,
        currentIntake,
        askedQuestions: evaluation.questions.map((q) => q.text),
        userReply: reply.text,
        spec: intakeSpec,
        config,
        now,
        lang,
        skeleton,
        temperature: route.profile.temperature,
        timeoutMs: config.ai.timeout_ms,
        abortSignal: options.abortSignal,
      });
      options.onTurnComplete?.({ elapsedMs: Date.now() - mergeStart, kind: "plan" });
    }
  } else {
    while (
      canClarify &&
      !hasStagedMutations(activePlan) &&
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
            "User skipped clarification. Proceed immediately with the best minimal, faithful plan using available information via propose_changes (do not ask again).",
        });
        options.onClarifyResume?.(true);
        lastResult = await runTurn(history, false);
      } else {
        const stillAllow = clarificationRounds < MAX_CLARIFICATION_ROUNDS;
        history.push({
          role: "user",
          content: stillAllow
            ? `User clarification: ${reply.text}\nNow call propose_changes with the complete structured plan (or ask_user only if a critical ambiguity still remains).`
            : `User clarification: ${reply.text}\nNow call propose_changes with the complete structured plan (do not ask again).`,
        });
        options.onClarifyResume?.(false);
        lastResult = await runTurn(history, stillAllow);
      }
      activePlan = lastResult.stagedPlan;
    }
  }

  const recordOutcome = (outcome: {
    effects: string[];
    undoableCount: number;
    savedToInbox: boolean;
  }) => {
    writeEffects.push(...outcome.effects);
    undoableCount += outcome.undoableCount;
    if (outcome.savedToInbox) savedToInbox = true;
  };

  if (!cancelled && !options.readOnly && hasStagedMutations(activePlan) && activePlan) {
    if (!isTTY || writeMode === "inbox") {
      recordOutcome(
        saveStagedPlanToInbox(db, config, activePlan, {
          routeUsed: route.trust,
          modelUsed: route.profile.model,
          rawInput: trimmed,
          lang,
        }),
      );
    } else if (writeMode === "smart" && isSimpleSmartAutoCommit(activePlan)) {
      recordOutcome(commitStagedPlan(db, config, activePlan, now, lang));
    } else if (!options.reviewPlan) {
      recordOutcome(
        saveStagedPlanToInbox(db, config, activePlan, {
          routeUsed: route.trust,
          modelUsed: route.profile.model,
          rawInput: trimmed,
          lang,
        }),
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
          recordOutcome(commitStagedPlan(db, config, activePlan, now, lang));
          break;
        }
        if (decision.action === "inbox") {
          const planToSave = decision.plan ?? activePlan;
          if (!hasStagedMutations(planToSave)) {
            cancelled = true;
            break;
          }
          activePlan = planToSave;
          recordOutcome(
            saveStagedPlanToInbox(db, config, activePlan, {
              routeUsed: route.trust,
              modelUsed: route.profile.model,
              rawInput: trimmed,
              lang,
            }),
          );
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

        if (currentIntake) {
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
            temperature: route.profile.temperature,
            timeoutMs: config.ai.timeout_ms,
            abortSignal: options.abortSignal,
          });
          options.onTurnComplete?.({ elapsedMs: Date.now() - reviseStart, kind: "plan" });
          activePlan = compileIntakeToStagedPlan(currentIntake, intakeSpec, db, config, now, lang);
        } else {
          history.push({ role: "assistant", content: summarizePlanForAssistant(activePlan) });
          history.push({
            role: "user",
            content: `Revise the plan based on feedback: ${decision.feedback}. Call propose_changes with the complete updated plan.`,
          });
          options.onReviseStart?.(round + 1);
          lastResult = await runTurn(history, false);
          activePlan = lastResult.stagedPlan;
        }
      }
    }
  }

  return {
    text: lastResult.text,
    route,
    writeEffects,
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
    "You convert unstructured notes, emails, or messages into structured slatui tasks, optional project creation, and optional hard milestones.",
    "Reuse an existing project slug in `target_project_ref` (e.g. `@cvpr-paper`) whenever applicable instead of inventing a new project.",
    "Only fill `create_project` if the text clearly starts a brand-new multi-stage project not listed below.",
    "Default to 1 event / 1 goal = 1 card with its preparation/review steps inside `checklist` (mark completed ones `done: true`).",
    "Convert relative dates using the current local time shown below.",
    buildGroomingRules(lang),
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
    "You are a concise daily planner. Pick at most 3 `top_focus` tasks for today (each with `seq_id`, `reason`, and concrete `next_action`), and add up to 5 deadline/stale-waiting/conflict items in `warnings` (each with `severity`, `area_key`, `message`, optional `seq_id`).",
    "Always reference existing task `seq_id` integers from the workspace data below. Do not invent seq_ids.",
    "Write `reason`, `next_action`, and `warnings[].message` in the SAME primary language as the user's tasks (e.g. Simplified Chinese if tasks are mostly Chinese).",
    "NEVER start `warnings[].message` with `#seq_id` because the UI already displays `#seq_id` beside the message.",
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
    onError: () => {
      // readReply consumes error events.
    },
  });
  return { text: await readReply(stream.stream, options.onTextDelta), route };
}
