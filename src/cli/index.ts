#!/usr/bin/env bun
import pkg from "../../package.json";
import { loadConfig } from "../config/loader.ts";
import { getDataVersion, getSchemaVersion, openDatabase } from "../core/db.ts";

const HELP_TEXT = `slatui (slt) v${pkg.version} — Board-first TUI task kanban & conference radar

Usage:
  slt                 Launch interactive TUI (Board-first)
  slt doctor          Verify paths, config, and SQLite WAL database health
  slt --version, -v   Show version
  slt --help, -h      Show this help message

Planned subcommands (Phase 1–4):
  add, ls, show, mv, done, sync, conf, notify, waybar, report, export, ingest, triage, init-desktop
`;

function runDoctor(): void {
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
    console.log(`privacy route:  ${config.ai.default_privacy}`);
  } finally {
    db.close();
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const [command] = argv;

  if (!command) {
    // Strictly lazy-load OpenTUI only when launching the interactive TUI.
    const { launchTui } = await import("../tui/index.tsx");
    await launchTui();
    return;
  }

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
      runDoctor();
      return;

    default:
      console.error(`Unknown command: ${command}\n`);
      console.error(HELP_TEXT.trimEnd());
      process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
