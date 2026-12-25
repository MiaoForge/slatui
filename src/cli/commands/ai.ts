import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { probeAiProfiles, type ResolvedAiRoute } from "../../ai/router.ts";
import type { ExplicitRouteChoice } from "../../ai/schemas.ts";
import type { WriteConfirmationDecision } from "../../ai/tools.ts";
import { runDailyTriage, runIngest, runNaturalLanguageCli } from "../../ai/workflows.ts";
import { loadConfig } from "../../config/loader.ts";
import type { CliWriteMode } from "../../config/schema.ts";
import { openDatabase } from "../../core/db.ts";
import type { InboxSource } from "../../core/repos/inbox.ts";
import { defaultNotifySendDispatcher } from "../../integrations/notify.ts";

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

async function promptWriteConfirmation(summary: string): Promise<WriteConfirmationDecision> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await rl.question(`\n${summary}\nProceed? [Y/n/i] `);
    const norm = answer.trim().toLowerCase();
    if (norm === "" || norm === "y" || norm === "yes") return "yes";
    if (norm === "i" || norm === "inbox") return "inbox";
    return "no";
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

function createThinkingIndicator(): {
  onStartRoute: (route: ResolvedAiRoute) => void;
  onTextDelta: (delta: string) => void;
  finish: () => void;
} {
  let announced = false;
  let emittedText = false;
  return {
    onStartRoute(route) {
      announced = true;
      process.stderr.write(`[${route.profileName} · ${route.trust}] Thinking...\n`);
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
  const indicator = createThinkingIndicator();
  const controller = new AbortController();

  const onSigInt = () => {
    controller.abort();
  };
  process.once("SIGINT", onSigInt);

  try {
    const result = await runNaturalLanguageCli(db, config, prompt, {
      readOnly: options.readOnly,
      areaKey: options.areaKey,
      explicitRoute: options.explicitRoute,
      explicitProfile: options.explicitProfile,
      writeMode: options.writeMode,
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      confirmWrite: promptWriteConfirmation,
      onToolCall:
        process.env.SLATUI_TRACE_TOOLS === "1"
          ? (name) => process.stderr.write(`[tool] ${name}\n`)
          : undefined,
      abortSignal: controller.signal,
      onStartRoute: indicator.onStartRoute,
      onTextDelta: indicator.onTextDelta,
    });
    indicator.finish();
    if (result.writeEffects.length > 0) {
      for (const eff of result.writeEffects) {
        process.stderr.write(`• ${eff}\n`);
      }
    }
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
        console.log(`  - [${w.severity}/${w.area_key}]${ref} ${w.message}`);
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
