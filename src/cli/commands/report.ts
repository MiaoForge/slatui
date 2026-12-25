import { parseArgs } from "node:util";
import type { ExplicitRouteChoice } from "../../ai/schemas.ts";
import { loadConfig } from "../../config/loader.ts";
import { openDatabase } from "../../core/db.ts";
import { buildReport, formatReportMarkdown } from "../../core/services/report.ts";

function parseExplicitRoute(raw?: string): ExplicitRouteChoice | undefined {
  if (!raw?.trim()) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "local" || lower === "cloud") return lower;
  throw new Error(`Invalid --route "${raw}". Expected "local" or "cloud".`);
}

function parseLang(raw?: string): "zh" | "en" {
  const lower = (raw ?? "zh").trim().toLowerCase();
  if (lower === "zh" || lower === "en") return lower;
  throw new Error(`Invalid --lang "${raw}". Expected "zh" or "en".`);
}

export async function runReportCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      since: { type: "string", default: "7d" },
      area: { type: "string", short: "a" },
      project: { type: "string", short: "p" },
      json: { type: "boolean", default: false },
      ai: { type: "boolean", default: false },
      lang: { type: "string", default: "zh" },
      route: { type: "string" },
      profile: { type: "string" },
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

    if (!values.ai) {
      process.stdout.write(formatReportMarkdown(report, config));
      return;
    }

    const { runReportPolish } = await import("../../ai/workflows.ts");
    await runReportPolish(config, report, {
      db,
      projectRef: values.project,
      areaKey: values.area,
      lang: parseLang(values.lang),
      explicitRoute: parseExplicitRoute(values.route),
      explicitProfile: values.profile,
      onStartRoute: (route) => {
        process.stderr.write(`[${route.profileName} · ${route.trust}] Polishing report...\n`);
      },
      onTextDelta: (delta) => {
        process.stdout.write(delta);
      },
    });
    process.stdout.write("\n");
  } finally {
    db.close();
  }
}
