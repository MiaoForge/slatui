import type { KeyEvent } from "@opentui/core";
import type { KeybindingsConfig, KeybindingsPreset } from "../../config/schema.ts";
import { getPlainChar, isShiftedLetter } from "./keys.ts";

export type NavOverrideKey =
  "nav_up" | "nav_down" | "nav_left" | "nav_right" | "move_left" | "move_right";

export type ResolvedKeymap = {
  preset: KeybindingsPreset;
  command_palette: string;
  command_palette_alt: string;
  search: string;
  ai_decompose: string;
  add: string;
  edit: string;
  delete: string;
  step_status: string;
  group_toggle: string;
  scope: string;
  undo: string;
  quit: string;
  view_board: string;
  view_tree: string;
  view_radar: string;
  view_inbox: string;
  nav_up: string;
  nav_down: string;
  nav_left: string;
  nav_right: string;
  move_left: string;
  move_right: string;
  nav_sources: Record<NavOverrideKey, "preset" | "custom">;
};

export const PRESET_NAV_DEFAULTS: Record<KeybindingsPreset, Record<NavOverrideKey, string>> = {
  ijkl: {
    nav_up: "i",
    nav_down: "k",
    nav_left: "j",
    nav_right: "l",
    move_left: "J",
    move_right: "L",
  },
  vim: {
    nav_up: "k",
    nav_down: "j",
    nav_left: "h",
    nav_right: "l",
    move_left: "H",
    move_right: "L",
  },
};

function pickNav(
  override: string | undefined,
  fallback: string,
): { value: string; source: "preset" | "custom" } {
  const trimmed = override?.trim();
  if (trimmed) {
    return { value: trimmed, source: "custom" };
  }
  return { value: fallback, source: "preset" };
}

export function resolveKeymap(kb: KeybindingsConfig): ResolvedKeymap {
  const defaults = PRESET_NAV_DEFAULTS[kb.preset];
  const navUp = pickNav(kb.nav_up, defaults.nav_up);
  const navDown = pickNav(kb.nav_down, defaults.nav_down);
  const navLeft = pickNav(kb.nav_left, defaults.nav_left);
  const navRight = pickNav(kb.nav_right, defaults.nav_right);
  const moveLeft = pickNav(kb.move_left, defaults.move_left);
  const moveRight = pickNav(kb.move_right, defaults.move_right);

  return {
    preset: kb.preset,
    command_palette: kb.command_palette.trim(),
    command_palette_alt: kb.command_palette_alt.trim(),
    search: kb.search.trim(),
    ai_decompose: kb.ai_decompose.trim(),
    add: kb.add.trim(),
    edit: kb.edit.trim(),
    delete: kb.delete.trim(),
    step_status: kb.step_status.trim(),
    group_toggle: kb.group_toggle.trim(),
    scope: kb.scope.trim(),
    undo: kb.undo.trim(),
    quit: kb.quit.trim(),
    view_board: kb.view_board.trim(),
    view_tree: kb.view_tree.trim(),
    view_radar: kb.view_radar.trim(),
    view_inbox: kb.view_inbox.trim(),
    nav_up: navUp.value,
    nav_down: navDown.value,
    nav_left: navLeft.value,
    nav_right: navRight.value,
    move_left: moveLeft.value,
    move_right: moveRight.value,
    nav_sources: {
      nav_up: navUp.source,
      nav_down: navDown.source,
      nav_left: navLeft.source,
      nav_right: navRight.source,
      move_left: moveLeft.source,
      move_right: moveRight.source,
    },
  };
}

function normalizeSpecForConflict(spec: string): string {
  const trimmed = spec.trim();
  if (!trimmed) return "";
  if (trimmed.length === 1) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (lower === "enter") return "return";
  if (lower === "esc") return "escape";
  return lower
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("+");
}

function matchBaseKey(key: KeyEvent, base: string): boolean {
  const lower = base.toLowerCase();
  if (lower === "space") return key.name === "space" || key.sequence === " ";
  if (lower === "enter" || lower === "return") return key.name === "return" || key.name === "enter";
  if (lower === "esc" || lower === "escape") return key.name === "escape";
  if (lower === "tab") return key.name === "tab";
  if (lower === "up" || lower === "down" || lower === "left" || lower === "right") {
    return key.name === lower;
  }
  if (/^f([1-9]|1[0-2])$/.test(lower)) {
    return key.name?.toLowerCase() === lower;
  }
  if (base.length === 1) {
    return key.name?.toLowerCase() === lower || key.sequence?.toLowerCase() === lower;
  }
  return key.name?.toLowerCase() === lower;
}

export function matchesKeySpec(key: KeyEvent, spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed) return false;

  if (trimmed.includes("+") && trimmed.length > 1) {
    const parts = trimmed
      .toLowerCase()
      .split("+")
      .map((p) => p.trim())
      .filter(Boolean);
    const base = parts.pop();
    if (!base) return false;
    const wantCtrl = parts.includes("ctrl");
    const wantShift = parts.includes("shift");
    const wantMeta = parts.includes("meta") || parts.includes("alt");
    if (Boolean(key.ctrl) !== wantCtrl) return false;
    if (Boolean(key.shift) !== wantShift) return false;
    if (Boolean(key.meta) !== wantMeta) return false;
    return matchBaseKey(key, base);
  }

  const lower = trimmed.toLowerCase();
  if (lower === "space") {
    return !key.ctrl && !key.meta && (key.name === "space" || key.sequence === " ");
  }
  if (lower === "enter" || lower === "return") {
    return !key.ctrl && !key.meta && (key.name === "return" || key.name === "enter");
  }
  if (lower === "esc" || lower === "escape") {
    return !key.ctrl && !key.meta && key.name === "escape";
  }
  if (lower === "tab") {
    return !key.ctrl && !key.meta && !key.shift && key.name === "tab";
  }
  if (lower === "up" || lower === "down" || lower === "left" || lower === "right") {
    return !key.ctrl && !key.meta && key.name === lower;
  }
  if (/^f([1-9]|1[0-2])$/.test(lower)) {
    return !key.ctrl && !key.meta && key.name?.toLowerCase() === lower;
  }

  if (trimmed.length === 1) {
    if (key.ctrl || key.meta) return false;
    if (trimmed === "?") {
      const ch = getPlainChar(key);
      return ch === "?" || (Boolean(key.shift) && key.name === "/");
    }
    if (trimmed === ":") {
      const ch = getPlainChar(key);
      return ch === ":" || (Boolean(key.shift) && key.name === ";");
    }
    if (trimmed >= "A" && trimmed <= "Z") {
      return isShiftedLetter(key, trimmed.toLowerCase(), trimmed);
    }
    return getPlainChar(key) === trimmed;
  }

  return !key.ctrl && !key.meta && key.name?.toLowerCase() === lower;
}

export function isNavUp(key: KeyEvent, km: ResolvedKeymap): boolean {
  return (!key.ctrl && !key.meta && key.name === "up") || matchesKeySpec(key, km.nav_up);
}

export function isNavDown(key: KeyEvent, km: ResolvedKeymap): boolean {
  return (!key.ctrl && !key.meta && key.name === "down") || matchesKeySpec(key, km.nav_down);
}

export function isNavLeft(key: KeyEvent, km: ResolvedKeymap): boolean {
  return (!key.ctrl && !key.meta && key.name === "left") || matchesKeySpec(key, km.nav_left);
}

export function isNavRight(key: KeyEvent, km: ResolvedKeymap): boolean {
  return (!key.ctrl && !key.meta && key.name === "right") || matchesKeySpec(key, km.nav_right);
}

export function formatKeyLabel(spec: string): string {
  const trimmed = spec.trim();
  if (!trimmed) return "(off)";
  if (trimmed.length === 1) return trimmed;
  const lower = trimmed.toLowerCase();
  if (lower === "space") return "Space";
  if (lower === "enter" || lower === "return") return "Enter";
  if (lower === "esc" || lower === "escape") return "Esc";
  if (lower === "tab") return "Tab";
  if (lower === "up") return "Up";
  if (lower === "down") return "Down";
  if (lower === "left") return "Left";
  if (lower === "right") return "Right";
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase();
  if (trimmed.includes("+")) {
    return trimmed
      .split("+")
      .map((part) => {
        const p = part.trim();
        if (!p) return "";
        if (p.length === 1) return p.toUpperCase();
        return p[0] ? `${p[0].toUpperCase()}${p.slice(1).toLowerCase()}` : p;
      })
      .filter(Boolean)
      .join("+");
  }
  return trimmed;
}

export function validateKeymapConflicts(kb: KeybindingsConfig): string | null {
  const km = resolveKeymap(kb);
  const entries: Array<[string, string]> = [
    ["command_palette", km.command_palette],
    ["command_palette_alt", km.command_palette_alt],
    ["search", km.search],
    ["ai_decompose", km.ai_decompose],
    ["add", km.add],
    ["edit", km.edit],
    ["delete", km.delete],
    ["step_status", km.step_status],
    ["group_toggle", km.group_toggle],
    ["scope", km.scope],
    ["undo", km.undo],
    ["quit", km.quit],
    ["view_board", km.view_board],
    ["view_tree", km.view_tree],
    ["view_radar", km.view_radar],
    ["view_inbox", km.view_inbox],
    ["nav_up", km.nav_up],
    ["nav_down", km.nav_down],
    ["nav_left", km.nav_left],
    ["nav_right", km.nav_right],
    ["move_left", km.move_left],
    ["move_right", km.move_right],
  ];

  const seen = new Map<string, string>();
  for (const [action, rawSpec] of entries) {
    const norm = normalizeSpecForConflict(rawSpec);
    if (!norm) continue;
    const existing = seen.get(norm);
    if (existing) {
      return `Keybinding conflict: "${formatKeyLabel(rawSpec)}" is assigned to both ${existing} and ${action}.`;
    }
    seen.set(norm, action);
  }
  return null;
}
