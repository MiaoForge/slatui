import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { addChecklistItem, getChecklistProgress } from "../../src/core/repos/checklists.ts";
import { createNode, getNodeById, listBoardTasks } from "../../src/core/repos/nodes.ts";
import { App } from "../../src/tui/App.tsx";

function createSeededDb() {
  const db = openDatabase({ dbPath: ":memory:" });
  const proj = createNode(db, {
    area_key: "research",
    node_type: "project",
    slug: "cvpr27",
    title: "CVPR 27",
  });
  const activeTask = createNode(db, {
    area_key: "research",
    parent_id: proj.id,
    node_type: "task",
    title: "Run ablation",
    kind: "exp",
    priority: "high",
    status: "backlog",
  });
  const doneTask = createNode(db, {
    area_key: "research",
    parent_id: proj.id,
    node_type: "task",
    title: "Finished baseline",
    kind: "paper",
    status: "done",
  });
  const deferredTask = createNode(db, {
    area_key: "life",
    node_type: "task",
    title: "Buy groceries",
    kind: "errand",
    defer_until: "2099-01-01T00:00:00.000Z",
  });
  const ossTask = createNode(db, {
    area_key: "oss",
    node_type: "task",
    title: "Fix lexer PR",
    kind: "pr",
    privacy: "public",
  });
  return { db, activeTask, doneTask, deferredTask, ossTask };
}

describe("tui/App headless rendering & interactions", () => {
  test("renders wide, medium, and narrow breakpoints cleanly", async () => {
    const config = ConfigSchema.parse({});
    const { db } = createSeededDb();

    const wide = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 140, height: 40 },
    );
    await wide.renderOnce();
    const wideFrame = wide.captureCharFrame();
    expect(wideFrame).toContain("Research");
    expect(wideFrame).toContain("OSS");
    expect(wideFrame).toContain("Life");
    expect(wideFrame).toContain("WAL · PRIVATE · IJKL");
    expect(wideFrame).toContain("?:cmd");
    expect(wideFrame).toContain("Run ablation");
    expect(wideFrame).toContain("Active 2");
    expect(wideFrame).toContain("Overdue 0");
    await wide.dispose();

    const medium = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 105, height: 35 },
    );
    await medium.renderOnce();
    const mediumFrame = medium.captureCharFrame();
    expect(mediumFrame).toContain("WAL · PRIVATE · IJKL");
    expect(mediumFrame).toContain("Run ablation");
    await medium.dispose();

    const narrow = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 75, height: 30 },
    );
    await narrow.renderOnce();
    const narrowFrame = narrow.captureCharFrame();
    expect(narrowFrame).toContain("WAL · PRIVATE · IJKL");
    expect(narrowFrame).toContain("RES(");
    expect(narrowFrame).toContain("Run ablation");
    await narrow.dispose();

    db.close();
  });

  test("handles g, Space, u, D, V, Enter/Esc, f, and / interactions", async () => {
    const config = ConfigSchema.parse({});
    const { db, activeTask } = createSeededDb();

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void) => {
        await act(async () => {
          fn();
        });
        await setup.renderOnce();
      };

      await setup.renderOnce();
      let frame = setup.captureCharFrame();
      expect(frame).toContain("Group: Area (g)");
      expect(frame).not.toContain("Finished baseline");
      expect(frame).not.toContain("Buy groceries");

      // D shows Done cards in Area view
      await step(() => setup.mockInput.pressKey("D", { shift: true }));
      frame = setup.captureCharFrame();
      expect(frame).toContain("Finished baseline");

      // V shows deferred tasks
      await step(() => setup.mockInput.pressKey("V", { shift: true }));
      frame = setup.captureCharFrame();
      expect(frame).toContain("Buy groceries");

      // Space advances active task status from backlog -> in_progress and persists to DB
      await step(() => setup.mockInput.pressKey(" "));
      expect(getNodeById(db, activeTask.id)?.status).toBe("in_progress");

      // u undoes status transition
      await step(() => setup.mockInput.pressKey("u"));
      expect(getNodeById(db, activeTask.id)?.status).toBe("backlog");

      // g toggles Area -> Status grouping
      await step(() => setup.mockInput.pressKey("g"));
      frame = setup.captureCharFrame();
      expect(frame).toContain("Group: Status (g)");
      expect(frame).toContain("Backlog");
      expect(frame).toContain("In Progress");

      // Enter opens Detail overlay; Esc closes it
      await step(() => setup.mockInput.pressEnter());
      frame = setup.captureCharFrame();
      expect(frame).toContain("Checklist (0/0)");
      await step(() => setup.mockInput.pressEscape());
      frame = setup.captureCharFrame();
      expect(frame).not.toContain("Checklist (0/0)");

      // f opens Scope overlay; g does not leak through while open; Esc closes it
      await step(() => setup.mockInput.pressKey("f"));
      frame = setup.captureCharFrame();
      expect(frame).toContain("Focus Scope");
      await step(() => setup.mockInput.pressKey("g"));
      await step(() => setup.mockInput.pressEscape());
      frame = setup.captureCharFrame();
      expect(frame).not.toContain("Focus Scope");

      // Select OSS area via Scope overlay: switches scope & keeps Status view
      await step(() => setup.mockInput.pressKey("f"));
      await step(() => setup.mockInput.pressArrow("down")); // research
      await step(() => setup.mockInput.pressArrow("down")); // oss
      await step(() => setup.mockInput.pressEnter());
      frame = setup.captureCharFrame();
      expect(frame).toContain("Scope: OSS");
      expect(frame).toContain("Fix lexer PR");
      expect(frame).not.toContain("Run ablation");

      // / opens Fuzzy Jump overlay; Esc closes it
      await step(() => setup.mockInput.pressKey("/"));
      frame = setup.captureCharFrame();
      expect(frame).toContain("Fuzzy Jump");
      await step(() => setup.mockInput.pressEscape());
      frame = setup.captureCharFrame();
      expect(frame).not.toContain("Fuzzy Jump");
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("L moves card across areas, clears cross-area parent_id, and keeps focus", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const resProj = createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "cvpr27",
      title: "CVPR 27",
    });
    const movingTask = createNode(db, {
      area_key: "research",
      parent_id: resProj.id,
      node_type: "task",
      title: "Move me to OSS",
      priority: "med",
      status: "backlog",
    });
    // Higher-priority task already sitting at top of OSS column
    createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Existing urgent OSS",
      priority: "urgent",
      status: "in_progress",
    });

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void) => {
        await act(async () => {
          fn();
        });
        await setup.renderOnce();
      };

      await setup.renderOnce();
      await step(() => setup.mockInput.pressKey("L", { shift: true }));

      const moved = getNodeById(db, movingTask.id);
      expect(moved?.area_key).toBe("oss");
      expect(moved?.parent_id).toBeNull();

      // Focus should still follow movingTask (not jump to Existing urgent OSS)
      await step(() => setup.mockInput.pressEnter());
      const frame = setup.captureCharFrame();
      expect(frame).toContain(`#${movingTask.seq_id} Move me to OSS`);
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("Quick Capture creates card in focused area and focuses it", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Urgent WIP blocker",
      priority: "urgent",
      status: "in_progress",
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
      await step(() => setup.mockInput.pressKey("a"));
      await step(() => setup.mockInput.typeText("Captured draft #exp"));
      await step(() => setup.mockInput.pressEnter());

      const tasks = listBoardTasks(db, { areaKey: "research" });
      const created = tasks.find((t) => t.title === "Captured draft");
      expect(created).toBeDefined();
      expect(created?.kind).toBe("exp");

      // Focus should land on the newly created task
      await step(() => setup.mockInput.pressEnter());
      const frame = setup.captureCharFrame();
      expect(frame).toContain(`#${created?.seq_id} Captured draft`);
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("Fuzzy Jump targets exact task even when a hidden deferred card sorts ahead", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    // Hidden deferred task in same area with higher priority (would sit at row 0 if included)
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Hidden deferred WIP",
      priority: "urgent",
      status: "in_progress",
      defer_until: "2099-01-01T00:00:00.000Z",
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Visible first",
      priority: "high",
      status: "backlog",
    });
    const target = createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Jump target zeta",
      priority: "low",
      status: "backlog",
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
      await step(() => setup.mockInput.pressKey("/"));
      await step(() => setup.mockInput.typeText("zeta"));
      await step(() => setup.mockInput.pressEnter());

      // Pressing Enter opens detail for the focused card — must match target exactly
      await step(() => setup.mockInput.pressEnter());
      const frame = setup.captureCharFrame();
      expect(frame).toContain(`#${target.seq_id} Jump target zeta`);
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("DetailOverlay toggles checklist, cycles status, and cycles priority with persistence", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const task = createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Detail mutations",
      status: "backlog",
      priority: "med",
    });
    addChecklistItem(db, task.id, "First step");

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void) => {
        await act(async () => {
          fn();
        });
        await setup.renderOnce();
      };

      await setup.renderOnce();
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("Checklist (0/1)");

      await step(() => setup.mockInput.pressKey(" "));
      expect(getChecklistProgress(db, task.id)).toEqual({ done: 1, total: 1 });
      expect(setup.captureCharFrame()).toContain("Checklist (1/1)");

      await step(() => setup.mockInput.pressKey("s"));
      expect(getNodeById(db, task.id)?.status).toBe("in_progress");

      await step(() => setup.mockInput.pressKey("p"));
      expect(getNodeById(db, task.id)?.priority).toBe("high");
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("TaskCard truncates long meta line before !H without wrapping and renders scheduled_at countdown for meetings", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const proj = createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "zephyr-collab",
      title: "Zephyr Collab",
    });
    const meeting = createNode(db, {
      area_key: "research",
      parent_id: proj.id,
      node_type: "task",
      title: "ZTE 第一期验收",
      kind: "meet",
      priority: "high",
      status: "backlog",
      scheduled_at: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000 - 3600 * 1000).toISOString(),
    });
    addChecklistItem(db, meeting.id, "准备验收 slides", true);
    addChecklistItem(db, meeting.id, "准备项目介绍", false);

    // Medium 105-col viewport: 3 Area columns where narrow meta line previously collided with !H.
    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 105, height: 30, kittyKeyboard: true },
    );

    try {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      // Never wrap 0/!H or 1/!H across !H on a tight medium column
      expect(frame).not.toMatch(/\/!H/);
      expect(frame).toContain("@zephyr");
      expect(frame).toContain("[meet]");
      expect(frame).toContain("2d");
      expect(frame).toContain("!H");
    } finally {
      await setup.dispose();
    }

    // Wide 140-col Status Board renders TaskCard with scheduled_at countdown (2d) and checklist progress (1/2) without wrapping !H
    const wide = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 140, height: 30, kittyKeyboard: true },
    );
    try {
      await wide.renderOnce();
      await act(async () => {
        wide.mockInput.pressKey("g");
      });
      await wide.renderOnce();
      const wideFrame = wide.captureCharFrame();
      expect(wideFrame).toContain("2d");
      expect(wideFrame).toContain("1/2");
      expect(wideFrame).not.toMatch(/\/!H/);
    } finally {
      await wide.dispose();
      db.close();
    }
  });

  test("DetailOverlay keeps Due, At, and Waiting unclipped on a 30-row terminal", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const task = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "合并 PR #142：SQLite WAL 竞态修复",
      kind: "pr",
      priority: "high",
      status: "waiting",
      blocker_note: "等待 maintainer review",
      due_at: new Date("2026-12-23T15:59:59.000Z").toISOString(),
      scheduled_at: new Date("2026-12-21T07:00:00.000Z").toISOString(),
      privacy: "public",
    });
    for (let i = 1; i <= 8; i += 1) {
      addChecklistItem(db, task.id, `Step ${i}`, i === 1);
    }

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
      // Navigate to OSS column and open DetailOverlay
      await step(() => setup.mockInput.pressKey("l"));
      await step(() => setup.mockInput.pressEnter());
      const frame = setup.captureCharFrame();
      expect(frame).toContain("At:");
      expect(frame).toContain("Due:");
      expect(frame).toContain("Waiting");
      expect(frame).toContain("等待 maintainer review");
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("scrollable BoardView never wraps long CJK TaskCard titles and renders medium overflow rail 1> on one line", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    for (let i = 1; i <= 10; i += 1) {
      createNode(db, {
        area_key: "research",
        node_type: "task",
        title: `补充延迟与显存对比消融实验报告第${i}轮详细分析数据`,
        kind: "exp",
        priority: "med",
        status: i <= 6 ? "backlog" : i <= 8 ? "in_progress" : "waiting",
      });
    }
    createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Fix done issue",
      kind: "bug",
      status: "done",
      privacy: "public",
    });

    // Scrollable wide BoardView (10 cards exceed height 26)
    const wide = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 120, height: 26, kittyKeyboard: true },
    );
    try {
      await wide.renderOnce();
      const lines = wide.captureCharFrame().split("\n");
      // No line should start a wrapped orphan ellipsis inside a card
      const orphanEllipsis = lines.filter((l) => /[│┃]\s+…/.test(l));
      expect(orphanEllipsis).toHaveLength(0);
    } finally {
      await wide.dispose();
    }

    // Medium 112-col Status Group shows 3 columns + right overflow rail "1>" on one line
    const medium = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 112, height: 30, kittyKeyboard: true },
    );
    try {
      await medium.renderOnce();
      await act(async () => {
        medium.mockInput.pressKey("g");
      });
      await medium.renderOnce();
      const frame = medium.captureCharFrame();
      expect(frame).toContain("1>");
    } finally {
      await medium.dispose();
      db.close();
    }
  });

  test("Area Board renders cohesive Project Group Card with DDL, stage counts, row navigation, Space/Enter, and Status inherited DDL + waiting date", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const proj = createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "icml-2027",
      title: "ICML 2027 投稿冲刺",
    });
    const expStage = createNode(db, {
      node_type: "stage",
      parent_id: proj.id,
      title: "实验阶段",
      sort_order: 10,
    });
    const writeStage = createNode(db, {
      node_type: "stage",
      parent_id: proj.id,
      title: "写作阶段",
      sort_order: 20,
    });
    const t1 = createNode(db, {
      node_type: "task",
      parent_id: expStage.id,
      title: "跑消融实验与显存对比",
      kind: "exp",
      priority: "high",
      status: "backlog",
      sort_order: 10,
    });
    createNode(db, {
      node_type: "task",
      parent_id: expStage.id,
      title: "整理基线复现表格",
      kind: "exp",
      priority: "med",
      status: "backlog",
      sort_order: 20,
    });
    createNode(db, {
      node_type: "task",
      parent_id: writeStage.id,
      title: "完善 Method 章节",
      kind: "paper",
      priority: "high",
      status: "backlog",
      sort_order: 10,
    });
    const t4 = createNode(db, {
      node_type: "task",
      parent_id: writeStage.id,
      title: "重绘系统架构图并校对",
      kind: "paper",
      priority: "med",
      status: "backlog",
      sort_order: 20,
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "导师组会确认投稿方向",
      kind: "meet",
      status: "waiting",
      blocker_note: "等待导师确认时间",
      scheduled_at: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const ddlDate = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000 - 3600 * 1000).toISOString();
    db.prepare(
      `INSERT INTO milestones (id, area_key, project_id, venue, phase, label, deadline_at, timezone, source, locked, status, created_at, updated_at)
       VALUES ('ms-icml', 'research', ?1, 'ICML 2027', 'full', 'Full Paper', ?2, 'AoE', 'conference', 0, 'upcoming', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')`,
    ).run(proj.id, ddlDate);

    // Wide 160x34 check
    const wide = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 160, height: 34, kittyKeyboard: true },
    );
    try {
      const step = async (fn: () => void) => {
        await act(async () => {
          fn();
        });
        await wide.renderOnce();
      };
      await wide.renderOnce();
      let frame = wide.captureCharFrame();
      // Cohesive project group card content & header DDL summary
      expect(frame).toContain("◆ @icml-2027");
      expect(frame).toContain("0/4");
      expect(frame).toContain("DDL ICML 2027 ·");
      expect(frame).toContain("▸ 实验阶段 (0/2)");
      expect(frame).toContain("▸ 写作阶段 (0/2)");
      expect(frame).toContain("due 2d");
      expect(frame).not.toContain("4 active");
      // Waiting meeting card keeps BOTH its meeting date/countdown AND wait:
      expect(frame).toContain("wait:");
      expect(frame).toContain("2d");
      // Zero wrapped orphan ellipsis inside cards
      expect(frame.split("\n").filter((l) => /[│┃]\s+…/.test(l))).toHaveLength(0);

      // Navigate into project card: row 0 is waiting meeting, row 1 is t1 (expStage)
      await step(() => wide.mockInput.pressKey("k"));
      await step(() => wide.mockInput.pressEnter());
      frame = wide.captureCharFrame();
      expect(frame).toContain(`#${t1.seq_id}`);
      expect(frame).toContain("跑消融实验与显存对比");
      await step(() => wide.mockInput.pressEscape());

      // Cycle t1 status backlog -> in_progress -> waiting -> done via Space and confirm 1/4!
      await step(() => wide.mockInput.pressKey(" "));
      await step(() => wide.mockInput.pressKey(" "));
      await step(() => wide.mockInput.pressKey(" "));
      frame = wide.captureCharFrame();
      expect(getNodeById(db, t1.id)?.status).toBe("done");
      expect(frame).toContain("1/4");

      // Switch to Status Board (g) -> project cards show inherited `◆` project deadline
      await step(() => wide.mockInput.pressKey("g"));
      frame = wide.captureCharFrame();
      expect(frame).toContain("◆");
      expect(frame).toContain(`#${t4.seq_id}`);
      expect(frame).toContain("40d");
    } finally {
      await wide.dispose();
    }

    // Medium 112x30 check: zero CJK wrapping & compact DDL shown
    const medium = await testRender(
      <App db={db} dbPath=":memory:" config={config} onQuit={() => {}} />,
      { width: 112, height: 30, kittyKeyboard: true },
    );
    try {
      await medium.renderOnce();
      const medFrame = medium.captureCharFrame();
      expect(medFrame).toContain("◆ @icml-2027");
      expect(medFrame).toContain("DDL ");
      expect(medFrame.split("\n").filter((l) => /[│┃]\s+…/.test(l))).toHaveLength(0);
    } finally {
      await medium.dispose();
      db.close();
    }
  });
});

for (const width of [80, 100, 140]) {
  test(`first capture and searchable help at ${width}x24`, async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={ConfigSchema.parse({})} onQuit={() => {}} />,
      { width, height: 24 },
    );
    try {
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("a:add");
      expect(setup.captureCharFrame()).toContain("Add your first task");
      expect(setup.captureCharFrame()).toContain("Ctrl+K");
      expect(setup.captureCharFrame()).toContain("Ctrl+R");
      await act(async () => setup.mockInput.pressKey("a"));
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("@cvpr27");
      await act(async () => setup.mockInput.typeText("Write notes"));
      await act(async () => setup.mockInput.pressEnter());
      await setup.renderOnce();
      expect(listBoardTasks(db)[0]?.title).toBe("Write notes");
      expect(setup.captureCharFrame()).not.toContain("Add your first task");
      await act(async () => setup.mockInput.pressKey("?"));
      await act(async () => setup.mockInput.typeText("archive"));
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("archive-done");
      expect(setup.captureCharFrame()).toContain("Archive completed tasks");
      expect(setup.captureCharFrame()).not.toContain("Fuzzy Jump");
    } finally {
      await setup.dispose();
      db.close();
    }
  });
}

test("112-column cards keep progress and priority readable in one line", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  const project = createNode(db, {
    area_key: "research",
    node_type: "project",
    slug: "paper27",
    title: "Paper",
  });
  const task = createNode(db, {
    parent_id: project.id,
    area_key: "research",
    node_type: "task",
    kind: "exp",
    title: "核对消融表",
    priority: "high",
    due_at: new Date(Date.now() + 6 * 3600_000).toISOString(),
  });
  for (const title of ["First", "Second", "Third"]) addChecklistItem(db, task.id, title);
  const setup = await testRender(
    <App db={db} dbPath=":memory:" config={ConfigSchema.parse({})} onQuit={() => {}} />,
    { width: 112, height: 24 },
  );
  try {
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("@paper27");
    expect(frame).toMatch(/核对消融表 +!H/);
    expect(frame).toMatch(/\[exp\].*0\/3/);
  } finally {
    await setup.dispose();
    db.close();
  }
});

for (const width of [80, 100, 140]) {
  test(`board follows keyboard focus with long CJK titles at ${width}x24`, async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    for (let i = 0; i < 12; i++)
      createNode(db, {
        node_type: "task",
        title: `条目${i} 跨页面长任务标题与中文显示宽度测试`,
        area_key: "research",
      });
    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={ConfigSchema.parse({})} onQuit={() => {}} />,
      { width, height: 24 },
    );
    try {
      await setup.renderOnce();
      for (let i = 0; i < 11; i++) {
        await act(async () => setup.mockInput.pressKey("k"));
        await setup.renderOnce();
      }
      const current = setup.captureCharFrame();
      expect(current).toContain("条目11");
      await act(async () => setup.mockInput.pressKey("2"));
      await setup.renderOnce();
      await act(async () => setup.mockInput.pressKey("1"));
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("条目11");
    } finally {
      await setup.dispose();
      db.close();
    }
  });
}

for (const width of [80, 100, 140]) {
  test(`board follows keyboard focus inside grouped project card at ${width}x24`, async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const proj = createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "grp27",
      title: "Grouped Project",
    });
    for (let i = 0; i < 24; i++) {
      createNode(db, {
        parent_id: proj.id,
        area_key: "research",
        node_type: "task",
        title: `Task${i}`,
      });
    }
    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={ConfigSchema.parse({})} onQuit={() => {}} />,
      { width, height: 24 },
    );
    try {
      await setup.renderOnce();
      for (let i = 0; i < 23; i++) {
        await act(async () => setup.mockInput.pressArrow("down"));
        await setup.renderOnce();
      }
      expect(setup.captureCharFrame()).toContain("Task23");
    } finally {
      await setup.dispose();
      db.close();
    }
  });
}

test("100-column waiting and project cards omit low-priority tokens instead of clipping mid-token", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  const now = new Date();
  const due4d = new Date(now.getTime() + 4 * 86_400_000).toISOString();
  const waitingTask = createNode(db, {
    area_key: "research",
    node_type: "task",
    kind: "exp",
    priority: "high",
    status: "waiting",
    title: "核对消融表与定稿内容",
    due_at: due4d,
  });
  addChecklistItem(db, waitingTask.id, "Step 1", true);
  addChecklistItem(db, waitingTask.id, "Step 2", false);
  const proj = createNode(db, {
    area_key: "research",
    node_type: "project",
    slug: "atlas",
    title: "星图论文",
  });
  createNode(db, {
    parent_id: proj.id,
    area_key: "research",
    node_type: "task",
    kind: "paper",
    priority: "urgent",
    title: "更新对照实验表格",
    due_at: new Date(now.getTime() + 3 * 86_400_000).toISOString(),
  });
  const setup = await testRender(
    <App db={db} dbPath=":memory:" config={ConfigSchema.parse({})} onQuit={() => {}} />,
    { width: 100, height: 24 },
  );
  try {
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("wait:<…");
    expect(frame).toContain("1/2");
    expect(frame).not.toMatch(/· \d…/);
  } finally {
    await setup.dispose();
    db.close();
  }
});
