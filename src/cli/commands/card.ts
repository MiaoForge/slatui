import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import {
  applyCardYaml,
  checkCardYaml,
  exportCardYaml,
  parseCardYaml,
} from "../../core/card-yaml.ts";
import { openDatabase } from "../../core/db.ts";

const CARD_HELP = `slt card — Export, validate, and apply a single card as strict YAML

Usage:
  slt card export <#id|slug> [-o <path>]   Export card YAML (stdout by default; refuses overwrite)
  slt card check <file>                    Validate YAML & check conflicts (read-only)
  slt card apply <file>                    Atomically apply edits back to SQLite

Conflict recovery:
  If a card changes in SQLite after export, check/apply abort without modifying
  either SQLite or your file. Export the latest copy to a new path, merge, and re-apply.`;

function formatSummary(res: ReturnType<typeof checkCardYaml>): string {
  const parts: string[] = [];
  if (res.changedFields.length > 0) parts.push(`fields: ${res.changedFields.join(", ")}`);
  if (res.checklistAdded > 0) parts.push(`+${res.checklistAdded} checklist`);
  if (res.checklistUpdated > 0) parts.push(`~${res.checklistUpdated} checklist`);
  if (res.checklistDeleted > 0) parts.push(`-${res.checklistDeleted} checklist`);
  if (res.checklistReordered) parts.push("reordered checklist");
  return parts.join(", ");
}

export function runCardCommand(argv: string[]): void {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    console.log(CARD_HELP);
    return;
  }

  const { paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });
  try {
    switch (sub) {
      case "export": {
        if (rest.includes("-h") || rest.includes("--help")) {
          console.log(
            "Usage: slt card export <#id|slug> [-o <path>]\nExport a card as YAML (prints to stdout by default; refuses to overwrite an existing file).",
          );
          return;
        }
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            output: { type: "string", short: "o" },
          },
        });
        const ref = positionals[0];
        if (!ref?.trim() || positionals.length !== 1) {
          throw new Error("Usage: slt card export <#id|slug> [-o <path>]");
        }
        const { yaml, node } = exportCardYaml(db, ref);
        if (values.output) {
          // Exclusive create prevents silently clobbering an existing file; 0600 limits visibility.
          try {
            writeFileSync(values.output, yaml, { encoding: "utf8", flag: "wx", mode: 0o600 });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") {
              throw new Error(
                `Refusing to overwrite existing file: ${values.output}. Choose a different path.`,
              );
            }
            throw error;
          }
          console.log(`Exported #${node.seq_id} to ${values.output}`);
        } else {
          process.stdout.write(yaml);
        }
        return;
      }

      case "check": {
        if (rest.includes("-h") || rest.includes("--help")) {
          console.log(
            "Usage: slt card check <file>\nValidate a card YAML file and check for conflicts without modifying the file or database.",
          );
          return;
        }
        const filePath = rest[0];
        if (!filePath || rest.length !== 1) {
          throw new Error("Usage: slt card check <file>");
        }
        const doc = parseCardYaml(readFileSync(filePath, "utf8"));
        const res = checkCardYaml(db, doc);
        if (res.isNoOp) {
          console.log(`OK #${res.node.seq_id} (no changes)`);
        } else {
          console.log(`OK #${res.node.seq_id} (${formatSummary(res)})`);
        }
        return;
      }

      case "apply": {
        if (rest.includes("-h") || rest.includes("--help")) {
          console.log(
            "Usage: slt card apply <file>\nApply validated edits from a card YAML file to SQLite in one transaction; leaves both unchanged on conflict.",
          );
          return;
        }
        const filePath = rest[0];
        if (!filePath || rest.length !== 1) {
          throw new Error("Usage: slt card apply <file>");
        }
        const doc = parseCardYaml(readFileSync(filePath, "utf8"));
        const res = applyCardYaml(db, doc);
        if (res.isNoOp) {
          console.log(`No changes to apply for #${res.node.seq_id}.`);
        } else {
          console.log(`Applied #${res.node.seq_id} (${formatSummary(res)})`);
          if (res.spawnedSeqId !== null) {
            console.log(`Spawned next recurrence #${res.spawnedSeqId}`);
          }
        }
        return;
      }

      default:
        throw new Error(`Unknown card subcommand: ${sub}\n\n${CARD_HELP}`);
    }
  } finally {
    db.close();
  }
}
