import type { ResolvedKeymap } from "./keymap.ts";

export interface CommandDefinition {
  id: string;
  name: string;
  aliases: string[];
  usage: string;
  description: string;
  shortcutKey?: string;
  acceptsArgs?: boolean;
}

export function getBuiltinCommands(km: ResolvedKeymap): CommandDefinition[] {
  return [
    {
      id: "config",
      name: "config",
      aliases: ["settings", "prefs"],
      usage: "config | config preset ijkl|vim | config set <key> <value>",
      description: "Open settings & keybindings overlay (or set value inline)",
      acceptsArgs: true,
    },
    {
      id: "help",
      name: "help",
      aliases: ["keys", "keymap", "shortcuts"],
      usage: "help",
      description: "Show active keybindings and command reference",
      shortcutKey: "F1",
    },
    {
      id: "board",
      name: "board",
      aliases: [],
      usage: "board",
      description: "Switch to Board view",
      shortcutKey: km.view_board,
    },
    {
      id: "tree",
      name: "tree",
      aliases: [],
      usage: "tree",
      description: "Switch to Tree view",
      shortcutKey: km.view_tree,
    },
    {
      id: "radar",
      name: "radar",
      aliases: [],
      usage: "radar",
      description: "Switch to Radar view",
      shortcutKey: km.view_radar,
    },
    {
      id: "inbox",
      name: "inbox",
      aliases: [],
      usage: "inbox",
      description: "Switch to Inbox view",
      shortcutKey: km.view_inbox,
    },
    {
      id: "add",
      name: "add",
      aliases: ["new"],
      usage: "add [title #kind @area/proj !prio due:2d]",
      description: "Quick capture task inline or open input bar",
      shortcutKey: km.add,
      acceptsArgs: true,
    },
    {
      id: "new-project",
      name: "new-project",
      aliases: [],
      usage: "new-project [@slug Title]",
      description: "Create a project in default area (or open Tree create)",
      acceptsArgs: true,
    },
    {
      id: "edit",
      name: "edit",
      aliases: [],
      usage: "edit",
      description: "Edit focused card/node title (or draft area in Inbox)",
      shortcutKey: km.edit,
    },
    {
      id: "delete",
      name: "delete",
      aliases: ["archive"],
      usage: "delete",
      description: "Soft-archive focused card/node subtree or discard draft",
      shortcutKey: km.delete,
    },
    {
      id: "detail",
      name: "detail",
      aliases: [],
      usage: "detail",
      description: "Open Detail overlay for focused task",
      shortcutKey: "Enter",
    },
    {
      id: "ai",
      name: "ai",
      aliases: ["decompose"],
      usage: "ai",
      description: "Open AI Decompose overlay",
      shortcutKey: km.ai_decompose,
    },
    {
      id: "triage",
      name: "triage",
      aliases: [],
      usage: "triage",
      description: "Run AI Daily Triage",
    },
    {
      id: "conf",
      name: "conf",
      aliases: ["conferences", "browse"],
      usage: "conf",
      description: "Open Conference Browser",
    },
    {
      id: "sync",
      name: "sync",
      aliases: [],
      usage: "sync",
      description: "Sync conferences from ccf-ddl and custom TOML",
    },
    {
      id: "scope",
      name: "scope",
      aliases: [],
      usage: "scope [all|<area>|@slug]",
      description: "Open Scope picker or apply scope directly",
      shortcutKey: km.scope,
      acceptsArgs: true,
    },
    {
      id: "jump",
      name: "jump",
      aliases: ["search", "find"],
      usage: "jump",
      description: "Open Fuzzy Jump across nodes and conferences",
      shortcutKey: km.search,
    },
    {
      id: "group",
      name: "group",
      aliases: [],
      usage: "group",
      description: "Toggle Board grouping (Area / Status)",
      shortcutKey: km.group_toggle,
    },
    {
      id: "toggle-done",
      name: "toggle-done",
      aliases: [],
      usage: "toggle-done",
      description: "Toggle visibility of Done cards in Area view",
      shortcutKey: "D",
    },
    {
      id: "toggle-deferred",
      name: "toggle-deferred",
      aliases: [],
      usage: "toggle-deferred",
      description: "Toggle visibility of deferred tasks",
      shortcutKey: "V",
    },
    {
      id: "archive-done",
      name: "archive-done",
      aliases: [],
      usage: "archive-done",
      description: "Archive completed tasks in current scope",
      shortcutKey: "A",
    },
    {
      id: "undo",
      name: "undo",
      aliases: [],
      usage: "undo",
      description: "Undo last write action",
      shortcutKey: km.undo,
    },
    {
      id: "quit",
      name: "quit",
      aliases: ["exit", "q"],
      usage: "quit",
      description: "Quit slatui",
      shortcutKey: km.quit,
    },
  ];
}

export function filterCommands(
  commands: CommandDefinition[],
  rawQuery: string,
): CommandDefinition[] {
  const token = rawQuery.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!token) return commands;

  const ranked: Array<{ score: number; cmd: CommandDefinition }> = [];
  for (const cmd of commands) {
    const name = cmd.name.toLowerCase();
    const aliases = cmd.aliases.map((a) => a.toLowerCase());
    let score = 999;

    if (name === token) {
      score = 0;
    } else if (aliases.includes(token)) {
      score = 1;
    } else if (name.startsWith(token)) {
      score = 2;
    } else if (aliases.some((a) => a.startsWith(token))) {
      score = 3;
    } else if (name.includes(token)) {
      score = 4;
    } else if (aliases.some((a) => a.includes(token))) {
      score = 5;
    } else if (cmd.description.toLowerCase().includes(token)) {
      score = 6;
    }

    if (score < 999) {
      ranked.push({ score, cmd });
    }
  }

  ranked.sort((a, b) => a.score - b.score || a.cmd.name.localeCompare(b.cmd.name));
  return ranked.map((r) => r.cmd);
}
