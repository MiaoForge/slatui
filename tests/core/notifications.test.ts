import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import {
  acknowledgeConferenceChanges,
  recordConferenceChange,
  upsertCatalogEntry,
  watchConference,
} from "../../src/core/repos/conferences.ts";
import { createMilestone } from "../../src/core/repos/milestones.ts";
import { archiveNode, createNode } from "../../src/core/repos/nodes.ts";
import {
  collectPendingNotifications,
  parseNotificationWindow,
} from "../../src/core/repos/notifications.ts";
import { dispatchPendingNotifications } from "../../src/integrations/notify.ts";

describe("core/repos/notifications & integrations/notify", () => {
  test("parses notification windows accurately and rejects invalid values", () => {
    expect(parseNotificationWindow("15m")).toBe(15 * 60_000);
    expect(parseNotificationWindow("24h")).toBe(24 * 60 * 60_000);
    expect(parseNotificationWindow("3d")).toBe(3 * 24 * 60 * 60_000);
    expect(parseNotificationWindow("7d")).toBe(7 * 24 * 60 * 60_000);
    expect(() => parseNotificationWindow("0d")).toThrow();
    expect(() => parseNotificationWindow("bad")).toThrow();
  });

  test("selects tightest window, handles overdue & 15m meetings, skips archived & muted conf changes, and deduplicates", () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const nowIso = "2026-12-19T12:00:00.000Z";

    try {
      // Milestone 20h away -> matches ONLY tightest window "24h" (critical), NOT 3d or 7d
      const ms20h = createMilestone(db, {
        area_key: "research",
        venue: "CVPR '27",
        phase: "full",
        deadline_at: "2026-12-20T08:00:00.000Z",
      });

      // Overdue milestone -> trigger_window "overdue" (critical)
      const msOverdue = createMilestone(db, {
        area_key: "life",
        venue: "Lease Renewal",
        phase: "deadline",
        deadline_at: "2026-12-19T10:00:00.000Z",
      });

      // Milestone on archived project -> must be excluded
      const archProj = createNode(db, {
        area_key: "research",
        node_type: "project",
        title: "Old Project",
      });
      createMilestone(db, {
        area_key: "research",
        project_id: archProj.id,
        venue: "OLD '26",
        phase: "full",
        deadline_at: "2026-12-19T14:00:00.000Z",
      });
      archiveNode(db, archProj.id);

      // Urgent task due in 2d -> tightest "3d", urgency critical because priority === urgent
      const urgentTask = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Cut hotfix",
        priority: "urgent",
        due_at: "2026-12-21T10:00:00.000Z",
      });

      // Meeting in 10m -> "15m" (critical)
      const meeting = createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Group meeting",
        scheduled_at: "2026-12-19T12:10:00.000Z",
      });

      // Conference changes: one watched+notify, one muted, one acknowledged
      const cvprCat = upsertCatalogEntry(db, {
        id: "ccfddl:cvpr27:main",
        source: "ccfddl",
        conf_key: "CVPR",
        title: "CVPR",
        description: "",
        sub: "CV",
        rank_ccf: "A",
        rank_core: null,
        rank_thcpl: null,
        year: 2027,
        edition_id: "cvpr27",
        round_key: "main",
        round_label: "",
        timezone: "AoE",
        abstract_at: null,
        deadline_at: "2026-12-20T08:00:00.000Z",
        rebuttal_at: null,
        decision_at: null,
        is_tbd: false,
        date_text: "",
        place: "",
        link: "",
        raw_hash: "h1",
      });
      const iccvCat = upsertCatalogEntry(db, {
        ...cvprCat,
        id: "ccfddl:iccv27:main",
        conf_key: "ICCV",
        edition_id: "iccv27",
      });
      watchConference(db, "CVPR", { notify_on_change: true });
      watchConference(db, "ICCV", { notify_on_change: false });

      const activeChange = recordConferenceChange(db, {
        conf_key: "CVPR",
        catalog_id: cvprCat.id,
        change_type: "DEADLINE_MOVED",
        summary: "CVPR moved +2d",
      });
      const ackedChange = recordConferenceChange(db, {
        conf_key: "CVPR",
        catalog_id: cvprCat.id,
        change_type: "MILESTONE_ADDED",
        summary: "CVPR rebuttal added",
      });
      acknowledgeConferenceChanges(db, { changeId: ackedChange.id });
      recordConferenceChange(db, {
        conf_key: "ICCV",
        catalog_id: iccvCat.id,
        change_type: "NEW_EDITION",
        summary: "ICCV 2027 added",
      });

      const pending = collectPendingNotifications(db, config, { nowIso });
      expect(pending.map((p) => [p.target_type, p.target_id, p.trigger_window, p.urgency])).toEqual(
        [
          ["milestone", msOverdue.id, "overdue", "critical"],
          ["milestone", ms20h.id, "24h", "critical"],
          ["node_due", urgentTask.id, "3d", "critical"],
          ["meeting", meeting.id, "15m", "critical"],
          ["conf_change", activeChange.id, "DEADLINE_MOVED", "normal"],
        ],
      );

      // dryRun must not write notification_logs
      const dry = dispatchPendingNotifications(db, config, { nowIso, dryRun: true });
      expect(dry.pending).toHaveLength(5);
      expect(dry.sent).toHaveLength(0);
      expect(collectPendingNotifications(db, config, { nowIso })).toHaveLength(5);

      // Failing dispatcher must NOT mark notification as sent
      const partialFail = dispatchPendingNotifications(db, config, {
        nowIso,
        dispatcher: (n) =>
          n.target_id === meeting.id ? { ok: false, error: "dbus down" } : { ok: true },
      });
      expect(partialFail.sent).toHaveLength(4);
      expect(partialFail.failed).toHaveLength(1);

      // Re-running only retries the failed meeting notification
      const retryPending = collectPendingNotifications(db, config, { nowIso });
      expect(retryPending.map((p) => p.target_id)).toEqual([meeting.id]);
    } finally {
      db.close();
    }
  });
});
