import { describe, expect, test } from "bun:test";
import { workspaceScope } from "../../src/ai/scope.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { addChecklistItem } from "../../src/core/repos/checklists.ts";
import { createNode } from "../../src/core/repos/nodes.ts";
import {
  executeTaskQuery,
  formatTerminalQueryResult,
  type TaskQueryInput,
} from "../../src/core/services/query.ts";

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

  test("compiles TaskQueryPlan with next_hours, literal now, exclude_status, sort semantics, and pre-scan conflict rejection", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const yearNow = new Date("2026-12-31T10:00:00.500Z");
      const tooEarly = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "1ms before now",
        due_at: "2026-12-31T10:00:00.499Z",
      });
      const lateUrgent = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Late urgent",
        priority: "urgent",
        due_at: "2027-01-01T10:00:00.499Z",
      });
      const earlyMed = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Early med at now",
        priority: "med",
        scheduled_at: "2026-12-31T12:00:00.000Z",
        due_at: "2026-12-31T10:00:00.500Z",
      });
      const atEnd = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "At exclusive upper bound",
        due_at: "2027-01-01T10:00:00.500Z",
      });
      const waiting = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Waiting task",
        status: "waiting",
      });
      const done = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Done task",
        status: "done",
      });

      const scope = workspaceScope(db, config);
      const next24 = executeTaskQuery(
        db,
        { time_field: "due", next_hours: 24, sort: "due" },
        { now: yearNow, areaKey: "oss", scope },
      );
      expect(next24.items.map((t) => t.seq_id)).toEqual([earlyMed.seq_id, lateUrgent.seq_id]);
      expect(next24.items.map((t) => t.seq_id)).not.toContain(tooEarly.seq_id);
      expect(next24.items.map((t) => t.seq_id)).not.toContain(atEnd.seq_id);

      const prioDue = executeTaskQuery(
        db,
        { time_field: "due", next_hours: 24, sort: "priority_due" },
        { now: yearNow, areaKey: "oss", scope },
      );
      expect(prioDue.items.map((t) => t.seq_id)).toEqual([lateUrgent.seq_id, earlyMed.seq_id]);

      const nowBound = executeTaskQuery(
        db,
        { time_field: "due", start: "now", before: "2027-01-01T10:00:00.500Z" },
        { now: yearNow, areaKey: "oss", scope },
      );
      expect(nowBound.total).toBe(2);

      // Elapsed hours across US fall-back DST (2026-11-01 00:30 EDT -> +24h = 2026-11-02T04:30:00Z).
      const dstNow = new Date("2026-11-01T04:30:00.000Z");
      const dstIn = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "DST 23.5h",
        due_at: "2026-11-02T04:00:00.000Z",
      });
      createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "DST 24.5h",
        due_at: "2026-11-02T05:00:00.000Z",
      });
      expect(
        executeTaskQuery(
          db,
          { time_field: "due", next_hours: 24 },
          { now: dstNow, areaKey: "life", scope },
        ).items.map((t) => t.seq_id),
      ).toEqual([dstIn.seq_id]);

      // exclude_status + unfinished_only filters after scope authorization; omitting unfinished_only keeps done.
      const remaining = executeTaskQuery(
        db,
        { exclude_status: "waiting", unfinished_only: true, result: "count" },
        { now: yearNow, areaKey: "oss", scope },
      );
      expect(remaining.total).toBe(4);
      const exclOnly = executeTaskQuery(
        db,
        { exclude_status: "waiting", result: "count" },
        { now: yearNow, areaKey: "oss", scope },
      );
      expect(exclOnly.total).toBe(5);
      expect(exclOnly.items.map((t) => t.seq_id)).not.toContain(waiting.seq_id);
      expect(done.status).toBe("done");

      // Valid cross-filter (has_scheduled + sort=due) and consistent checklist filter must remain allowed.
      expect(
        executeTaskQuery(
          db,
          { has_scheduled: true, sort: "due" },
          { now: yearNow, areaKey: "oss", scope },
        ).items.map((t) => t.seq_id),
      ).toEqual([earlyMed.seq_id]);
      expect(
        executeTaskQuery(
          db,
          { has_checklist: false, has_open_steps: false },
          { now: yearNow, areaKey: "oss", scope },
        ).total,
      ).toBe(6);

      // Non-whole-minute now keeps the final sub-minute tail inside next_hours=24,
      // excludes exact upper bound, and preserves sorted middle-page direct output.
      const subMinNow = new Date("2026-12-31T10:00:18.500Z");
      const tailEnd = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "At sub-minute upper bound",
        due_at: "2027-01-01T10:00:18.500Z",
      });
      const subMinMid = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Mid inside 24h",
        due_at: "2026-12-31T18:00:00.000Z",
      });
      const subMinFull = executeTaskQuery(
        db,
        {
          time_field: "due",
          sort: "due",
          next_hours: 24,
          answer_fields: ["id", "title", "time"],
        },
        { now: subMinNow, areaKey: "oss", scope },
      );
      expect(subMinFull.resolved_answer_mode).toBe("id_title_time");
      expect(subMinFull.items.map((t) => t.seq_id)).toEqual([
        subMinMid.seq_id,
        lateUrgent.seq_id,
        atEnd.seq_id,
      ]);
      expect(subMinFull.items.map((t) => t.seq_id)).not.toContain(tailEnd.seq_id);
      const subMinPage = executeTaskQuery(
        db,
        {
          time_field: "due",
          sort: "due",
          next_hours: 24,
          offset: 1,
          limit: 1,
          answer_fields: ["id", "title", "time"],
        },
        { now: subMinNow, areaKey: "oss", scope },
      );
      expect(subMinPage.resolved_answer_mode).toBe("id_title_time");
      expect(subMinPage.items.map((t) => t.seq_id)).toEqual([lateUrgent.seq_id]);

      // Pre-scan validation rejects contradictions via executeTaskQuery without invoking scope.node on task rows.
      let scopeCalls = 0;
      const countingScope = {
        node: () => {
          scopeCalls += 1;
          return true;
        },
      };
      const invalidCases: Array<[TaskQueryInput, RegExp]> = [
        [{ next_hours: 24 }, /time_field is required/],
        [{ time_field: "due", next_hours: 24, start: "now" }, /Conflicting filters/],
        [{ time_field: "due", next_hours: 24, before: "tomorrow" }, /Conflicting filters/],
        [{ time_field: "due", next_hours: 0 }, /Invalid next_hours/],
        [{ time_field: "due", next_hours: -2 }, /Invalid next_hours/],
        [{ time_field: "due", next_hours: 1.5 }, /Invalid next_hours/],
        [
          { time_field: "due", next_hours: Number.MAX_SAFE_INTEGER },
          /overflows|Invalid next_hours/,
        ],
        [{ time_field: "due", next_hours: 100_000_000_000 }, /overflows/],
        [{ status: "waiting", exclude_status: "waiting" }, /Conflicting filters/],
        [{ status: "done", unfinished_only: true }, /Conflicting filters/],
        [{ has_checklist: false, has_open_steps: true }, /Conflicting filters/],
        [{ time_field: "due", has_due: false }, /Conflicting filters/],
        [{ time_field: "scheduled", has_scheduled: false }, /Conflicting filters/],
        [{ time_field: "due", start: "now", before: "now" }, /half-open time range/],
        [{ offset: -1 }, /Invalid offset/],
        [{ limit: 0 }, /Invalid limit/],
      ];
      for (const [bad, pattern] of invalidCases) {
        expect(() => executeTaskQuery(db, bad, { now: yearNow, scope: countingScope })).toThrow(
          pattern,
        );
      }
      expect(scopeCalls).toBe(0);
    } finally {
      db.close();
    }
  });

  test("resolves order-independent answer_fields (incl. internal id_status), remaining_after, and explicit sort=id", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const pubScope = workspaceScope(db, config, "oss", true);
      const tBacklog = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Backlog item",
        status: "backlog",
        due_at: "2026-12-27T09:00:00.000Z",
        privacy: "public",
      });
      const tProg = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Active item",
        status: "in_progress",
        privacy: "public",
      });
      const tWait = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Waiting item",
        status: "waiting",
        privacy: "public",
      });
      createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Done item",
        status: "done",
        privacy: "public",
      });
      createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Private waiting",
        status: "waiting",
        privacy: "private",
      });

      const legacy = executeTaskQuery(db, { result: "ids" }, { now, scope: pubScope });
      expect("resolved_answer_mode" in legacy).toBe(false);

      expect(
        executeTaskQuery(db, { answer_fields: ["count"] }, { now, scope: pubScope })
          .resolved_answer_mode,
      ).toBe("count");
      expect(
        executeTaskQuery(db, { answer_fields: ["id"] }, { now, scope: pubScope })
          .resolved_answer_mode,
      ).toBe("ids");
      expect(
        executeTaskQuery(db, { answer_fields: ["id", "count"] }, { now, scope: pubScope })
          .resolved_answer_mode,
      ).toBe("count_ids");
      expect(
        executeTaskQuery(db, { answer_fields: ["title", "id"] }, { now, scope: pubScope })
          .resolved_answer_mode,
      ).toBe("id_title");
      expect(
        executeTaskQuery(
          db,
          { answer_fields: ["time", "id"], time_field: "due" },
          { now, scope: pubScope },
        ).resolved_answer_mode,
      ).toBe("id_time");
      expect(
        executeTaskQuery(
          db,
          { answer_fields: ["title", "id"], result: "id_title" },
          { now, scope: pubScope },
        ).resolved_answer_mode,
      ).toBe("id_title");
      expect(
        executeTaskQuery(db, { answer_fields: ["title", "project"] }, { now, scope: pubScope })
          .resolved_answer_mode,
      ).toBeUndefined();

      const idStatus = executeTaskQuery(
        db,
        { answer_fields: ["status", "id"], sort: "id", unfinished_only: true },
        { now, scope: pubScope },
      );
      expect(idStatus.resolved_answer_mode).toBe("id_status");
      expect(
        formatTerminalQueryResult(idStatus, "id_status", {
          lang: "zh",
          formatStatus: (s) =>
            ({ backlog: "待办", in_progress: "进行中", waiting: "等待中", done: "已完成" })[s],
        }),
      ).toBe(
        [
          `#${tBacklog.seq_id} 待办 (backlog)`,
          `#${tProg.seq_id} 进行中 (in_progress)`,
          `#${tWait.seq_id} 等待中 (waiting)`,
        ].join("\n"),
      );
      expect(formatTerminalQueryResult(idStatus, "id_status", { lang: "en" })).toBe(
        [
          `#${tBacklog.seq_id} backlog`,
          `#${tProg.seq_id} in_progress`,
          `#${tWait.seq_id} waiting`,
        ].join("\n"),
      );
      const emptyStatus = executeTaskQuery(
        db,
        { answer_fields: ["id", "status"], offset: 10 },
        { now, scope: pubScope },
      );
      expect(formatTerminalQueryResult(emptyStatus, "id_status", { lang: "zh" })).toBe(
        "无匹配任务。",
      );

      // sort=id is ascending while sort=newest is descending.
      expect(
        executeTaskQuery(
          db,
          { sort: "id", unfinished_only: true },
          { now, scope: pubScope },
        ).items.map((t) => t.seq_id),
      ).toEqual([tBacklog.seq_id, tProg.seq_id, tWait.seq_id]);
      expect(
        executeTaskQuery(
          db,
          { sort: "newest", unfinished_only: true },
          { now, scope: pubScope },
        ).items.map((t) => t.seq_id),
      ).toEqual([tWait.seq_id, tProg.seq_id, tBacklog.seq_id]);

      // remaining_after computes unfinished tasks excluding the assumed-finished status after auth.
      expect(
        executeTaskQuery(
          db,
          { remaining_after: "waiting", answer_fields: ["count"] },
          { now, scope: pubScope },
        ).total,
      ).toBe(2);
      expect(
        executeTaskQuery(
          db,
          { remaining_after: "in_progress", exclude_status: "in_progress", unfinished_only: true },
          { now, scope: pubScope },
        ).items.map((t) => t.seq_id),
      ).toEqual([tBacklog.seq_id, tWait.seq_id]);

      let scopeCalls = 0;
      const countingScope = {
        node: () => {
          scopeCalls += 1;
          return true;
        },
      };
      const badCases: Array<[TaskQueryInput, RegExp]> = [
        [{ answer_fields: [] }, /Invalid answer_fields/],
        [{ answer_fields: ["id", "id"] }, /duplicate/],
        [{ answer_fields: ["bogus" as never] }, /Invalid answer_fields/],
        [{ answer_fields: ["time"] }, /time_field is required/],
        [{ answer_fields: ["id", "title", "time"] }, /time_field is required/],
        [{ answer_fields: ["id", "title"], result: "ids" }, /Conflicting output/],
        [{ answer_fields: ["id", "title"], result: "list" }, /Conflicting output/],
        [{ answer_fields: ["id", "project"], result: "ids" }, /Conflicting output/],
        [{ remaining_after: "waiting", status: "waiting" }, /Conflicting filters/],
        [{ remaining_after: "waiting", unfinished_only: false }, /Conflicting filters/],
        [{ remaining_after: "waiting", exclude_status: "backlog" }, /Conflicting filters/],
      ];
      for (const [bad, pattern] of badCases) {
        expect(() => executeTaskQuery(db, bad, { now, scope: countingScope })).toThrow(pattern);
      }
      expect(scopeCalls).toBe(0);
    } finally {
      db.close();
    }
  });

  test("shortcuts unique in-page literal-search hits for title+project, id+title+project, and id+title+time without expanding other combos", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const pubScope = workspaceScope(db, config, "oss", true);
      const slugProj = createNode(db, {
        area_key: "oss",
        node_type: "project",
        title: "Harbor",
        slug: "harbor",
        privacy: "public",
      });
      const titleOnlyProj = createNode(db, {
        area_key: "oss",
        node_type: "project",
        title: "My\n\u001b[31mProj\u001b[0m",
        privacy: "public",
      });
      const tSlug = createNode(db, {
        area_key: "oss",
        node_type: "task",
        parent_id: slugProj.id,
        title: "A11y nav",
        due_at: new Date(2026, 11, 27, 10, 30, 0).toISOString(),
        privacy: "public",
      });
      const tTitleOnly = createNode(db, {
        area_key: "oss",
        node_type: "task",
        parent_id: titleOnlyProj.id,
        title: "Clean\tTask",
        privacy: "public",
      });
      const tUnassigned = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Elevator card",
        due_at: new Date(2026, 11, 27, 23, 59, 59, 0).toISOString(),
        privacy: "public",
      });
      createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "A11y private duplicate",
        privacy: "private",
      });

      const tpSlug = executeTaskQuery(
        db,
        { search: "A11y", answer_fields: ["project", "title"] },
        { now, scope: pubScope },
      );
      expect(tpSlug.resolved_answer_mode).toBe("title_project");
      expect(formatTerminalQueryResult(tpSlug, "title_project", { lang: "en" })).toBe(
        "A11y nav (@harbor)",
      );

      const itpNoSlug = executeTaskQuery(
        db,
        { search: "Clean", answer_fields: ["title", "project", "id"] },
        { now, scope: pubScope },
      );
      expect(itpNoSlug.resolved_answer_mode).toBe("id_title_project");
      expect(formatTerminalQueryResult(itpNoSlug, "id_title_project", { lang: "zh" })).toBe(
        `#${tTitleOnly.seq_id} Clean Task (My Proj)`,
      );

      const tpUnassigned = executeTaskQuery(
        db,
        { search: "Elevator", answer_fields: ["title", "project"] },
        { now, scope: pubScope },
      );
      expect(formatTerminalQueryResult(tpUnassigned, "title_project", { lang: "zh" })).toBe(
        "Elevator card (未挂项目)",
      );
      expect(formatTerminalQueryResult(tpUnassigned, "title_project", { lang: "en" })).toBe(
        "Elevator card (unassigned)",
      );

      const ittClock = executeTaskQuery(
        db,
        { search: "A11y", time_field: "due", answer_fields: ["time", "id", "title"] },
        { now, scope: pubScope },
      );
      expect(ittClock.resolved_answer_mode).toBe("id_title_time");
      expect(formatTerminalQueryResult(ittClock, "id_title_time", { lang: "en" })).toBe(
        `#${tSlug.seq_id} A11y nav 2026-12-27 10:30`,
      );

      const ittSentinel = executeTaskQuery(
        db,
        { search: "Elevator", time_field: "due", answer_fields: ["id", "title", "time"] },
        { now, scope: pubScope },
      );
      expect(formatTerminalQueryResult(ittSentinel, "id_title_time", { lang: "zh" })).toBe(
        `#${tUnassigned.seq_id} Elevator card 2026-12-27`,
      );

      // Non-qualifying conditions must never shortcut.
      const nonShortcutCases: TaskQueryInput[] = [
        { answer_fields: ["title", "project"] }, // no search
        { search: "   ", answer_fields: ["title", "project"] }, // whitespace search
        { search: "no-match-term", answer_fields: ["id", "title", "project"] }, // empty hit
        { search: "e", answer_fields: ["title", "project"] }, // ambiguous (total > 1)
        { search: "A11y", offset: 1, answer_fields: ["id", "title", "project"] }, // out of page
        { search: "A11y", answer_fields: ["id", "title", "status"] }, // unexpanded combo
        { search: "A11y", answer_fields: ["id", "title", "project", "status"] }, // extra field
      ];
      for (const q of nonShortcutCases) {
        expect(
          executeTaskQuery(db, q, { now, scope: pubScope }).resolved_answer_mode,
        ).toBeUndefined();
      }
    } finally {
      db.close();
    }
  });

  test("escapes LIKE wildcards and preserves bare # / #non-digit literally in query_tasks searches", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const proj = createNode(db, {
        area_key: "research",
        node_type: "project",
        title: "Probe Proj",
        privacy: "private",
      });
      const decoys = createNode(db, {
        area_key: "research",
        node_type: "task",
        parent_id: proj.id,
        title: "abcXdefProbe",
        notes: "tagfoo without hash",
        privacy: "private",
      });
      const scope = workspaceScope(db, config);
      const projectRef = `#${proj.seq_id}`;

      // Wildcard characters and bare # / #non-digit must NOT falsely match abcXdefProbe.
      for (const term of ["abc_defProbe", "abc%defProbe", "#", "#tagfoo"]) {
        const res = executeTaskQuery(
          db,
          { project_ref: projectRef, search: term, answer_fields: ["title", "project"] },
          { now, scope },
        );
        expect(res.total).toBe(0);
        expect(res.resolved_answer_mode).toBeUndefined();
      }

      // Numeric #seq_id and plain digits still resolve the card, while a single task without search does not shortcut.
      for (const idTerm of [`#${decoys.seq_id}`, String(decoys.seq_id)]) {
        expect(
          executeTaskQuery(
            db,
            { project_ref: projectRef, search: idTerm, answer_fields: ["title", "project"] },
            { now, scope },
          ).total,
        ).toBe(1);
      }
      expect(
        executeTaskQuery(
          db,
          { project_ref: projectRef, answer_fields: ["title", "project"] },
          { now, scope },
        ).resolved_answer_mode,
      ).toBeUndefined();

      // Literal hits across title (with %/_/\ path), notes, tags, external_ref, checklist, and #non-digit.
      const literalWin = createNode(db, {
        area_key: "research",
        node_type: "task",
        parent_id: proj.id,
        title: "Path D:\\Demo_Files\\100%.txt",
        notes: "contains literal #tagfoo",
        tags: ["v1_beta"],
        external_ref: "issue_42%",
        privacy: "private",
      });
      addChecklistItem(db, literalWin.id, "verify_step_50%");

      for (const term of [
        "D:\\Demo_Files\\100%.txt",
        "d:\\demo_files\\100%.txt",
        "#tagfoo",
        "v1_beta",
        "issue_42%",
        "verify_step_50%",
      ]) {
        const hit = executeTaskQuery(
          db,
          { project_ref: projectRef, search: term, answer_fields: ["title", "project"] },
          { now, scope },
        );
        expect(hit.total).toBe(1);
        expect(hit.items[0]?.seq_id).toBe(literalWin.seq_id);
        expect(hit.resolved_answer_mode).toBe("title_project");
      }

      // Multiple matches with limit:1 must NOT shortcut.
      const multiBoth = executeTaskQuery(
        db,
        { project_ref: projectRef, search: "a", limit: 1, answer_fields: ["title", "project"] },
        { now, scope },
      );
      expect(multiBoth.total).toBe(2);
      expect(multiBoth.items).toHaveLength(1);
      expect(multiBoth.resolved_answer_mode).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("distinguishes priority vs priority_due and outputs ordered id+title+time directly when sort matches due/scheduled without search", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const scope = workspaceScope(db, config);
      const run = (input: TaskQueryInput) =>
        executeTaskQuery(db, input, { now, areaKey: "life", scope });
      // Same-tier urgent tasks (undated first, then late/early) expose priority vs priority_due cleanly.
      const urgentUndated = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Urgent undated",
        priority: "urgent",
      });
      const urgentLate = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Urgent late",
        priority: "urgent",
        due_at: new Date(2026, 11, 28, 23, 59, 59, 0).toISOString(),
        scheduled_at: new Date(2026, 11, 27, 15, 0, 0).toISOString(),
      });
      const urgentEarly = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Urgent early",
        priority: "urgent",
        due_at: new Date(2026, 11, 27, 10, 0, 0).toISOString(),
        scheduled_at: new Date(2026, 11, 27, 10, 0, 0).toISOString(),
      });
      const highSameClockA = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "High clock A",
        priority: "high",
        due_at: new Date(2026, 11, 27, 10, 0, 0).toISOString(),
        scheduled_at: new Date(2026, 11, 27, 23, 59, 59, 0).toISOString(),
      });
      const highDateOnly = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "High date only",
        priority: "high",
        due_at: new Date(2026, 11, 27, 23, 59, 59, 0).toISOString(),
      });
      for (let i = 1; i <= 24; i += 1) {
        createNode(db, {
          area_key: "life",
          node_type: "task",
          title: `Extra ${i}`,
          due_at: new Date(2026, 11, 29, 9, i, 0).toISOString(),
        });
      }

      // priority keeps #seq_id order; priority_due puts undated urgent after dated urgents and before high.
      expect(run({ sort: "priority", limit: 5 }).items.map((t) => t.seq_id)).toEqual([
        urgentUndated.seq_id,
        urgentLate.seq_id,
        urgentEarly.seq_id,
        highSameClockA.seq_id,
        highDateOnly.seq_id,
      ]);
      expect(run({ sort: "priority_due", limit: 5 }).items.map((t) => t.seq_id)).toEqual([
        urgentEarly.seq_id,
        urgentLate.seq_id,
        urgentUndated.seq_id,
        highSameClockA.seq_id,
        highDateOnly.seq_id,
      ]);

      // Without search + sort===time_field ("due"), omitting limit returns ALL >25 rows in exact sorted order.
      const dueListBase: TaskQueryInput = {
        time_field: "due",
        answer_fields: ["id", "title", "time"],
      };
      const allDue = run({
        ...dueListBase,
        sort: "due",
        answer_fields: ["time", "title", "id"],
      });
      expect(allDue.resolved_answer_mode).toBe("id_title_time");
      expect(allDue.total).toBe(28);
      expect(allDue.items).toHaveLength(28);
      expect(allDue.items.map((t) => t.seq_id)).not.toContain(urgentUndated.seq_id);
      expect(allDue.items.slice(0, 4).map((t) => t.seq_id)).toEqual([
        urgentEarly.seq_id,
        highSameClockA.seq_id,
        highDateOnly.seq_id,
        urgentLate.seq_id,
      ]);
      expect(
        formatTerminalQueryResult(
          run({ ...dueListBase, sort: "due", limit: 4, answer_fields: ["title", "id", "time"] }),
          "id_title_time",
          { lang: "zh" },
        ),
      ).toBe(
        [
          `#${urgentEarly.seq_id} Urgent early 2026-12-27 10:00`,
          `#${highSameClockA.seq_id} High clock A 2026-12-27 10:00`,
          `#${highDateOnly.seq_id} High date only 2026-12-27`,
          `#${urgentLate.seq_id} Urgent late 2026-12-28`,
        ].join("\n"),
      );

      // Same rule for scheduled; undated task excluded and empty page renders localized message.
      const schedBase: TaskQueryInput = {
        time_field: "scheduled",
        sort: "scheduled",
        answer_fields: ["id", "title", "time"],
      };
      const sched = run(schedBase);
      expect(sched.resolved_answer_mode).toBe("id_title_time");
      expect(sched.items.map((t) => t.seq_id)).not.toContain(urgentUndated.seq_id);
      expect(formatTerminalQueryResult(sched, "id_title_time", { lang: "en" })).toBe(
        [
          `#${urgentEarly.seq_id} Urgent early 2026-12-27 10:00`,
          `#${urgentLate.seq_id} Urgent late 2026-12-27 15:00`,
          `#${highSameClockA.seq_id} High clock A 2026-12-27`,
        ].join("\n"),
      );
      const emptyPage = run({ ...schedBase, offset: 10 });
      expect(emptyPage.resolved_answer_mode).toBe("id_title_time");
      expect(formatTerminalQueryResult(emptyPage, "id_title_time", { lang: "zh" })).toBe(
        "无匹配任务。",
      );

      const nonTerminal: TaskQueryInput[] = [
        dueListBase, // no sort
        { ...dueListBase, sort: "scheduled" }, // mismatch
        { ...dueListBase, sort: "priority_due" },
        { ...dueListBase, sort: "priority" },
        { ...dueListBase, sort: "due", search: "Extra" }, // ambiguous search
        { ...dueListBase, sort: "due", search: "Missing" }, // empty search
        { ...dueListBase, sort: "due", search: "Urgent early", offset: 1 }, // out-of-page hit
        { ...dueListBase, sort: "due", search: "   " }, // explicit blank search
        { ...dueListBase, sort: "due", answer_fields: ["id", "title", "time", "status"] }, // extra
      ];
      for (const q of nonTerminal) {
        expect(run(q).resolved_answer_mode).toBeUndefined();
      }

      expect(() => run({ ...dueListBase, sort: "due", result: "id_time" })).toThrow(
        /Conflicting output/,
      );
    } finally {
      db.close();
    }
  });

  test("supports strict 1-based inclusive rank_range up to 50 and rejects mixing with offset/limit", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const scope = workspaceScope(db, config);
      const created = Array.from({ length: 55 }, (_, i) =>
        createNode(db, {
          area_key: "oss",
          node_type: "task",
          title: `Item ${i + 1}`,
          privacy: "public",
        }),
      );
      const run = (input: TaskQueryInput) =>
        executeTaskQuery(db, input, { now, areaKey: "oss", scope });

      // Single item
      const single = run({ sort: "id", rank_range: { first: 3, last: 3 } });
      expect(single.total).toBe(55);
      expect(single.offset).toBe(2);
      expect(single.next_offset).toBe(3);
      expect(single.items.map((t) => t.seq_id)).toEqual(created.slice(2, 3).map((t) => t.seq_id));

      // Exceeds default 25 up to exact cap 50
      const full50 = run({ sort: "id", rank_range: { first: 1, last: 50 } });
      expect(full50.items).toHaveLength(50);
      expect(full50.offset).toBe(0);
      expect(full50.next_offset).toBe(50);

      // Middle slice & past end
      const mid = run({ sort: "id", rank_range: { first: 2, last: 5 } });
      expect(mid.offset).toBe(1);
      expect(mid.items.map((t) => t.seq_id)).toEqual(created.slice(1, 5).map((t) => t.seq_id));
      const past = run({ sort: "id", rank_range: { first: 60, last: 65 } });
      expect(past.total).toBe(55);
      expect(past.items).toEqual([]);
      expect(past.next_offset).toBeNull();

      let scopeCalls = 0;
      const countingScope = {
        node: () => {
          scopeCalls += 1;
          return true;
        },
      };
      const badCases: Array<[TaskQueryInput, RegExp]> = [
        [{ rank_range: { first: 1, last: 51 } }, /max 50/],
        [{ rank_range: { first: 5, last: 2 } }, /first.*<=.*last/],
        [{ rank_range: { first: 0, last: 2 } }, /positive safe integers/],
        [{ rank_range: { first: 1.5, last: 3 } }, /positive safe integers/],
        [{ rank_range: { first: 1, last: 5 }, offset: 0 }, /Conflicting pagination/],
        [{ rank_range: { first: 1, last: 5 }, limit: 5 }, /Conflicting pagination/],
      ];
      for (const [bad, pattern] of badCases) {
        expect(() => executeTaskQuery(db, bad, { now, scope: countingScope })).toThrow(pattern);
      }
      expect(scopeCalls).toBe(0);
    } finally {
      db.close();
    }
  });
});
