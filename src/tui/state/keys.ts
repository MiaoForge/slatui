import type { KeyEvent } from "@opentui/core";
import type { NodePriority } from "../../core/types.ts";
import type { RadarSection } from "../views/RadarView.tsx";

export const PRIORITY_CYCLE: readonly NodePriority[] = ["low", "med", "high", "urgent"];
export const RADAR_SECTIONS: readonly RadarSection[] = ["milestones", "watched", "agenda"];
export const RANK_FILTERS: readonly string[] = ["", "A", "B", "C"];

export function isShiftedLetter(key: KeyEvent, lower: string, upper: string): boolean {
  return (key.shift && key.name === lower) || key.name === upper || key.sequence === upper;
}

export function getPlainChar(key: KeyEvent): string | null {
  if (key.ctrl || key.meta) return null;
  if (key.sequence && key.sequence.length === 1) return key.sequence;
  if (key.name && key.name.length === 1) return key.shift ? key.name.toUpperCase() : key.name;
  return null;
}

export function parseProjectInput(raw: string): { slug: string | null; title: string } {
  const trimmed = raw.trim();
  const match = /^@([a-zA-Z0-9_-]+)\s+(.+)$/.exec(trimmed);
  if (match?.[1] && match[2]) {
    return { slug: match[1].toLowerCase(), title: match[2].trim() };
  }
  return { slug: null, title: trimmed };
}
