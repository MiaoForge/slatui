import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { openDatabase } from "../../core/db.ts";
import { buildReport, formatReportMarkdown } from "../../core/services/report.ts";

export function runReportCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      since: { type: "string", default: "7d" },
      area: { type: "string", short: "a" },
      project: { type: "string", short: "p" },
      json: { type: "boolean", default: false },
    },
  });

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const report = buildReport(db, config, {
      since: values.since,
      areaKey: values.area,
      projectRef: values.project,
    });

    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    process.stdout.write(formatReportMarkdown(report, config));
  } finally {
    db.close();
  }
}
