import { getAreaConfig, type SlatuiConfig } from "../config/schema.ts";
import type { CountdownUrgency } from "../core/services/time.ts";
import type { NodePriority, NodeStatus } from "../core/types.ts";

export const PALETTE = {
  base: "#1e1e2e",
  mantle: "#181825",
  crust: "#11111b",
  surface0: "#313244",
  surface1: "#45475a",
  surface2: "#585b70",
  overlay0: "#6c7086",
  overlay1: "#7f849c",
  subtext0: "#a6adc8",
  subtext1: "#bac2de",
  text: "#cdd6f4",
  rosewater: "#f5e0dc",
  flamingo: "#f2cdcd",
  pink: "#f5c2e7",
  mauve: "#cba6f7",
  red: "#f38ba8",
  maroon: "#eba0ac",
  peach: "#fab387",
  yellow: "#f9e2af",
  green: "#a6e3a1",
  teal: "#94e2d5",
  sky: "#89dceb",
  sapphire: "#74c7ec",
  blue: "#89b4fa",
  lavender: "#b4befe",
} as const;

export interface ThemeSurfaces {
  rootBg: string | undefined;
  panelBg: string | undefined;
  cardBg: string | undefined;
  selectedCardBg: string;
  barBg: string;
  overlayBg: string;
  inputBg: string;
  borderMuted: string;
  borderActive: string;
}

export function getThemeSurfaces(transparent: boolean): ThemeSurfaces {
  return {
    rootBg: transparent ? undefined : PALETTE.base,
    panelBg: transparent ? undefined : PALETTE.base,
    cardBg: transparent ? undefined : PALETTE.base,
    selectedCardBg: PALETTE.surface0,
    barBg: PALETTE.mantle,
    overlayBg: PALETTE.mantle,
    inputBg: PALETTE.crust,
    borderMuted: PALETTE.surface1,
    borderActive: PALETTE.blue,
  };
}

export const STATUS_META: Record<
  NodeStatus,
  { label: string; short: string; icon: string; color: string }
> = {
  backlog: { label: "Backlog", short: "TODO", icon: "○", color: PALETTE.subtext0 },
  in_progress: { label: "In Progress", short: "WIP", icon: "●", color: PALETTE.blue },
  waiting: { label: "Waiting", short: "WAIT", icon: "⏸", color: PALETTE.yellow },
  done: { label: "Done", short: "DONE", icon: "✓", color: PALETTE.green },
};

export function areaColor(config: SlatuiConfig, areaKey: string): string {
  return getAreaConfig(config, areaKey)?.color ?? PALETTE.overlay1;
}

export function areaShort(config: SlatuiConfig, areaKey: string): string {
  return getAreaConfig(config, areaKey)?.short ?? areaKey.toUpperCase().slice(0, 4);
}

export function areaLabel(config: SlatuiConfig, areaKey: string): string {
  return getAreaConfig(config, areaKey)?.label ?? areaKey;
}

export function kindColor(config: SlatuiConfig, kind: string): string {
  return config.kinds[kind]?.color ?? config.kinds[kind.toLowerCase()]?.color ?? PALETTE.subtext0;
}

export function priorityBadge(priority: NodePriority): { label: string; color: string } {
  switch (priority) {
    case "urgent":
      return { label: "!!", color: PALETTE.red };
    case "high":
      return { label: "!H", color: PALETTE.peach };
    case "med":
      return { label: "!M", color: PALETTE.yellow };
    case "low":
      return { label: "!L", color: PALETTE.overlay1 };
  }
}

export function urgencyColor(urgency: CountdownUrgency): string {
  switch (urgency) {
    case "overdue":
    case "critical":
      return PALETTE.red;
    case "warning":
      return PALETTE.yellow;
    case "normal":
      return PALETTE.subtext1;
    case "none":
      return PALETTE.overlay0;
  }
}
