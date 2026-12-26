import { describe, expect, test } from "bun:test";
import { workspaceScope } from "../../src/ai/scope.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { addChecklistItem } from "../../src/core/repos/checklists.ts";
import { createNode } from "../../src/core/repos/nodes.ts";
import { executeTaskQuery, formatTerminalQueryResult } from "../../src/core/services/query.ts";

const config = ConfigSchema.parse({});
const now = new Date(2026, 11, 26, 6, 0, 0);

describe("core/services/query", () => {
  test("exclude_project_ref keeps other projects and unassigned tasks, distinct from unassigned=true", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const nest = createNode(db, {
        node_type: "project",
        area_key: "life",
        slug: "nest",
        title: "Nest",
      });
      const cove = createNode(db, {
        node_type: "project",
        area_key: "life",
        slug: "cove",
        title: "Cove",
      });
      createNode(db, { node_type: "task", area_key: "life", parent_id: nest.id, title: "In nest" });
      createNode(db, {
        node_type: "task",
        area_key: "life",
        parent_id: cove.id,
        title: "In cove",
        defer_until: new Date(2027, 1, 1).toISOString(),
      });
      createNode(db, { node_type: "task", area_key: "life", title: "Loose" });

      const scope = workspaceScope(db, config);
      const excl = executeTaskQuery(
        db,
        {
          exclude_project_ref: "@nest",
          include_deferred: true,
          limit: 1,
          result: "count",
        },
        { now, areaKey: "life", scope },
      );
      expect(excl.total).toBe(2);
      expect(formatTerminalQueryResult(excl, "count")).toBe("2");

      const unassigned = executeTaskQuery(
        db,
        { unassigned: true, include_deferred: true, result: "count" },
        { now, areaKey: "life", scope },
      );
      expect(unassigned.total).toBe(1);
    } finally {
      db.close();
    }
  });

  test("supports half-open time bounds, precise_time_only, same-day sentinel ordering, and has_open_steps", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const clock = createNode(db, {
        node_type: "task",
        area_key: "life",
        title: "Clock 11:59",
        scheduled_at: new Date(2026, 11, 27, 11, 59, 0, 0).toISOString(),
      });
      const lateClock = createNode(db, {
        node_type: "task",
        area_key: "life",
        title: "Clock 23:59",
        scheduled_at: new Date(2026, 11, 27, 23, 59, 0, 0).toISOString(),
      });
      const dayOnly = createNode(db, {
        node_type: "task",
        area_key: "life",
        title: "Date only",
        scheduled_at: new Date(2026, 11, 27, 23, 59, 59, 0).toISOString(),
      });
      createNode(db, {
        node_type: "task",
        area_key: "life",
        title: "No date",
      });
      addChecklistItem(db, clock.id, "Open step", false);
      addChecklistItem(db, lateClock.id, "Done step", true);

      const scope = workspaceScope(db, config);
      const beforeNoon = executeTaskQuery(
        db,
        {
          time_field: "scheduled",
          start: "2026-12-27",
          before: "2026-12-27 12:00",
          precise_time_only: true,
          sort: "scheduled",
          result: "ids",
        },
        { now, areaKey: "life", scope },
      );
      expect(formatTerminalQueryResult(beforeNoon, "ids")).toBe(`#${clock.seq_id}`);

      const allDec27 = executeTaskQuery(
        db,
        {
          time_field: "scheduled",
          start: "2026-12-27",
          before: "2026-12-28",
          sort: "scheduled",
          result: "id_time",
        },
        { now, areaKey: "life", scope },
      );
      expect(allDec27.items.map((t) => t.seq_id)).toEqual([
        clock.seq_id,
        lateClock.seq_id,
        dayOnly.seq_id,
      ]);
      const idTimeText = formatTerminalQueryResult(allDec27, "id_time");
      expect(idTimeText).toContain(`#${lateClock.seq_id} 2026-12-27 23:59`);
      expect(idTimeText).toContain(`#${dayOnly.seq_id} 2026-12-27`);
      expect(idTimeText).not.toContain("23:59:59");

      const sortedWithNulls = executeTaskQuery(
        db,
        { sort: "scheduled", result: "ids" },
        { now, areaKey: "life", scope },
      );
      expect(sortedWithNulls.items).toHaveLength(4);

      const openSteps = executeTaskQuery(
        db,
        { has_open_steps: true, result: "ids" },
        { now, areaKey: "life", scope },
      );
      expect(openSteps.items.map((t) => t.seq_id)).toEqual([clock.seq_id]);
    } finally {
      db.close();
    }
  });

  test("rejects unknown projects, invalid dates, reversed ranges, missing time_field, and out-of-scope exclusions", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const priv = createNode(db, {
        node_type: "project",
        area_key: "oss",
        slug: "hidden",
        title: "Hidden",
        privacy: "private",
      });
      const pub = createNode(db, {
        node_type: "project",
        area_key: "oss",
        slug: "open",
        title: "Open",
        privacy: "public",
      });
      const cloudScope = workspaceScope(db, config, "oss", true);

      expect(() =>
        executeTaskQuery(
          db,
          { exclude_project_ref: `@${priv.slug}` },
          { now, areaKey: "oss", scope: cloudScope },
        ),
      ).toThrow(/Project not found/);
      expect(() =>
        executeTaskQuery(
          db,
          { project_ref: `@${pub.slug}`, exclude_project_ref: `@${pub.slug}` },
          { now, areaKey: "oss", scope: cloudScope },
        ),
      ).toThrow(/Conflicting filters/);
      expect(() =>
        executeTaskQuery(
          db,
          { project_ref: `@${pub.slug}`, unassigned: true },
          { now, areaKey: "oss", scope: cloudScope },
        ),
      ).toThrow(/Conflicting filters/);
      expect(() =>
        executeTaskQuery(
          db,
          { time_field: "scheduled", start: "2026-12-27", before: "2026-02-30" },
          { now, scope: cloudScope },
        ),
      ).toThrow(/Invalid before/);
      expect(() =>
        executeTaskQuery(
          db,
          { time_field: "scheduled", start: "2026-12-27", before: "2026-12-26" },
          { now, scope: cloudScope },
        ),
      ).toThrow(/half-open time range/);
      expect(() =>
        executeTaskQuery(db, { before: "2026-12-27" }, { now, scope: cloudScope }),
      ).toThrow(/time_field is required/);
      expect(() => executeTaskQuery(db, { result: "id_time" }, { now, scope: cloudScope })).toThrow(
        /time_field is required/,
      );
    } finally {
      db.close();
    }
  });

  test("returns all matching terminal items past 100, localizes empty/list output, and treats relative day bounds as local midnight", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      for (let i = 1; i <= 110; i += 1) {
        createNode(db, {
          node_type: "task",
          area_key: "life",
          title: `Report ${i}`,
          scheduled_at: i === 1 ? new Date(2026, 11, 27, 9, 0, 0, 0).toISOString() : null,
        });
      }
      const scope = workspaceScope(db, config);
      const allIds = executeTaskQuery(db, { result: "ids", sort: "newest" }, { now, scope });
      expect(allIds.items).toHaveLength(110);

      const empty = executeTaskQuery(db, { result: "ids" }, { now, areaKey: "oss", scope });
      expect(formatTerminalQueryResult(empty, "ids", { lang: "zh" })).toBe("无匹配任务。");
      expect(formatTerminalQueryResult(empty, "id_time", { lang: "en" })).toBe(
        "No matching tasks.",
      );

      const zhList = formatTerminalQueryResult(
        executeTaskQuery(db, { result: "list", limit: 2 }, { now, areaKey: "life", scope }),
        "list",
        { lang: "zh", formatArea: () => "生活", formatPriority: () => "中" },
      );
      expect(zhList).toContain("共 110 条");
      expect(zhList).toContain("[生活 · 中]");
      expect(zhList).not.toMatch(/Total|life|med/);

      // `tomorrow` must map to local 00:00 (not 23:59:59 sentinel) so 09:00 tomorrow is included.
      const fromTomorrow = executeTaskQuery(
        db,
        { time_field: "scheduled", start: "tomorrow", result: "count" },
        { now, scope },
      );
      expect(fromTomorrow.total).toBe(1);
    } finally {
      db.close();
    }
  });

  test("formats count_ids (filtered total + page IDs) and id_title (sanitized single-line title only)", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const pubScope = workspaceScope(db, config, "oss", true);
      const priv = createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Private hidden",
        privacy: "private",
      });
      const t1 = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Fix /home/dev/a_b-c.ts\n#999 spoof",
        privacy: "public",
      });
      const t2 = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title:
          "\u001b[31mRed\u001b[0m\u001b]8;;https://example.com\u0007Link\u001b]8;;\u0007\tC:\\work\\doc.md\u2028next\u2029end",
        privacy: "public",
      });
      const t3 = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Plain  title\u0000\u007f\u009f!",
        privacy: "public",
      });
      expect(priv.seq_id).toBeGreaterThan(0);

      const page = executeTaskQuery(
        db,
        { result: "count_ids", offset: 1, limit: 1 },
        { now, scope: pubScope },
      );
      expect(formatTerminalQueryResult(page, "count_ids", { lang: "zh" })).toBe(
        `共 3 条\n#${t2.seq_id}`,
      );
      expect(formatTerminalQueryResult(page, "count_ids", { lang: "en" })).toBe(
        `Total: 3\n#${t2.seq_id}`,
      );

      const pastEnd = executeTaskQuery(
        db,
        { result: "count_ids", offset: 10 },
        { now, scope: pubScope },
      );
      expect(formatTerminalQueryResult(pastEnd, "count_ids", { lang: "zh" })).toBe("共 3 条");
      expect(formatTerminalQueryResult(pastEnd, "count_ids", { lang: "en" })).toBe("Total: 3");

      const allTitles = executeTaskQuery(db, { result: "id_title" }, { now, scope: pubScope });
      expect(formatTerminalQueryResult(allTitles, "id_title", { lang: "zh" })).toBe(
        [
          `#${t1.seq_id} Fix /home/dev/a_b-c.ts #999 spoof`,
          `#${t2.seq_id} RedLink C:\\work\\doc.md next end`,
          `#${t3.seq_id} Plain  title!`,
        ].join("\n"),
      );

      const emptyTitles = executeTaskQuery(
        db,
        { result: "id_title", offset: 10 },
        { now, scope: pubScope },
      );
      expect(formatTerminalQueryResult(emptyTitles, "id_title", { lang: "zh" })).toBe(
        "无匹配任务。",
      );
      expect(formatTerminalQueryResult(emptyTitles, "id_title", { lang: "en" })).toBe(
        "No matching tasks.",
      );
    } finally {
      db.close();
    }
  });

  test("filters composable has_due and has_scheduled flags before counting, sorting, and paging while honoring scope", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const pubScope = workspaceScope(db, config, "oss", true);

      const both = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Both times",
        privacy: "public",
        scheduled_at: "2026-12-27T09:00:00.000Z",
        due_at: "2026-12-28T18:00:00.000Z",
      });
      const dueOnly = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Due only",
        privacy: "public",
        due_at: "2026-12-29T18:00:00.000Z",
      });
      const schedOnly = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Sched only",
        privacy: "public",
        scheduled_at: "2026-12-30T09:00:00.000Z",
      });
      const neither = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "No times",
        privacy: "public",
      });
      // Private task with both times must stay excluded under cloud scope.
      createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Private both",
        privacy: "private",
        scheduled_at: "2026-12-27T09:00:00.000Z",
        due_at: "2026-12-28T18:00:00.000Z",
      });

      const run = (has_due?: boolean, has_scheduled?: boolean) =>
        executeTaskQuery(
          db,
          { has_due, has_scheduled, sort: "newest" },
          { now, areaKey: "oss", scope: pubScope },
        );

      expect(run(true, true).items.map((t) => t.seq_id)).toEqual([both.seq_id]);
      expect(run(true, false).items.map((t) => t.seq_id)).toEqual([dueOnly.seq_id]);
      expect(run(false, true).items.map((t) => t.seq_id)).toEqual([schedOnly.seq_id]);
      expect(run(false, false).items.map((t) => t.seq_id)).toEqual([neither.seq_id]);
      expect(run(true, undefined).total).toBe(2);
      expect(run(undefined, true).total).toBe(2);
      const pagedDue = executeTaskQuery(
        db,
        { has_due: true, sort: "newest", offset: 1, limit: 1 },
        { now, areaKey: "oss", scope: pubScope },
      );
      expect(pagedDue.total).toBe(2);
      expect(pagedDue.items.map((t) => t.seq_id)).toEqual([both.seq_id]);
      expect(pagedDue.next_offset).toBeNull();

      // Out-of-range offset returns empty slice with accurate total and null next_offset.
      const pastEnd = executeTaskQuery(
        db,
        { has_due: true, sort: "newest", offset: 10, limit: 2 },
        { now, areaKey: "oss", scope: pubScope },
      );
      expect(pastEnd.total).toBe(2);
      expect(pastEnd.items).toEqual([]);
      expect(pastEnd.next_offset).toBeNull();

      // Middle rank window (ranks 2..3 via offset=1, limit=2) and exclusive clock upper bound.
      const midWindow = executeTaskQuery(
        db,
        { sort: "scheduled", offset: 1, limit: 2 },
        { now, areaKey: "oss", scope: pubScope },
      );
      expect(midWindow.offset).toBe(1);
      expect(midWindow.items.map((t) => t.seq_id)).toEqual([schedOnly.seq_id, dueOnly.seq_id]);
      expect(midWindow.next_offset).toBe(3);

      const exactBefore = executeTaskQuery(
        db,
        {
          time_field: "scheduled",
          start: "2026-12-27T00:00:00.000Z",
          before: "2026-12-30T09:00:00.000Z",
        },
        { now, areaKey: "oss", scope: pubScope },
      );
      expect(exactBefore.items.map((t) => t.seq_id)).toEqual([both.seq_id]);
    } finally {
      db.close();
    }
  });
});
