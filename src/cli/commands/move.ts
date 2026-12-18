import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { openDatabase } from "../../core/db.ts";
import { moveNodeStatus, resolveNodeRef, undoLastActivity } from "../../core/repos/nodes.ts";
import { parseStatusAlias } from "../parser.ts";

export function runMvCommand(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "wait-note": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  const [ref, statusRaw] = positionals;
  if (!ref || !statusRaw) {
    throw new Error('Usage: slt mv <#id> <status> [--wait-note "..."] [--json]');
  }

  const nextStatus = parseStatusAlias(statusRaw);
  const { paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const node = resolveNodeRef(db, ref);
    if (!node) {
      throw new Error(`Node not found: ${ref}`);
    }

    const result = moveNodeStatus(db, node.id, nextStatus, {
      blocker_note: values["wait-note"],
    });

    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log(`Moved #${result.node.seq_id} ${node.status} -> ${result.node.status}`);
    if (result.node.blocker_note && result.node.status === "waiting") {
      console.log(`  blocker: ${result.node.blocker_note}`);
    }
    if (result.spawnedNode) {
      console.log(
        `  spawned next occurrence: #${result.spawnedNode.seq_id} (${result.spawnedNode.recurrence})`,
      );
    }
  } finally {
    db.close();
  }
}

export function runDoneCommand(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
    },
  });

  const ref = positionals[0];
  if (!ref) {
    throw new Error("Usage: slt done <#id> [--json]");
  }

  const { paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const node = resolveNodeRef(db, ref);
    if (!node) {
      throw new Error(`Node not found: ${ref}`);
    }

    const result = moveNodeStatus(db, node.id, "done");

    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log(`Completed #${result.node.seq_id} ${result.node.title}`);
    if (result.spawnedNode) {
      console.log(
        `  spawned next occurrence: #${result.spawnedNode.seq_id} (${result.spawnedNode.recurrence})`,
      );
    }
  } finally {
    db.close();
  }
}

export function runUndoCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      json: { type: "boolean", default: false },
    },
  });

  const { paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const result = undoLastActivity(db);
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (!result) {
      console.log("Nothing to undo.");
      return;
    }

    console.log(result.message);
  } finally {
    db.close();
  }
}
