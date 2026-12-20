import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import {
  isConferenceWatched,
  listConferenceChanges,
  recordConferenceChange,
  upsertCatalogEntry,
  watchConference,
} from "../../src/core/repos/conferences.ts";
import {
  bindProjectToConference,
  listMilestones,
  listProjectSubmissions,
  updateMilestone,
} from "../../src/core/repos/milestones.ts";
import { createNode, listNodes } from "../../src/core/repos/nodes.ts";
import { App } from "../../src/tui/App.tsx";

function seedDb() {
  const db = openDatabase({ dbPath: ":memory:" });
  const cvpr = upsertCatalogEntry(db, {
    id: "ccfddl:cvpr27:main",
    source: "ccfddl",
    conf_key: "CVPR",
    title: "CVPR",
    description: "Computer Vision",
    sub: "CV",
    rank_ccf: "A",
    rank_core: "A*",
    rank_thcpl: null,
    year: 2027,
    edition_id: "cvpr27",
    round_key: "main",
    round_label: "",
    timezone: "AoE",
    abstract_at: null,
    deadline_at: "2026-12-28T11:59:59.000Z",
    rebuttal_at: null,
    decision_at: null,
    is_tbd: false,
    date_text: "",
    place: "",
    link: "https://cvpr.thecvf.com",
    raw_hash: "h1",
  });
  upsertCatalogEntry(db, {
    id: "ccfddl:iccv27:main",
    source: "ccfddl",
    conf_key: "ICCV",
    title: "ICCV",
    description: "International Conference on Computer Vision",
    sub: "CV",
    rank_ccf: "A",
    rank_core: "A*",
    rank_thcpl: null,
    year: 2027,
    edition_id: "iccv27",
    round_key: "main",
    round_label: "",
    timezone: "AoE",
    abstract_at: null,
    deadline_at: "2027-03-08T11:59:59.000Z",
    rebuttal_at: null,
    decision_at: null,
    is_tbd: false,
    date_text: "",
    place: "",
    link: "https://iccv.thecvf.com",
    raw_hash: "h2",
  });

  const proj = createNode(db, {
    area_key: "research",
    node_type: "project",
    slug: "paper1",
    title: "Paper One",
  });
  const task = createNode(db, {
    node_type: "task",
    parent_id: proj.id,
    title: "Draft method",
    kind: "paper",
    due_at: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
  });

  watchConference(db, "CVPR");
  recordConferenceChange(db, {
    conf_key: "CVPR",
    catalog_id: cvpr.id,
    change_type: "DEADLINE_MOVED",
    summary: "CVPR 2027: deadline moved +2d",
  });

  return { db, proj, task, cvpr };
}

describe("tui/Tree & Radar headless interactions", () => {
  test("switches 1 -> 2 -> 3 -> 1 in wide (140x40) and narrow (85x30) viewports", async () => {
    const config = ConfigSchema.parse({});
    const { db } = seedDb();

    for (const [width, height] of [
      [140, 40],
      [85, 30],
    ] as const) {
      const setup = await testRender(
        <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
        { width, height, kittyKeyboard: true },
      );
      try {
        const step = async (fn: () => void) => {
          await act(async () => {
            fn();
          });
          await setup.renderOnce();
        };

        await setup.renderOnce();
        expect(setup.captureCharFrame()).toContain("Draft method");

        await step(() => setup.mockInput.pressKey("2"));
        const treeFrame = setup.captureCharFrame();
        expect(treeFrame).toContain("Tree");
        if (width >= 110) {
          expect(treeFrame).toContain("Scope Inspector");
        }

        await step(() => setup.mockInput.pressKey("3"));
        const radarFrame = setup.captureCharFrame();
        expect(radarFrame).toContain("Active Hard Deadlines");
        if (width >= 100) {
          expect(radarFrame).toContain("Watched Conferences");
          expect(radarFrame).toContain("Today & Next 7d Agenda");
        }

        await step(() => setup.mockInput.pressKey("1"));
        const backToBoard = setup.captureCharFrame();
        expect(backToBoard).toContain(width >= 90 ? "Group: Area (g)" : "Area · All");
      } finally {
        await setup.dispose();
      }
    }

    db.close();
  });

  test("Tree supports j/l fold/expand, n child creation, project Enter->Board scope, and task DetailOverlay", async () => {
    const config = ConfigSchema.parse({});
    const { db, proj } = seedDb();
    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void | Promise<void>) => {
        await act(async () => {
          await fn();
        });
        await setup.renderOnce();
      };

      await setup.renderOnce();
      await step(() => setup.mockInput.pressKey("2"));
      expect(setup.captureCharFrame()).toContain("Draft method");

      // Collapse Research area (index 0) with j (ijkl left), verify child disappears, expand with l
      await step(() => setup.mockInput.pressKey("j"));
      expect(setup.captureCharFrame()).not.toContain("Paper One");
      await step(() => setup.mockInput.pressKey("l"));
      expect(setup.captureCharFrame()).toContain("Paper One");

      // Move to Paper One (index 1) with k (ijkl down) and create Stage with n
      await step(() => setup.mockInput.pressKey("k"));
      await step(() => setup.mockInput.pressKey("n"));
      await step(() => setup.mockInput.typeText("Ablations"));
      await step(() => setup.mockInput.pressEnter());
      expect(listNodes(db, { parentId: proj.id, nodeType: "stage" }).map((s) => s.title)).toEqual([
        "Ablations",
      ]);

      // Enter on Project jumps back to Board with Scope @paper1 + Status grouping
      await step(() => setup.mockInput.pressEnter());
      const boardFrame = setup.captureCharFrame();
      expect(boardFrame).toContain("Group: Status (g)");
      expect(boardFrame).toContain("Scope: @paper1");

      // Go back to Tree: rows are [Research, @paper1, Ablations(stage), Draft method(task)]
      await step(() => setup.mockInput.pressKey("2"));
      await step(() => setup.mockInput.pressKey("k")); // Ablations stage
      await step(() => setup.mockInput.pressKey("k")); // Draft method task
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("Checklist (0/0)");
      await step(() => setup.mockInput.pressEscape());
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("Tree inherits private parent privacy under public OSS area and auto-expands collapsed parent", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const secretOss = createNode(db, {
      area_key: "oss",
      node_type: "project",
      slug: "secret-oss",
      title: "Secret OSS",
      privacy: "private",
    });

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void | Promise<void>) => {
        await act(async () => {
          await fn();
        });
        await setup.renderOnce();
      };

      await setup.renderOnce();
      await step(() => setup.mockInput.pressKey("2"));
      // rows: [Research, OSS, @secret-oss, Life]
      await step(() => setup.mockInput.pressKey("k")); // OSS
      await step(() => setup.mockInput.pressKey("k")); // @secret-oss
      await step(() => setup.mockInput.pressKey("n"));
      await step(() => setup.mockInput.typeText("Internal stage"));
      await step(() => setup.mockInput.pressEnter());

      const stage = listNodes(db, { parentId: secretOss.id, nodeType: "stage" })[0];
      expect(stage?.privacy).toBe("private");

      // Collapse @secret-oss with j (ijkl left), then quick-capture a task inside it -> inherits private & auto-expands
      await step(() => setup.mockInput.pressKey("j"));
      const collapsedFrame = setup.captureCharFrame();
      expect(collapsedFrame).toContain("▸ @secret-oss");
      expect(collapsedFrame).not.toContain("· Internal stage");
      await step(() => setup.mockInput.pressKey("a"));
      await step(() => setup.mockInput.typeText("Hidden draft"));
      await step(() => setup.mockInput.pressEnter());

      const task = listNodes(db, { parentId: secretOss.id, nodeType: "task" })[0];
      expect(task?.privacy).toBe("private");
      expect(setup.captureCharFrame()).toContain("▾ @secret-oss");
      expect(setup.captureCharFrame()).toContain("Hidden draft");
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("Radar shows edition year, unwatching last item lets k move up, bind/retarget guard, and ProjectBind window", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const cvpr = upsertCatalogEntry(db, {
      id: "ccfddl:cvpr27:main",
      source: "ccfddl",
      conf_key: "CVPR",
      title: "CVPR",
      description: "",
      sub: "CV",
      rank_ccf: "A",
      rank_core: "A*",
      rank_thcpl: null,
      year: 2027,
      edition_id: "cvpr27",
      round_key: "main",
      round_label: "",
      timezone: "AoE",
      abstract_at: "2026-12-20T11:59:59.000Z",
      deadline_at: "2026-12-28T11:59:59.000Z",
      rebuttal_at: null,
      decision_at: null,
      is_tbd: false,
      date_text: "",
      place: "",
      link: "",
      raw_hash: "h1",
    });

    // Seed 14 extra conferences so ProjectBindOverlay retarget-conf triggers sliding window
    for (let i = 1; i <= 14; i++) {
      upsertCatalogEntry(db, {
        id: `ccfddl:conf${i}:main`,
        source: "ccfddl",
        conf_key: `CONF${String(i).padStart(2, "0")}`,
        title: `Conf ${i}`,
        description: "",
        sub: "AI",
        rank_ccf: "B",
        rank_core: null,
        rank_thcpl: null,
        year: 2027,
        edition_id: `conf${i}`,
        round_key: "main",
        round_label: "",
        timezone: "AoE",
        abstract_at: null,
        deadline_at: `2027-02-${String(i).padStart(2, "0")}T11:59:59.000Z`,
        rebuttal_at: null,
        decision_at: null,
        is_tbd: false,
        date_text: "",
        place: "",
        link: "",
        raw_hash: `hc${i}`,
      });
    }

    const proj = createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "p1",
      title: "P1",
    });
    const bound = bindProjectToConference(db, proj.id, cvpr.id);
    // Lock ONLY the secondary phase (Full); primary (Abstract) stays unlocked
    const fullMs = bound.milestones.find((m) => m.phase === "full");
    if (fullMs) updateMilestone(db, fullMs.id, { locked: true });

    watchConference(db, "CONF01");
    watchConference(db, "CONF02");

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void | Promise<void>) => {
        await act(async () => {
          await fn();
        });
        await setup.renderOnce();
      };

      await setup.renderOnce();
      await step(() => setup.mockInput.pressKey("3"));

      // Primary Abstract is unlocked so row-level [LOCKED] must NOT appear despite Full being locked
      const initFrame = setup.captureCharFrame();
      expect(initFrame).toContain("CVPR '27");
      expect(initFrame).not.toContain("[LOCKED]");

      // Press L toggles Abstract lock ON -> [LOCKED] appears and toast names Abstract
      await step(() => setup.mockInput.pressKey("L", { shift: true }));
      expect(setup.captureCharFrame()).toContain("[LOCKED]");
      expect(setup.captureCharFrame()).toContain("Abstract");

      // Retarget overlay shows range indicator when >10 conferences available, and moving past row 10 keeps highlight visible
      await step(() => setup.mockInput.pressKey("R", { shift: true }));
      expect(setup.captureCharFrame()).toContain("/14)");
      for (let i = 0; i < 12; i++) {
        await step(() => setup.mockInput.pressKey("k"));
      }
      expect(setup.captureCharFrame()).toContain("CONF13");
      await step(() => setup.mockInput.pressEscape());

      // Watched pane: sorted [CONF01, CONF02, CVPR]. Unwatch CVPR (index 2), then press i (up) -> must move to CONF01
      await step(() => setup.mockInput.pressTab());
      await step(() => setup.mockInput.pressKey("k")); // CONF02
      await step(() => setup.mockInput.pressKey("k")); // CVPR
      await step(() => setup.mockInput.pressKey("w")); // unwatch CVPR -> list is [CONF01, CONF02], clamped at index 1
      await step(() => setup.mockInput.pressKey("i")); // must move up to index 0 (CONF01)
      await step(() => setup.mockInput.pressKey("w")); // unwatches CONF01
      expect(isConferenceWatched(db, "CONF01")).toBe(false);
      expect(isConferenceWatched(db, "CONF02")).toBe(true);

      // Re-watch CVPR through ConfBrowser (first item sorted by deadline): retarget-project excludes P1
      await step(() => setup.mockInput.pressKey("c"));
      await step(() => setup.mockInput.pressKey("w"));
      await step(() => setup.mockInput.pressEscape());
      await step(() => setup.mockInput.pressKey("k")); // move to CVPR
      await step(() => setup.mockInput.pressKey("R", { shift: true }));
      expect(setup.captureCharFrame()).toContain("(no matching options)");
      await step(() => setup.mockInput.pressEscape());

      // Press b on already-bound P1 -> friendly toast without internal function name
      await step(() => setup.mockInput.pressKey("b"));
      await step(() => setup.mockInput.pressEnter());
      const toastFrame = setup.captureCharFrame();
      expect(toastFrame).toContain("Already bound");
      expect(toastFrame).not.toContain("retargetProjectConference");
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("Radar supports Tab panes, ConfBrowser w toggle, bind, retarget, L lock, x ack, Agenda Detail, and injected syncRunner", async () => {
    const config = ConfigSchema.parse({});
    const { db, proj } = seedDb();
    let syncCalls = 0;

    const setup = await testRender(
      <App
        db={db}
        dbPath=":memory:"
        config={config}
        syncRunner={async (targetDb) => {
          syncCalls += 1;
          upsertCatalogEntry(targetDb, {
            id: "ccfddl:eccv27:main",
            source: "ccfddl",
            conf_key: "ECCV",
            title: "ECCV",
            description: "European CV",
            sub: "CV",
            rank_ccf: "B",
            rank_core: "A",
            rank_thcpl: null,
            year: 2027,
            edition_id: "eccv27",
            round_key: "main",
            round_label: "",
            timezone: "AoE",
            abstract_at: null,
            deadline_at: "2027-04-01T11:59:59.000Z",
            rebuttal_at: null,
            decision_at: null,
            is_tbd: false,
            date_text: "",
            place: "",
            link: "",
            raw_hash: "h3",
          });
          return {
            fetched: true,
            notModified: false,
            upserted: 1,
            customCount: 0,
            changes: [],
            milestonesUpdated: 0,
            milestonesCreated: 0,
            milestonesSkippedLocked: 0,
            etag: '"mock-etag"',
            syncedAt: "2026-12-19T03:00:00.000Z",
          };
        }}
        onQuit={() => {}}
      />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void | Promise<void>) => {
        await act(async () => {
          await fn();
        });
        await setup.renderOnce();
      };

      await setup.renderOnce();
      await step(() => setup.mockInput.pressKey("3"));

      // Trigger offline syncRunner with s
      await step(() => setup.mockInput.pressKey("s"));
      expect(syncCalls).toBe(1);

      // Open ConfBrowser with c, toggle watch on ICCV (sorted by deadline: CVPR, ICCV, ECCV)
      await step(() => setup.mockInput.pressKey("c"));
      expect(setup.captureCharFrame()).toContain("Conference Browser");
      await step(() => setup.mockInput.pressKey("k")); // ICCV
      await step(() => setup.mockInput.pressKey("w"));
      expect(isConferenceWatched(db, "ICCV")).toBe(true);
      await step(() => setup.mockInput.pressKey("w"));
      expect(isConferenceWatched(db, "ICCV")).toBe(false);
      await step(() => setup.mockInput.pressEscape());

      // Tab to Watched pane: ack changes with x, bind Paper One to CVPR with b
      await step(() => setup.mockInput.pressTab());
      await step(() => setup.mockInput.pressKey("x"));
      expect(listConferenceChanges(db, { onlyUnacknowledged: true })).toHaveLength(0);

      await step(() => setup.mockInput.pressKey("b"));
      expect(setup.captureCharFrame()).toContain("Bind Project");
      await step(() => setup.mockInput.pressEnter());
      expect(
        listProjectSubmissions(db, proj.id).some(
          (s) => s.is_active && s.venue_label === "CVPR '27",
        ),
      ).toBe(true);

      // Tab to Agenda pane and open Task DetailOverlay with Enter
      await step(() => setup.mockInput.pressTab());
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("Checklist (0/0)");
      await step(() => setup.mockInput.pressEscape());

      // Tab back to Milestones pane: toggle lock with L, then retarget to ICCV with R
      await step(() => setup.mockInput.pressTab());
      await step(() => setup.mockInput.pressKey("L", { shift: true }));
      expect(listMilestones(db, { projectId: proj.id })[0]?.locked).toBe(true);

      await step(() => setup.mockInput.pressKey("R", { shift: true }));
      expect(setup.captureCharFrame()).toContain("Retarget @paper1");
      // First available other conference in list sorted by deadline is ICCV '27
      await step(() => setup.mockInput.pressEnter());
      const activeSub = listProjectSubmissions(db, proj.id).find((s) => s.is_active);
      expect(activeSub?.venue_label).toBe("ICCV '27");
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("TreeView truncates long CJK project rows cleanly and shows At/Repeat in Scope Inspector", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const proj = createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "icml-2027-long-project-slug",
      title: "ICML 2027 超大规模多模态视觉语言模型投稿冲刺计划与实验验证",
    });
    createNode(db, {
      area_key: "research",
      parent_id: proj.id,
      node_type: "task",
      title: "每周组会同步进度",
      kind: "meet",
      scheduled_at: new Date("2026-12-22T07:00:00.000Z").toISOString(),
      recurrence: "weekly",
    });

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 120, height: 30, kittyKeyboard: true },
    );
    try {
      const step = async (fn: () => void) => {
        await act(async () => {
          fn();
        });
        await setup.renderOnce();
      };
      await setup.renderOnce();
      await step(() => setup.mockInput.pressKey("2"));

      const treeLines = setup.captureCharFrame().split("\n");
      // Long CJK project row must not wrap an orphan ellipsis onto column 0 / border start
      expect(treeLines.some((line) => line.includes("…"))).toBe(true);
      expect(treeLines.filter((line) => /^│\s*…/.test(line))).toHaveLength(0);
      expect(treeLines.filter((line) => /^│\s*202/.test(line))).toHaveLength(0);

      // Navigate down: Area (0) -> Project (1) -> Task (2)
      await step(() => setup.mockInput.pressKey("k"));
      await step(() => setup.mockInput.pressKey("k"));
      const inspectorFrame = setup.captureCharFrame();
      expect(inspectorFrame).toContain("At:");
      expect(inspectorFrame).toContain("Repeat: +weekly");
    } finally {
      await setup.dispose();
      db.close();
    }
  });
});
