#!/usr/bin/env bun
import { parseArgs } from "node:util";
import pkg from "../../package.json";
import { loadConfig } from "../config/loader.ts";
import { getDataVersion, getSchemaVersion, openDatabase } from "../core/db.ts";
import { runAddCommand } from "./commands/add.ts";
import { runConfCommand } from "./commands/conf.ts";
import { runConfigCommand } from "./commands/config.ts";
import { runExportCommand } from "./commands/export.ts";
import { runInitDesktopCommand } from "./commands/init-desktop.ts";
import { runLsCommand } from "./commands/ls.ts";
import { runMilestoneCommand } from "./commands/milestone.ts";
import { runDoneCommand, runMvCommand, runUndoCommand } from "./commands/move.ts";
import { runNotifyCommand } from "./commands/notify.ts";
import { runReportCommand } from "./commands/report.ts";
import { runShowCommand } from "./commands/show.ts";
import { runSyncCommand } from "./commands/sync.ts";
import { runWaybarCommand } from "./commands/waybar.ts";
import { suggestReservedCommand } from "./typo.ts";

const HELP_TEXT = `slatui (slt) v${pkg.version} — Board-first TUI task kanban & conference radar

Usage:
  slt                        Launch interactive TUI (Board-first)

Capture and organize
  slt add "<text>" [flags]   Create a task, project, or stage (quick-capture syntax)
  slt ls [flags]             List tasks, projects, or stages
  slt show <#id|slug>        Show full details for a node
  slt card <cmd>             Export/check/apply a card as YAML (export|check|apply)
  slt mv <#id> <status>      Move node status (backlog|wip|waiting|done)
  slt done <#id>             Mark node done (rolls recurring tasks automatically)
  slt undo                   Undo the last reversible action

Deadlines and reminders
  slt sync [--force] [--notify] Sync ccf-ddl and custom conferences
  slt conf <cmd>             Manage conferences (list|watch|unwatch|bind|retarget|changes)
  slt milestone <add|ls>     Manage cross-area hard deadlines & milestones
  slt notify [--dry-run]     Dispatch pending desktop notifications
  slt waybar [--area <keys>] Output Waybar custom module JSON

Reports and setup
  slt report [--ai] [flags]  Generate Markdown/JSON progress report (optional AI polish)
  slt export [flags]         Export full workspace snapshot (md|json)
  slt init-desktop [flags]   Generate systemd/Waybar/Hyprland integration configs
  slt config <cmd>           Manage config.toml and AI profiles (show|path|init|get|set|edit|ai)

AI workflows
  slt ask "<question>"       Read-only natural-language query (zero write tools)
  slt do "<instruction>"     Natural-language action with smart/confirm/inbox write guard
  slt ingest [text] [flags]  Parse clipboard/piped text into Inbox draft (fail-closed)
  slt triage [--refresh]     Generate cached daily top-3 focus & stale-waiting triage
  slt "<natural language>" [--profile <name>]   Free text (private by default)

Diagnostics
  slt doctor [--ai]          Verify paths, config, SQLite WAL health (and AI endpoints)
  slt --version, -v          Show version
  slt --help, -h             Show this help message
`;

const aiOptions = "[--profile <name>] [--route local|cloud]";
const examples: Record<string, string> = {
  add: 'slt add "Write notes !high due:3d"  [--area <key>] [--project <slug>]',
  ls: "slt ls",
  show: "slt show '#1'",
  mv: "slt mv '#1' wip",
  done: "slt done '#1'",
  undo: "slt undo",
  sync: "slt sync --force",
  conf: "slt conf list",
  milestone: "slt milestone ls",
  notify: "slt notify --dry-run",
  waybar: "slt waybar",
  report: "slt report",
  export: "slt export --format json",
  "init-desktop": "slt init-desktop --print",
  config: "slt config path",
  ask: `slt ask "What is due today?"  [--area <key>] ${aiOptions}`,
  do: `slt do "Create a reading task" --mode inbox  [--mode smart|confirm|inbox] [--area <key>] ${aiOptions}`,
  ingest: `slt ingest "Review the draft tomorrow"  [--area <key>] ${aiOptions} [--source <source>] [--json]`,
  triage: `slt triage --refresh  [--refresh] ${aiOptions} [--json]`,
  doctor: "slt doctor",
};
async function runDoctor(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      ai: { type: "boolean", default: false },
    },
  });

  const { config, paths, exists } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });
  try {
    const journalMode = db
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode;")
      .get()?.journal_mode;
    const schemaVersion = getSchemaVersion(db);
    const dataVersion = getDataVersion(db);

    console.log(`slatui v${pkg.version}`);
    console.log(`config:         ${paths.configFile} (${exists ? "loaded" : "defaults"})`);
    console.log(`custom confs:   ${paths.customConferencesFile}`);
    console.log(`database:       ${paths.dbFile}`);
    console.log(`journal_mode:   ${journalMode}`);
    console.log(`schema_version: v${schemaVersion}`);
    console.log(`data_version:   ${dataVersion}`);
    console.log(`default_area:   ${config.general.default_area}`);
    console.log(`privacy route:  ${config.ai.default_privacy}`);
  } finally {
    db.close();
  }

  if (values.ai) {
    console.log("");
    const { runDoctorAi } = await import("./commands/ai.ts");
    await runDoctorAi();
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const [command, ...rest] = argv;

  if (!command) {
    // Strictly lazy-load OpenTUI only when launching the interactive TUI.
    const { launchTui } = await import("../tui/index.tsx");
    await launchTui();
    return;
  }

  if (
    command === "config" &&
    rest[0] === "ai" &&
    rest[1] === "add" &&
    ["-h", "--help"].includes(rest[2] ?? "")
  ) {
    console.log(
      "slt config ai add <name> --protocol <protocol> --trust <private|cloud> --model <id> [--base-url <url>] [--api-key-env <name>] [--set-default]\nExample: slt config ai add --preset omp-kimi",
    );
    return;
  }
  const topic =
    command === "help" ? rest[0] : rest[0] === "--help" || rest[0] === "-h" ? command : undefined;
  if (topic && Object.hasOwn(examples, topic)) {
    const usage = HELP_TEXT.split("\n").find((line) =>
      line.trimStart().startsWith(`slt ${topic} `),
    );
    const [example, flags] = examples[topic]?.split("  ") ?? [];
    console.log(
      [usage?.trim(), flags && `Options: ${flags}`, `Example: ${example}`]
        .filter(Boolean)
        .join("\n"),
    );
    return;
  }
  try {
    switch (command) {
      case "-h":
      case "--help":
      case "help":
        console.log(HELP_TEXT.trimEnd());
        return;

      case "-v":
      case "--version":
        console.log(`slatui ${pkg.version}`);
        return;

      case "doctor":
        await runDoctor(rest);
        return;

      case "add":
        runAddCommand(rest);
        return;

      case "ls":
      case "list":
        runLsCommand(rest);
        return;

      case "show":
        runShowCommand(rest);
        return;

      case "card": {
        const { runCardCommand } = await import("./commands/card.ts");
        runCardCommand(rest);
        return;
      }

      case "mv":
      case "move":
        runMvCommand(rest);
        return;

      case "done":
        runDoneCommand(rest);
        return;

      case "undo":
        runUndoCommand(rest);
        return;

      case "sync":
        await runSyncCommand(rest);
        return;

      case "conf":
        runConfCommand(rest);
        return;

      case "milestone":
        runMilestoneCommand(rest);
        return;

      case "notify":
        runNotifyCommand(rest);
        return;

      case "waybar":
        runWaybarCommand(rest);
        return;

      case "report":
        await runReportCommand(rest);
        return;

      case "export":
        runExportCommand(rest);
        return;

      case "init-desktop":
        runInitDesktopCommand(rest);
        return;

      case "config":
        await runConfigCommand(rest);
        return;

      case "ask": {
        const { runAskCommand } = await import("./commands/ai.ts");
        await runAskCommand(rest);
        return;
      }

      case "do": {
        const { runDoCommand } = await import("./commands/ai.ts");
        await runDoCommand(rest);
        return;
      }

      case "ingest": {
        const { runIngestCommand } = await import("./commands/ai.ts");
        await runIngestCommand(rest);
        return;
      }

      case "triage": {
        const { runTriageCommand } = await import("./commands/ai.ts");
        await runTriageCommand(rest);
        return;
      }

      default: {
        if (command.startsWith("-")) {
          console.error(`Unknown option: ${command}\n`);
          console.error(HELP_TEXT.trimEnd());
          process.exitCode = 1;
          return;
        }
        // Leave pasted text intact. Only a separate, trailing flag opts into a profile.
        const hasProfile = argv.length >= 3 && argv.at(-2) === "--profile";
        const words = hasProfile ? argv.slice(0, -2) : argv;
        const profile = hasProfile ? argv.at(-1)?.trim() : undefined;
        if ((hasProfile && !profile) || argv.at(-1) === "--profile")
          throw new Error("Expected a profile name after --profile.");
        if (words.length === 1) {
          const suggestion = suggestReservedCommand(command);
          if (suggestion) {
            console.error(`Unknown command: ${command}\nDid you mean \`slt ${suggestion}\`?`);
            process.exitCode = 1;
            return;
          }
        }
        const { runFreeTextAiCommand } = await import("./commands/ai.ts");
        await runFreeTextAiCommand(words, profile);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`error: ${message}`);
    process.exitCode = 1;
  }
}

// Bun can report import.meta.main as false in compiled Windows bundles.
declare const SLATUI_STANDALONE: boolean;
if (import.meta.main || (typeof SLATUI_STANDALONE !== "undefined" && SLATUI_STANDALONE)) {
  await main();
}
