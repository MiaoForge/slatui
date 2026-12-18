import { formatCountdown } from "../../core/services/time.ts";
import type { BoardGroupMode, UpcomingDeadlineSummary } from "../../core/types.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { PALETTE, type ThemeSurfaces, urgencyColor } from "../theme.ts";

export type AppView = "board" | "tree" | "radar" | "inbox";

export interface TopBarProps {
  activeView: AppView;
  groupMode: BoardGroupMode;
  scopeLabel: string;
  inboxPendingCount: number;
  upcomingDeadline: UpcomingDeadlineSummary | null;
  width: number;
  surfaces: ThemeSurfaces;
}

export function TopBar({
  activeView,
  groupMode,
  scopeLabel,
  inboxPendingCount,
  upcomingDeadline,
  width,
  surfaces,
}: TopBarProps) {
  const isNarrow = width < 90;
  const tabDefs: Array<{ id: AppView; label: string; short: string }> = [
    { id: "board", label: "[1] Board", short: "[1]B" },
    { id: "tree", label: "[2] Tree", short: "[2]T" },
    { id: "radar", label: "[3] Radar", short: "[3]R" },
    {
      id: "inbox",
      label: inboxPendingCount > 0 ? `[4] Inbox(${inboxPendingCount})` : "[4] Inbox",
      short: inboxPendingCount > 0 ? `[4]I(${inboxPendingCount})` : "[4]I",
    },
  ];

  const groupLabel = groupMode === "area" ? "Area" : "Status";
  const middleText = isNarrow
    ? truncateDisplay(`${groupLabel} · ${scopeLabel}`, Math.max(12, width - 38))
    : `Group: ${groupLabel} (g) · Scope: ${truncateDisplay(scopeLabel, 24)}`;

  const countdown = formatCountdown(upcomingDeadline?.deadline_at);
  const ddlText = upcomingDeadline
    ? isNarrow
      ? truncateDisplay(`${upcomingDeadline.label}: ${countdown.text}`, 18)
      : truncateDisplay(
          `${upcomingDeadline.label}: ${countdown.text} · ${upcomingDeadline.remaining_tasks} left`,
          34,
        )
    : isNarrow
      ? "No DDL"
      : "DDL: None";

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
      <box flexDirection="row" gap={isNarrow ? 1 : 2}>
        {tabDefs.map((tab) => {
          const isActive = tab.id === activeView;
          return (
            <text
              key={tab.id}
              fg={isActive ? PALETTE.blue : PALETTE.subtext0}
              bg={isActive ? PALETTE.surface0 : undefined}
            >
              {isNarrow ? tab.short : tab.label}
            </text>
          );
        })}
      </box>
      <text fg={PALETTE.lavender}>{middleText}</text>
      <text fg={upcomingDeadline ? urgencyColor(countdown.urgency) : PALETTE.overlay1}>
        {ddlText}
      </text>
    </box>
  );
}
