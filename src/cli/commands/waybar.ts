import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { openDatabase } from "../../core/db.ts";
import { buildWaybarPayload } from "../../integrations/waybar.ts";

export function runWaybarCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      area: { type: "string", short: "a" },
    },
  });

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const areas = values.area
      ? values.area
          .split(",")
          .map((a) => a.trim())
          .filter(Boolean)
      : undefined;
    const payload = buildWaybarPayload(db, config, { areas });
    console.log(JSON.stringify(payload));
  } finally {
    db.close();
  }
}
