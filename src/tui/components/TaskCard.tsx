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
  const timeInfo = formatCountdown(card.due_at ?? card.scheduled_at);
  const waitingAge = card.status === "waiting" ? formatWaitingDuration(card.waiting_since) : "";
  // Subtract card's own border (2) + paddingLeft/Right (2) = 4 cols.
  const cardInnerWidth = Math.max(10, colInnerWidth - 4);
  const available = Math.max(1, cardInnerWidth - Bun.stringWidth(prio.label) - 1);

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
  } else if (timeInfo.text) {
    metaParts.push(timeInfo.text);
  }
  // Keep the checklist count intact when the slug or kind is long.
  const progress =
    Bun.stringWidth(checklistLabel) < available
      ? checklistLabel
      : card.checklist_total
        ? `${card.checklist_done}/${card.checklist_total}`
        : "";
  const detailsWidth = available - (progress ? Bun.stringWidth(progress) + 1 : 0);
  const detailed = metaParts.join(" · ");
  const label = Bun.stringWidth(detailed) <= detailsWidth ? detailed : metaParts.join(" ");

  const showThirdLine =
    layoutMode === "wide" &&
    Boolean(card.external_ref || card.stage_title || card.blocker_note || card.blocker_count > 0);
  const thirdParts: string[] = [];
  if (card.stage_title) thirdParts.push(card.stage_title);
  if (card.external_ref) thirdParts.push(card.external_ref);
  if (card.blocker_count > 0) thirdParts.push(`blk:${card.blocker_count}`);
  if (card.blocker_note) thirdParts.push(`Blocked: ${card.blocker_note}`);

  const titlePrefixWidth = Bun.stringWidth(badgeText) + 1 + Bun.stringWidth(`#${card.seq_id}`) + 1;
  // Reserve 1 extra col on CJK titles so double-width boundaries never wrap onto a second/blank row.
  const titleText = truncateDisplay(card.title, Math.max(4, cardInnerWidth - titlePrefixWidth - 1));
  const prioWidth = prio.label ? Bun.stringWidth(prio.label) + 1 : 0;
  const metaMaxWidth = Math.max(4, cardInnerWidth - prioWidth);
  const rawMetaFull = metaParts.join(" · ");
  const compactChecklistLabel =
    card.checklist_total > 0 ? `${card.checklist_done}/${card.checklist_total}` : "";
  const buildMetaParts = (slugOverride: string | null, checklistOverride: string): string[] => {
    const parts = [`[${card.kind}]`];
    if (slugOverride) parts.push(`@${slugOverride}`);
    if (waitingAge) parts.push(`wait:${waitingAge}`);
    else if (timeInfo.text) parts.push(timeInfo.text);
    if (checklistOverride) parts.push(checklistOverride);
    return parts;
  };
  let rawMeta = rawMetaFull;
  if (Bun.stringWidth(rawMeta) > metaMaxWidth) {
    rawMeta = buildMetaParts(card.project_slug, compactChecklistLabel).join(" · ");
  }
  if (Bun.stringWidth(rawMeta) > metaMaxWidth && card.project_slug) {
    const overflow = Bun.stringWidth(rawMeta) - metaMaxWidth;
    const maxSlugWidth = Bun.stringWidth(card.project_slug) - overflow;
    if (maxSlugWidth >= 6) {
      const shortSlug = truncateDisplay(card.project_slug, maxSlugWidth);
      const shortened = buildMetaParts(shortSlug, compactChecklistLabel).join(" · ");
      if (Bun.stringWidth(shortened) <= metaMaxWidth) {
        rawMeta = shortened;
      }
    }
  }
  const metaLine = truncateDisplay(rawMeta, metaMaxWidth);
  const thirdLine = truncateDisplay(thirdParts.join(" · "), Math.max(4, cardInnerWidth - 1));

  return (
    <box
      id={card.id}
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
        <box flexDirection="row" gap={1} flexGrow={1}>
          <text fg={badgeFg} flexShrink={0}>
            {badgeText}
          </text>
          <text fg={PALETTE.overlay1} flexShrink={0}>{`#${card.seq_id}`}</text>
          <text fg={card.status === "done" ? PALETTE.overlay1 : PALETTE.text} flexShrink={1}>
            {titleText}
          </text>
        </box>
      </box>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={kindColor(config, card.kind)} flexShrink={1}>
          {metaLine}
        </text>
        <text
          fg={timeInfo.urgency !== "none" ? urgencyColor(timeInfo.urgency) : prio.color}
          flexShrink={0}
        >
          {prio.label}
        </text>
      </box>
      {showThirdLine ? <text fg={PALETTE.subtext0}>{thirdLine}</text> : null}
    </box>
  );
}
