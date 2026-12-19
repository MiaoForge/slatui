import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { loadConfig } from "../../src/config/loader.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { createNode, getNodeById, listBoardTasks } from "../../src/core/repos/nodes.ts";
import { App } from "../../src/tui/App.tsx";
import { filterCommands, getBuiltinCommands } from "../../src/tui/state/commands.ts";
import { resolveKeymap, validateKeymapConflicts } from "../../src/tui/state/keymap.ts";

describe("tui/Command Palette, Config Overlay, Keymap, Edit & Archive", () => {
  test("keymap preset resolution and conflict validation", () => {
    const ijkl = resolveKeymap(ConfigSchema.parse({}).keybindings);
    expect(ijkl.preset).toBe("ijkl");
    expect(ijkl.nav_up).toBe("i");
    expect(ijkl.nav_down).toBe("k");
    expect(ijkl.nav_left).toBe("j");
    expect(ijkl.nav_right).toBe("l");
    expect(ijkl.move_left).toBe("J");
    expect(ijkl.move_right).toBe("L");
    expect(ijkl.nav_sources.nav_up).toBe("preset");

    const vim = resolveKeymap(
      ConfigSchema.parse({ keybindings: { preset: "vim", nav_up: "w" } }).keybindings,
    );
    expect(vim.nav_up).toBe("w");
    expect(vim.nav_down).toBe("j");
    expect(vim.nav_left).toBe("h");
    expect(vim.move_left).toBe("H");
    expect(vim.nav_sources.nav_up).toBe("custom");
    expect(vim.nav_sources.nav_down).toBe("preset");

    const conflict = validateKeymapConflicts(
      ConfigSchema.parse({ keybindings: { edit: "a" } }).keybindings,
    );
    expect(conflict).toContain("conflict");

    const cmds = getBuiltinCommands(ijkl);
    expect(filterCommands(cmds, "cfg")).toEqual([]);
    expect(filterCommands(cmds, "settings")[0]?.id).toBe("config");
    expect(filterCommands(cmds, "conf")[0]?.id).toBe("conf");
    expect(filterCommands(cmds, "confi")[0]?.id).toBe("config");
  });

  test("Command Palette opens via ? and :, filters, autocompletes, and executes inline commands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-tui-cmd-"));
    const configFile = join(dir, "config.toml");
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });

    createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "cvpr27",
      title: "CVPR Paper",
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Initial task",
    });

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} configFile={configFile} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void | Promise<void>) => {
        await act(async () => {
          await fn();
        });
        await setup.renderOnce();
      };

      // Open via ? (Shift+/)
      await step(() => setup.mockInput.pressKey("?", { shift: true }));
      expect(setup.captureCharFrame()).toContain("Command Palette");
      await step(() => setup.mockInput.pressEscape());
      expect(setup.captureCharFrame()).not.toContain("Command Palette");

      // Open via :, filter, Tab autocomplete "add " and run inline quick capture
      await step(() => setup.mockInput.pressKey(":"));
      expect(setup.captureCharFrame()).toContain("Command Palette");
      await step(() => setup.mockInput.typeText("ad"));
      await step(() => setup.mockInput.pressTab());
      await step(() => setup.mockInput.typeText("Palette task #exp"));
      await step(() => setup.mockInput.pressEnter());
      expect(listBoardTasks(db).some((t) => t.title === "Palette task")).toBe(true);

      // Run scope @cvpr27
      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("scope @cvpr27"));
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("Scope: @cvpr27");

      // Switch views via commands
      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("radar"));
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("Active Hard Deadlines");

      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("inbox"));
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("Inbox Drafts");

      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("tree"));
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("Scope Inspector");

      // Dynamic Help via command palette (and F1 closes)
      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("help"));
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("slatui Keybindings — ijkl");
      await step(() => setup.mockInput.pressKey("F1"));
      expect(setup.captureCharFrame()).not.toContain("slatui Keybindings — ijkl");

      // config set ui.transparent false + config preset vim persist live
      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("config set ui.transparent false"));
      await step(() => setup.mockInput.pressEnter());
      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("config preset vim"));
      await step(() => setup.mockInput.pressEnter());

      const frame = setup.captureCharFrame();
      expect(frame).toContain("WAL · PRIVATE · VIM");
      const persisted = loadConfig({ SLATUI_CONFIG: configFile, SLATUI_DATA_DIR: dir }).config;
      expect(persisted.ui.transparent).toBe(false);
      expect(persisted.keybindings.preset).toBe("vim");
      expect(readFileSync(configFile, "utf8")).toContain('preset = "vim"');

      // Live vim preset immediately changes Board navigation (h/l/H/L)
      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("scope all"));
      await step(() => setup.mockInput.pressEnter());
      await step(() => setup.mockInput.pressKey("1"));
      await step(() => setup.mockInput.pressKey("L", { shift: true }));
      expect(listBoardTasks(db, { areaKey: "oss" }).length).toBeGreaterThanOrEqual(1);
      await step(() => setup.mockInput.pressKey("h"));
      await step(() => setup.mockInput.pressKey("l"));
      await step(() => setup.mockInput.pressKey("H", { shift: true }));
      expect(listBoardTasks(db, { areaKey: "oss" })).toHaveLength(0);
    } finally {
      await setup.dispose();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Config Overlay switches tabs, toggles settings live, rejects keybinding conflicts, and resets defaults with R", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-tui-cfg-"));
    const configFile = join(dir, "config.toml");
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} configFile={configFile} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void | Promise<void>) => {
        await act(async () => {
          await fn();
        });
        await setup.renderOnce();
      };

      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("config"));
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("Config & Keybindings");

      // Toggle ui.transparent (row 0 on General & UI)
      await step(() => setup.mockInput.pressEnter());
      expect(
        loadConfig({ SLATUI_CONFIG: configFile, SLATUI_DATA_DIR: dir }).config.ui.transparent,
      ).toBe(false);

      // Switch to AI & Privacy tab and cycle ai.cli_write_mode (confirm -> smart)
      await step(() => setup.mockInput.pressTab());
      await step(() => setup.mockInput.pressEnter());
      expect(
        loadConfig({ SLATUI_CONFIG: configFile, SLATUI_DATA_DIR: dir }).config.ai.cli_write_mode,
      ).toBe("smart");

      // Switch to Keybindings tab, toggle preset ijkl -> vim
      await step(() => setup.mockInput.pressTab());
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("WAL · PRIVATE · VIM");

      // Move to command_palette (row 1), command_palette_alt (2), search (3), ai_decompose (4), add (5), edit (6)
      for (let i = 0; i < 6; i++) {
        await step(() => setup.mockInput.pressArrow("down"));
      }
      // Attempt conflicting edit -> "a" (already bound to add)
      await step(() => setup.mockInput.pressEnter());
      await step(() => setup.mockInput.pressBackspace());
      await step(() => setup.mockInput.typeText("a"));
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("conflict");
      await step(() => setup.mockInput.pressEscape()); // cancel edit

      // Press R to reset keybindings to default ijkl
      await step(() => setup.mockInput.pressKey("R", { shift: true }));
      expect(setup.captureCharFrame()).toContain("WAL · PRIVATE · IJKL");
      expect(
        loadConfig({ SLATUI_CONFIG: configFile, SLATUI_DATA_DIR: dir }).config.keybindings.preset,
      ).toBe("ijkl");
    } finally {
      await setup.dispose();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Board/Tree/Detail inline edit (e), scheduled time (T), soft-archive (d), and undo (u)", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const proj = createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "p1",
      title: "Original Project",
    });
    const task = createNode(db, {
      area_key: "research",
      parent_id: proj.id,
      node_type: "task",
      title: "Original Task",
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
      // Board: e renames focused card, u undoes
      await step(() => setup.mockInput.pressKey("e"));
      for (let i = 0; i < "Original Task".length; i++) {
        await step(() => setup.mockInput.pressBackspace());
      }
      await step(() => setup.mockInput.typeText("Renamed Task"));
      await step(() => setup.mockInput.pressEnter());
      expect(getNodeById(db, task.id)?.title).toBe("Renamed Task");
      await step(() => setup.mockInput.pressKey("u"));
      expect(getNodeById(db, task.id)?.title).toBe("Original Task");

      // Detail: e edits title, T sets scheduled_at, d archives card & closes overlay, u restores
      await step(() => setup.mockInput.pressEnter());
      await step(() => setup.mockInput.pressKey("e"));
      for (let i = 0; i < "Original Task".length; i++) {
        await step(() => setup.mockInput.pressBackspace());
      }
      await step(() => setup.mockInput.typeText("Detail Renamed"));
      await step(() => setup.mockInput.pressEnter());
      expect(getNodeById(db, task.id)?.title).toBe("Detail Renamed");

      await step(() => setup.mockInput.pressKey("T", { shift: true }));
      await step(() => setup.mockInput.typeText("2026-12-25 15:00"));
      await step(() => setup.mockInput.pressEnter());
      expect(getNodeById(db, task.id)?.scheduled_at).not.toBeNull();
      expect(setup.captureCharFrame()).toContain("At:");

      await step(() => setup.mockInput.pressKey("d"));
      expect(getNodeById(db, task.id)?.archived_at).not.toBeNull();
      await step(() => setup.mockInput.pressKey("u"));
      expect(getNodeById(db, task.id)?.archived_at).toBeNull();

      // Tree: d archives entire project subtree, u restores project + child task
      await step(() => setup.mockInput.pressKey("2"));
      await step(() => setup.mockInput.pressKey("k")); // select @p1
      await step(() => setup.mockInput.pressKey("d"));
      expect(getNodeById(db, proj.id)?.archived_at).not.toBeNull();
      expect(getNodeById(db, task.id)?.archived_at).not.toBeNull();
      await step(() => setup.mockInput.pressKey("u"));
      expect(getNodeById(db, proj.id)?.archived_at).toBeNull();
      expect(getNodeById(db, task.id)?.archived_at).toBeNull();
    } finally {
      await setup.dispose();
      db.close();
    }
  });

  test("empty Enter in palette runs highlighted command, default_board_group updates Board live, ConfigOverlay slides on 24-row terminal, and custom edit key works in Detail & Help", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-tui-review-"));
    const configFile = join(dir, "config.toml");
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    const task = createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Review target",
    });

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} configFile={configFile} onQuit={() => {}} />,
      { width: 140, height: 24, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void | Promise<void>) => {
        await act(async () => {
          await fn();
        });
        await setup.renderOnce();
      };

      // 1. ? -> Down -> Enter (empty input) opens Help overlay directly
      await step(() => setup.mockInput.pressKey("?", { shift: true }));
      await step(() => setup.mockInput.pressArrow("down"));
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("slatui Keybindings — ijkl");
      await step(() => setup.mockInput.pressEscape());

      // 2. ? -> Enter (empty input) opens Config overlay; toggle ui.default_board_group updates Board live
      await step(() => setup.mockInput.pressKey("?", { shift: true }));
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain("Config & Keybindings");
      await step(() => setup.mockInput.pressArrow("down")); // ui.default_board_group
      await step(() => setup.mockInput.pressEnter()); // area -> status
      await step(() => setup.mockInput.pressEscape());
      expect(setup.captureCharFrame()).toContain("Group: Status (g)");

      // 3. ConfigOverlay sliding window keeps last row (view_inbox) visible on a 24-row terminal
      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("config"));
      await step(() => setup.mockInput.pressEnter());
      await step(() => setup.mockInput.pressTab()); // AI & Privacy
      await step(() => setup.mockInput.pressTab()); // Keybindings
      for (let i = 0; i < 25; i++) {
        await step(() => setup.mockInput.pressArrow("down"));
      }
      const kbFrame = setup.captureCharFrame();
      expect(kbFrame).toContain("view_inbox");
      expect(kbFrame).toContain("/23)");
      await step(() => setup.mockInput.pressEscape());

      // 4. Custom keybindings.edit ("w") drives DetailOverlay title edit and renders in HelpOverlay
      await step(() => setup.mockInput.pressKey(":"));
      await step(() => setup.mockInput.typeText("config set keybindings.edit w"));
      await step(() => setup.mockInput.pressEnter());
      await step(() => setup.mockInput.pressKey("F1"));
      expect(setup.captureCharFrame()).toContain("a / w / d");
      await step(() => setup.mockInput.pressEscape());

      await step(() => setup.mockInput.pressEnter()); // open DetailOverlay
      expect(setup.captureCharFrame()).toContain("w:title");
      await step(() => setup.mockInput.pressKey("w"));
      for (let i = 0; i < "Review target".length; i++) {
        await step(() => setup.mockInput.pressBackspace());
      }
      await step(() => setup.mockInput.typeText("Edited via w"));
      await step(() => setup.mockInput.pressEnter());
      expect(getNodeById(db, task.id)?.title).toBe("Edited via w");
    } finally {
      await setup.dispose();
    }

    // Confirm Detail section of HelpOverlay reflects the persisted custom edit key ("w")
    const reloaded = loadConfig({ SLATUI_CONFIG: configFile, SLATUI_DATA_DIR: dir }).config;
    const tall = await testRender(
      <App db={db} dbPath=":memory:" config={reloaded} configFile={configFile} onQuit={() => {}} />,
      { width: 140, height: 42, kittyKeyboard: true },
    );
    try {
      await act(async () => {
        tall.mockInput.pressKey("F1");
      });
      await tall.renderOnce();
      expect(tall.captureCharFrame()).toContain("w / n / t / T");
    } finally {
      await tall.dispose();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
