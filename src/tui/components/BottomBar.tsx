import type { BoardLayoutMode } from "../../core/types.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface BottomBarProps {
  hints: string;
  toast: string | null;
  toastTone: "info" | "error";
  defaultPrivacy: string;
  width: number;
  height: number;
  layoutMode: BoardLayoutMode;
  surfaces: ThemeSurfaces;
}

export function BottomBar({
  hints,
  toast,
  toastTone,
  defaultPrivacy,
  width,
  height,
  layoutMode,
  surfaces,
}: BottomBarProps) {
  const statusText =
    width < 115
      ? layoutMode
      : `DB:WAL  AI:${defaultPrivacy.toUpperCase()}  ${width}x${height} ${layoutMode}`;
  const maxLeft = Math.max(12, width - Bun.stringWidth(statusText) - 5);
  const leftText = truncateDisplay(toast ?? hints, maxLeft);

  return (
    <box
      height={1}
      width="100%"
      flexDirection="row"
      justifyContent="space-between"
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={surfaces.barBg}
    >
      <text fg={toast ? (toastTone === "error" ? PALETTE.red : PALETTE.green) : PALETTE.subtext0}>
        {leftText}
      </text>
      <text fg={PALETTE.teal}>{statusText}</text>
    </box>
  );
}
