import { truncateDisplay } from "../state/board-model.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface BottomBarProps {
  hints: string;
  toast: string | null;
  toastTone: "info" | "error";
  defaultPrivacy: string;
  preset: string;
  width: number;
  surfaces: ThemeSurfaces;
}

export function BottomBar({
  hints,
  toast,
  toastTone,
  defaultPrivacy,
  preset,
  width,
  surfaces,
}: BottomBarProps) {
  const statusText = `WAL · ${defaultPrivacy.toUpperCase()} · ${preset.toUpperCase()}`;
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
