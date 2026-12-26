import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { createMilestone } from "../../src/core/repos/milestones.ts";
import { archiveNode, createNode } from "../../src/core/repos/nodes.ts";
import { buildWaybarPayload } from "../../src/integrations/waybar.ts";

describe("integrations/waybar", () => {
  test("returns idle payload when no deadlines exist", () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const payload = buildWaybarPayload(db, config, { nowIso: "2026-12-19T02:00:00.000Z" });
      expect(payload.class).toBe("idle");
      expect(payload.alt).toBe("idle");
      expect(payload.text).toContain("Clear");
      expect(payload.tooltip).toContain("Active: 0 WIP | 0 Waiting | 0 Inbox");
    } finally {
      db.close();
    }
  });

  test("classifies critical, warning, normal, filters areas, and excludes archived projects", () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const nowIso = new Date(2026, 11, 19, 10, 0, 0).toISOString();
    const addDaysIso = (days: number) => new Date(2026, 11, 19 + days, 10, 0, 0).toISOString();

    try {
      // Archived project with an imminent milestone must be ignored
      const archived = createNode(db, {
        area_key: "research",
        node_type: "project",
        title: "Old",
      });
      createMilestone(db, {
        area_key: "research",
        project_id: archived.id,
        venue: "OLD",
        deadline_at: new Date(2026, 11, 19, 11, 0, 0).toISOString(),
      });
      archiveNode(db, archived.id);

      // Research milestone 12d away -> normal
      createMilestone(db, {
        area_key: "research",
        venue: "CVPR '27",
        phase: "full",
        label: "Full",
        deadline_at: addDaysIso(12),
      });
      createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Lab meeting",
        status: "in_progress",
        scheduled_at: new Date(2026, 11, 19, 14, 0, 0).toISOString(),
      });

      const resOnly = buildWaybarPayload(db, config, { nowIso, areas: ["research"] });
      expect(resOnly.class).toBe("normal");
      expect(resOnly.alt).toBe("research");
      expect(resOnly.text).toContain("CVPR '27");
      expect(resOnly.tooltip).toContain("Today:");
      expect(resOnly.tooltip).toContain("1 WIP");

      // Add a Life deadline 3d away -> warning
      createMilestone(db, {
        area_key: "life",
        venue: "Lease",
        deadline_at: addDaysIso(3),
      });
      const warn = buildWaybarPayload(db, config, { nowIso, areas: ["all"] });
      expect(warn.class).toBe("warning");
      expect(warn.alt).toBe("life");

      // Add an urgent OSS deadline 4d away -> critical because priority === urgent
      createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Security patch",
        priority: "urgent",
        status: "waiting",
        due_at: addDaysIso(4),
      });
      const crit = buildWaybarPayload(db, config, { nowIso, areas: ["oss"] });
      expect(crit.class).toBe("critical");
      expect(crit.alt).toBe("oss");
      expect(crit.tooltip).toContain("0 WIP | 1 Waiting | 0 Inbox");

      // Scoped inbox count ignores drafts from other areas
      db.prepare(
        `INSERT INTO inbox_drafts (id, area_key, source, raw_text, parsed_payload_json, status, created_at)
         VALUES ('d1', 'research', 'pipe', 'res draft', '{}', 'pending', ?1),
                ('d2', 'life', 'pipe', 'life draft', '{}', 'pending', ?1)`,
      ).run(nowIso);
      const resInbox = buildWaybarPayload(db, config, { nowIso, areas: ["research"] });
      expect(resInbox.tooltip).toContain("1 Inbox");
    } finally {
      db.close();
    }
  });

  test("shows upcoming today meeting instead of Clear / idle", () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const now = new Date(2026, 11, 19, 10, 0, 0, 0);
    const soon = new Date(2026, 11, 19, 10, 10, 0, 0);
    const nowIso = now.toISOString();

    try {
      createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Advisor sync",
        scheduled_at: soon.toISOString(),
      });
      const payload = buildWaybarPayload(db, config, { nowIso });
      expect(payload.class).toBe("critical");
      expect(payload.alt).toBe("research");
      expect(payload.text).toContain("Advisor sync");
      expect(payload.text).not.toContain("Clear");
    } finally {
      db.close();
    }
  });
});
