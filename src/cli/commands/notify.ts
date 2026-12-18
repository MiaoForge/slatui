import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { openDatabase } from "../../core/db.ts";
import { dispatchPendingNotifications } from "../../integrations/notify.ts";

export function runNotifyCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const report = dispatchPendingNotifications(db, config, {
      dryRun: values["dry-run"],
    });

    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    if (report.dryRun) {
      if (report.pending.length === 0) {
        console.log("No pending notifications.");
        return;
      }
      console.log(`Dry run: ${report.pending.length} pending notification(s):`);
      for (const n of report.pending) {
        console.log(
          `  [${n.urgency}] (${n.target_type}:${n.trigger_window}) ${n.summary} — ${n.body}`,
        );
      }
      return;
    }

    console.log(
      `Notifications: ${report.sent.length} sent, ${report.failed.length} failed (of ${report.pending.length} pending).`,
    );
    for (const fail of report.failed) {
      console.error(`  failed: ${fail.notification.summary} — ${fail.error}`);
    }
    if (report.failed.length > 0 && report.sent.length === 0) {
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}
