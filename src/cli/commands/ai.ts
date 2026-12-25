import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { probeAiProfiles, type ResolvedAiRoute } from "../../ai/router.ts";
import type { ExplicitRouteChoice } from "../../ai/schemas.ts";
import {
  type ClarificationAnswer,
  type ClarificationRequest,
  detectPromptLanguage,
  type PlanReviewDecision,
  type PromptLanguage,
  type StagedWritePlan,
} from "../../ai/tools.ts";
import { runDailyTriage, runIngest, runNaturalLanguageCli } from "../../ai/workflows.ts";
import { loadConfig } from "../../config/loader.ts";
import type { CliWriteMode, SlatuiConfig } from "../../config/schema.ts";
import { openDatabase } from "../../core/db.ts";
import type { InboxSource } from "../../core/repos/inbox.ts";
import { defaultNotifySendDispatcher } from "../../integrations/notify.ts";
import {
  isInteractiveTty,
  runInteractiveClarification,
  runInteractiveReviewPlan,
  type TtyReadable,
  type TtyWritable,
} from "../interactive.ts";

function parseExplicitRoute(raw?: string): ExplicitRouteChoice | undefined {
  if (!raw?.trim()) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "local" || lower === "cloud") return lower;
  throw new Error(`Invalid --route "${raw}". Expected "local" or "cloud".`);
}

function parseWriteMode(raw?: string): CliWriteMode | undefined {
  if (!raw?.trim()) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "smart" || lower === "confirm" || lower === "inbox") return lower;
  throw new Error(`Invalid --mode "${raw}". Expected "smart", "confirm", or "inbox".`);
}

function parseInboxSource(raw?: string): InboxSource {
  if (!raw?.trim()) return "pipe";
  const lower = raw.trim().toLowerCase();
  if (lower === "pipe" || lower === "clipboard" || lower === "manual") return lower;
  throw new Error(`Invalid --source "${raw}". Expected "pipe", "clipboard", or "manual".`);
}

function createLineReader(
  rl: ReturnType<typeof createInterface>,
  outputStream: NodeJS.WritableStream,
): { ask: (prompt: string) => Promise<string | null> } {
  const queue: string[] = [];
  let waiter: ((line: string | null) => void) | null = null;
  let closed = false;

  rl.on("line", (line) => {
    if (closed) return;
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(line);
      return;
    }
    queue.push(line);
  });

  rl.once("close", () => {
    closed = true;
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(queue.length > 0 ? (queue.shift() ?? null) : null);
    }
  });

  rl.once("SIGINT", () => {
    closed = true;
    queue.length = 0;
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(null);
    }
  });

  return {
    ask(prompt: string): Promise<string | null> {
      if (queue.length > 0) {
        outputStream.write(prompt);
        return Promise.resolve(queue.shift() ?? null);
      }
      if (closed) {
        return Promise.resolve(null);
      }
      outputStream.write(prompt);
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
  };
}

export async function promptClarification(
  request: ClarificationRequest,
  lang: PromptLanguage = "en",
  io: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
  } = {},
): Promise<ClarificationAnswer> {
  const inputStream = (io.input ?? process.stdin) as TtyReadable;
  const outputStream = (io.output ?? process.stderr) as TtyWritable;

  const hasQuickPick = Boolean(
    request.items?.some((item) => item.options && item.options.length > 0),
  );
  if (hasQuickPick && isInteractiveTty(inputStream, outputStream)) {
    return runInteractiveClarification(request, lang, {
      input: inputStream,
      output: outputStream,
    });
  }

  const rl = createInterface({
    input: inputStream,
    output: outputStream,
  });
  const reader = createLineReader(rl, outputStream);
  try {
    outputStream.write("\n");
    if (request.reason?.trim()) {
      outputStream.write(`${request.reason.trim()}\n`);
    }
    request.questions.forEach((q, idx) => {
      outputStream.write(`  ${idx + 1}. ${q}\n`);
    });
    const hint =
      lang === "zh"
        ? "补充回答（直接回车跳过并出方案 / q 取消）"
        : "Your reply (Enter to skip & draft plan / q to cancel)";
    outputStream.write(`${hint}\n`);
    const answer = await reader.ask("> ");
    if (answer === null) return { action: "cancel" };
    const trimmed = answer.trim();
    if (!trimmed) return { action: "skip" };
    const lower = trimmed.toLowerCase();
    if (lower === "q" || lower === "quit" || lower === "cancel" || lower === "取消") {
      return { action: "cancel" };
    }
    return { action: "answer", text: trimmed };
  } catch (error) {
    if (error instanceof Error) {
      const code = (error as { code?: unknown }).code;
      if (
        error.name === "AbortError" ||
        code === "ABORT_ERR" ||
        code === "ERR_USE_AFTER_CLOSE" ||
        /readline was closed/i.test(error.message)
      ) {
        return { action: "cancel" };
      }
    }
    throw error;
  } finally {
    rl.close();
  }
}

export async function promptReviewPlan(
  plan: StagedWritePlan,
  previewText: string,
  io: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    lang?: PromptLanguage;
    config?: SlatuiConfig;
    now?: Date;
  } = {},
): Promise<PlanReviewDecision> {
  const lang = io.lang ?? "en";
  const isZh = lang === "zh";
  const inputStream = (io.input ?? process.stdin) as TtyReadable;
  const outputStream = (io.output ?? process.stderr) as TtyWritable;

  if (io.config && isInteractiveTty(inputStream, outputStream)) {
    return runInteractiveReviewPlan(plan, io.config, {
      input: inputStream,
      output: outputStream,
      now: io.now,
      lang,
    });
  }

  const rl = createInterface({
    input: inputStream,
    output: outputStream,
  });
  const reader = createLineReader(rl, outputStream);
  try {
    outputStream.write(`\n${previewText}\n\n`);
    const reviewHint = isZh
      ? "[回车/y] 确认  [i] 存收件箱  [n] 取消  （或直接输入修改意见）"
      : "[Enter/y] Confirm  [i] Inbox  [n] Cancel  (or type feedback to revise)";
    outputStream.write(`${reviewHint}\n`);
    while (true) {
      const answer = await reader.ask("> ");
      if (answer === null) return { action: "no" };
      const raw = answer.trim();
      const lower = raw.toLowerCase();
      if (
        lower === "" ||
        lower === "y" ||
        lower === "yes" ||
        lower === "ok" ||
        raw === "确认" ||
        raw === "好" ||
        raw === "好的" ||
        raw === "可以" ||
        raw === "确定"
      ) {
        return { action: "yes" };
      }
      if (lower === "i" || lower === "inbox" || raw === "收件箱") {
        return { action: "inbox" };
      }
      if (
        lower === "n" ||
        lower === "no" ||
        lower === "q" ||
        lower === "quit" ||
        lower === "cancel" ||
        raw === "取消" ||
        raw === "算了" ||
        raw === "不用"
      ) {
        return { action: "no" };
      }

      const inlineRevise = /^(?:r|revise)\s+(.+)$/i.exec(raw);
      if (inlineRevise?.[1]?.trim()) {
        return { action: "revise", feedback: inlineRevise[1].trim() };
      }

      if (lower === "r" || lower === "revise" || raw === "改" || raw === "修改") {
        outputStream.write(isZh ? "补充或修改意见\n" : "Revise feedback\n");
        const feedback = await reader.ask("> ");
        if (feedback === null) return { action: "no" };
        if (!feedback.trim()) continue;
        return { action: "revise", feedback: feedback.trim() };
      }

      const isSingleAscii = raw.length === 1 && /^[\x20-\x7e]$/.test(raw);
      if (!isSingleAscii) {
        return { action: "revise", feedback: raw };
      }

      outputStream.write(
        isZh
          ? "请输入 y（确认）、i（存收件箱）、n（取消），或直接输入修改意见。\n"
          : "Enter y (confirm), i (inbox), n (cancel), or type feedback to revise.\n",
      );
    }
  } catch (error) {
    if (error instanceof Error) {
      const code = (error as { code?: unknown }).code;
      if (
        error.name === "AbortError" ||
        code === "ABORT_ERR" ||
        code === "ERR_USE_AFTER_CLOSE" ||
        /readline was closed/i.test(error.message)
      ) {
        return { action: "no" };
      }
    }
    throw error;
  } finally {
    rl.close();
  }
}

async function readPipedStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function createThinkingIndicator(lang: PromptLanguage): {
  onStartRoute: (route: ResolvedAiRoute) => void;
  onTextDelta: (delta: string) => void;
  finish: () => void;
} {
  let announced = false;
  let emittedText = false;
  return {
    onStartRoute(route) {
      announced = true;
      const label = lang === "zh" ? "思考中..." : "Thinking...";
      process.stderr.write(`[${route.profileName} · ${route.trust}] ${label}\n`);
    },
    onTextDelta(delta) {
      if (!emittedText) {
        emittedText = true;
      }
      process.stdout.write(delta);
    },
    finish() {
      if (emittedText) {
        process.stdout.write("\n");
      } else if (announced) {
        process.stderr.write("\n");
      }
    },
  };
}

async function executeNaturalLanguage(
  prompt: string,
  options: {
    readOnly: boolean;
    areaKey?: string;
    explicitRoute?: ExplicitRouteChoice;
    explicitProfile?: string;
    writeMode?: CliWriteMode;
  },
): Promise<void> {
  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });
  const lang = detectPromptLanguage(prompt);
  const isZh = lang === "zh";
  const indicator = createThinkingIndicator(lang);
  const controller = new AbortController();

  const onSigInt = () => {
    controller.abort();
  };
  process.once("SIGINT", onSigInt);

  try {
    let activeRoute: ResolvedAiRoute | null = null;
    const result = await runNaturalLanguageCli(db, config, prompt, {
      readOnly: options.readOnly,
      enableTerminalResults: true,
      areaKey: options.areaKey,
      explicitRoute: options.explicitRoute,
      explicitProfile: options.explicitProfile,
      writeMode: options.writeMode,
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      lang,
      intakeSpecFile: paths.intakeSpecFile,
      askUser: (req) => promptClarification(req, lang),
      onClarifyResume: () => {
        const msg = isZh ? "正在整理方案..." : "Drafting plan...";
        if (activeRoute) {
          process.stderr.write(`[${activeRoute.profileName} · ${activeRoute.trust}] ${msg}\n`);
        } else {
          process.stderr.write(`${msg}\n`);
        }
      },
      onTurnComplete: (info) => {
        if (info.kind === "plan" || info.kind === "clarify") {
          const secs = (info.elapsedMs / 1000).toFixed(1);
          const msg = isZh ? `完成 (${secs}s)` : `Done (${secs}s)`;
          if (activeRoute) {
            process.stderr.write(`[${activeRoute.profileName} · ${activeRoute.trust}] ${msg}\n`);
          } else {
            process.stderr.write(`${msg}\n`);
          }
        }
      },
      reviewPlan: (plan, preview) =>
        promptReviewPlan(plan, preview, { lang, config, now: new Date() }),
      onToolCall:
        process.env.SLATUI_TRACE_TOOLS === "1"
          ? (name) => process.stderr.write(`[tool] ${name}\n`)
          : undefined,
      abortSignal: controller.signal,
      onStartRoute: (route) => {
        activeRoute = route;
        indicator.onStartRoute(route);
      },
      onReviseStart: () => {
        const msg = isZh ? "正在调整方案..." : "Revising plan...";
        if (activeRoute) {
          process.stderr.write(`[${activeRoute.profileName} · ${activeRoute.trust}] ${msg}\n`);
        } else {
          process.stderr.write(`${msg}\n`);
        }
      },
      onTextDelta: indicator.onTextDelta,
    });
    indicator.finish();
    if (result.cancelled) {
      process.stderr.write(
        isZh ? "已取消，未写入任何改动。\n" : "Cancelled — no changes written.\n",
      );
    } else if (result.writeEffects.length > 0) {
      for (const eff of result.writeEffects) {
        process.stderr.write(`• ${eff}\n`);
      }
      if (!result.savedToInbox && result.undoableCount === 1) {
        process.stderr.write(
          isZh ? "提示：如需撤销，运行 `slt undo`\n" : "Tip: run `slt undo` to revert.\n",
        );
      } else if (!result.savedToInbox && result.undoableCount > 1) {
        process.stderr.write(
          isZh
            ? `提示：刚写入 ${result.undoableCount} 项，可用 \`slt undo\` 逐步撤销。\n`
            : `Tip: ${result.undoableCount} items written; run \`slt undo\` to step back.\n`,
        );
      }
    }
  } catch (error) {
    indicator.finish();
    throw error;
  } finally {
    process.removeListener("SIGINT", onSigInt);
    db.close();
  }
}

export async function runAskCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      area: { type: "string", short: "a" },
      route: { type: "string" },
      profile: { type: "string" },
    },
  });

  const prompt = positionals.join(" ").trim();
  if (!prompt) {
    throw new Error('Usage: slt ask "<question>" [--area <key>] [--route local|cloud]');
  }

  await executeNaturalLanguage(prompt, {
    readOnly: true,
    areaKey: values.area,
    explicitRoute: parseExplicitRoute(values.route),
    explicitProfile: values.profile,
  });
}

export async function runDoCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      area: { type: "string", short: "a" },
      route: { type: "string" },
      profile: { type: "string" },
      mode: { type: "string" },
    },
  });

  const prompt = positionals.join(" ").trim();
  if (!prompt) {
    throw new Error(
      'Usage: slt do "<instruction>" [--area <key>] [--route local|cloud] [--mode smart|confirm|inbox]',
    );
  }

  await executeNaturalLanguage(prompt, {
    readOnly: false,
    areaKey: values.area,
    explicitRoute: parseExplicitRoute(values.route),
    explicitProfile: values.profile,
    writeMode: parseWriteMode(values.mode),
  });
}

export async function runFreeTextAiCommand(
  argv: string[],
  explicitProfile?: string,
): Promise<void> {
  const prompt = argv.join(" ").trim();
  if (!prompt) {
    throw new Error("Prompt cannot be empty.");
  }
  await executeNaturalLanguage(prompt, {
    readOnly: false,
    explicitProfile,
  });
}

export async function runIngestCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      notify: { type: "boolean", default: false },
      area: { type: "string", short: "a" },
      route: { type: "string" },
      profile: { type: "string" },
      source: { type: "string", default: "pipe" },
      json: { type: "boolean", default: false },
    },
  });

  const argText = positionals.join(" ").trim();
  const rawText = argText || (await readPipedStdin());
  if (!rawText) {
    throw new Error(
      'No input provided. Pipe text into `slt ingest` or pass text: `slt ingest "..."`.',
    );
  }

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const result = await runIngest(db, config, rawText, {
      areaKey: values.area,
      explicitRoute: parseExplicitRoute(values.route),
      explicitProfile: values.profile,
      source: parseInboxSource(values.source),
    });

    if (values.notify) {
      const summary = result.fellBackToUnparsed
        ? "slatui: saved raw draft (unparsed)"
        : `slatui: ingested draft (${result.draft.area_key ?? "inbox"})`;
      const body = result.fellBackToUnparsed
        ? (result.error ?? "AI unavailable — raw text saved safely in Inbox.")
        : `${result.draft.raw_text.slice(0, 100)}`;
      defaultNotifySendDispatcher({
        target_type: "conf_change",
        target_id: result.draft.id,
        trigger_window: "ingest",
        urgency: result.fellBackToUnparsed ? "critical" : "normal",
        summary,
        body,
        area_key: result.draft.area_key,
      });
    }

    if (values.json) {
      console.log(
        JSON.stringify(
          {
            id: result.draft.id,
            status: result.draft.status,
            parse_state: result.draft.parse_state,
            area_key: result.draft.area_key,
            route_used: result.draft.route_used,
            model_used: result.draft.model_used,
            fell_back_to_unparsed: result.fellBackToUnparsed,
            error: result.error,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (result.fellBackToUnparsed) {
      console.log(
        `Saved unparsed draft ${result.draft.id.slice(0, 8)} (${result.draft.route_used}) — ${result.error}`,
      );
    } else {
      console.log(
        `Ingested draft ${result.draft.id.slice(0, 8)} [${result.draft.route_used}/${result.draft.model_used}] → review in [4] Inbox.`,
      );
    }
  } finally {
    db.close();
  }
}

export async function runTriageCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      area: { type: "string", short: "a" },
      refresh: { type: "boolean", default: false },
      route: { type: "string" },
      profile: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const result = await runDailyTriage(db, config, {
      areaKey: values.area,
      refresh: values.refresh,
      explicitRoute: parseExplicitRoute(values.route),
      explicitProfile: values.profile,
    });

    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    const header = result.cached
      ? "Daily Triage (cached)"
      : `Daily Triage [${result.route?.profileName} · ${result.route?.trust}]`;
    console.log(header);
    console.log("");
    console.log("Top Focus:");
    for (const item of result.triage.top_focus) {
      console.log(`  - #${item.seq_id}: ${item.reason} → ${item.next_action}`);
    }
    if (result.triage.warnings.length > 0) {
      console.log("\nWarnings:");
      for (const w of result.triage.warnings) {
        const ref = w.seq_id ? ` #${w.seq_id}` : "";
        const cleanedMessage = w.seq_id
          ? w.message.replace(new RegExp(`^#${w.seq_id}[\\s:：\\-–—]*`), "").trim()
          : w.message;
        console.log(`  - [${w.severity}/${w.area_key}]${ref} ${cleanedMessage}`);
      }
    }
  } finally {
    db.close();
  }
}

export async function runDoctorAi(): Promise<void> {
  const { config } = loadConfig();
  const results = await probeAiProfiles(config);

  console.log("AI Profiles (GET /models probe only — zero inference wake-up):");
  if (results.length === 0) {
    console.log("  (no profiles configured)");
    process.exitCode = 1;
    return;
  }

  let anyFailed = false;
  for (const r of results) {
    if (!r.ok) anyFailed = true;
    const icon = r.ok ? "✓" : "✗";
    const latency = r.latencyMs !== null ? ` (${r.latencyMs}ms)` : "";
    const keyTag = r.hasApiKey ? "key:set" : "key:none";
    console.log(
      `  ${icon} ${r.name} [${r.protocol} · ${r.trust}] model=${r.model} ${keyTag} — ${r.status}${latency}`,
    );
  }

  if (anyFailed) {
    process.exitCode = 1;
  }
}
