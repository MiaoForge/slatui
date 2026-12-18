import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { openDatabase } from "../../core/db.ts";
import { dispatchPendingNotifications } from "../../integrations/notify.ts";
import { syncConferences } from "../../sync/engine.ts";

export async function runSyncCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      force: { type: "boolean", default: false },
      notify: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const report = await syncConferences(db, {
      ccfddlUrl: config.sync.ccfddl_url,
      customConferencesFile: paths.customConferencesFile,
      force: values.force,
    });

    const notifyReport = values.notify
      ? dispatchPendingNotifications(db, config, { targetTypes: ["conf_change"] })
      : null;

    if (values.json) {
      console.log(
        JSON.stringify(notifyReport ? { ...report, notifications: notifyReport } : report, null, 2),
      );
      return;
    }

    const fetchStatus = report.notModified ? "304 Not Modified" : `${report.upserted} synced`;
    console.log(
      `Sync complete (${fetchStatus}, custom: ${report.customCount}, changes: ${report.changes.length})`,
    );
    if (
      report.milestonesUpdated > 0 ||
      report.milestonesCreated > 0 ||
      report.milestonesSkippedLocked > 0
    ) {
      console.log(
        `  milestones: updated ${report.milestonesUpdated}, created ${report.milestonesCreated}, skipped locked ${report.milestonesSkippedLocked}`,
      );
    }
    for (const change of report.changes) {
      console.log(`  [${change.change_type}] ${change.summary}`);
    }
    if (notifyReport) {
      console.log(
        `  notifications: ${notifyReport.sent.length} sent, ${notifyReport.failed.length} failed`,
      );
    }
  } finally {
    db.close();
  }
}
