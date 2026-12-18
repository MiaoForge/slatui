import type { SlatuiConfig } from "../../config/schema.ts";
import { formatCountdown, formatWaitingDuration } from "../../core/services/time.ts";
import type { BoardGroupMode, BoardLayoutMode, BoardTaskItem } from "../../core/types.ts";
import { truncateDisplay } from "../state/board-model.ts";
import {
  areaColor,
  areaShort,
  kindColor,
  PALETTE,
  priorityBadge,
  STATUS_META,
  type ThemeSurfaces,
  urgencyColor,
} from "../theme.ts";

export interface TaskCardProps {
  card: BoardTaskItem;
  selected: boolean;
  groupMode: BoardGroupMode;
  layoutMode: BoardLayoutMode;
  colInnerWidth: number;
  config: SlatuiConfig;
  surfaces: ThemeSurfaces;
}

function buildMiniProgressBar(done: number, total: number, barWidth = 4): string {
  if (total <= 0) return "";
  const filled = Math.round((done / total) * barWidth);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, barWidth - filled))}`;
}

export function TaskCard({
  card,
  selected,
  groupMode,
  layoutMode,
  colInnerWidth,
  config,
  surfaces,
}: TaskCardProps) {
  const statusInfo = STATUS_META[card.status];
  const prio = priorityBadge(card.priority);
  const due = formatCountdown(card.due_at);
  const waitingAge = card.status === "waiting" ? formatWaitingDuration(card.waiting_since) : "";
  const maxTitleWidth = Math.max(8, colInnerWidth - 10);

  const borderColor = selected ? PALETTE.blue : surfaces.borderMuted;
  const bgColor = selected ? surfaces.selectedCardBg : surfaces.cardBg;

  const badgeText =
    groupMode === "status" ? `[${areaShort(config, card.area_key)}]` : statusInfo.icon;
  const badgeFg = groupMode === "status" ? areaColor(config, card.area_key) : statusInfo.color;

  const checklistLabel =
    card.checklist_total > 0
      ? layoutMode === "wide"
        ? `${card.checklist_done}/${card.checklist_total} ${buildMiniProgressBar(card.checklist_done, card.checklist_total)}`
        : `${card.checklist_done}/${card.checklist_total}`
      : "";

  const metaParts: string[] = [];
  metaParts.push(`[${card.kind}]`);
  if (card.project_slug) {
    metaParts.push(`@${card.project_slug}`);
  }
  if (waitingAge) {
    metaParts.push(`wait:${waitingAge}`);
  } else if (due.text) {
    metaParts.push(due.text);
  }
  if (checklistLabel) {
    metaParts.push(checklistLabel);
  }

  const showThirdLine =
    layoutMode === "wide" &&
    Boolean(card.external_ref || card.stage_title || card.blocker_note || card.blocker_count > 0);
  const thirdParts: string[] = [];
  if (card.stage_title) thirdParts.push(card.stage_title);
  if (card.external_ref) thirdParts.push(card.external_ref);
  if (card.blocker_count > 0) thirdParts.push(`blk:${card.blocker_count}`);
  if (card.blocker_note) thirdParts.push(`Blocked: ${card.blocker_note}`);

  const titlePrefix = `${badgeText} #${card.seq_id} `;
  const titleText = truncateDisplay(
    card.title,
    Math.max(6, colInnerWidth - Bun.stringWidth(titlePrefix) - 1),
  );
  const metaLine = truncateDisplay(
    metaParts.join(" · "),
    Math.max(8, colInnerWidth - (prio.label ? 4 : 0) - 2),
  );
  const thirdLine = truncateDisplay(thirdParts.join(" · "), Math.max(8, maxTitleWidth + 8));

  return (
    <box
      flexDirection="column"
      width="100%"
      border
      borderStyle={selected ? "rounded" : "single"}
      borderColor={borderColor}
      backgroundColor={bgColor}
      paddingLeft={1}
      paddingRight={1}
    >
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <box flexDirection="row" gap={1}>
          <text fg={badgeFg}>{badgeText}</text>
          <text fg={PALETTE.overlay1}>{`#${card.seq_id}`}</text>
          <text fg={card.status === "done" ? PALETTE.overlay1 : PALETTE.text}>{titleText}</text>
        </box>
      </box>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={kindColor(config, card.kind)}>{metaLine}</text>
        <text fg={due.urgency !== "none" ? urgencyColor(due.urgency) : prio.color}>
          {prio.label}
        </text>
      </box>
      {showThirdLine ? <text fg={PALETTE.subtext0}>{thirdLine}</text> : null}
    </box>
  );
}
