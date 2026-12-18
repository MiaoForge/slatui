import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { openDatabase } from "../../core/db.ts";
import { buildExportSnapshot, formatExportMarkdown } from "../../core/services/export.ts";

export function runExportCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      format: { type: "string", default: "json" },
      area: { type: "string", short: "a" },
      "include-archived": { type: "boolean", default: false },
      output: { type: "string", short: "o" },
    },
  });

  const format = values.format.trim().toLowerCase();
  if (format !== "json" && format !== "md") {
    throw new Error(`Invalid export format "${values.format}". Expected "md" or "json".`);
  }

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const snapshot = buildExportSnapshot(db, config, {
      areaKey: values.area,
      includeArchived: values["include-archived"],
    });

    const content =
      format === "json" ? `${JSON.stringify(snapshot, null, 2)}\n` : formatExportMarkdown(snapshot);

    if (values.output) {
      const targetPath = resolve(values.output);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, content, "utf8");
      console.log(`Exported ${format} snapshot to ${values.output}`);
      return;
    }

    process.stdout.write(content);
  } finally {
    db.close();
  }
}
