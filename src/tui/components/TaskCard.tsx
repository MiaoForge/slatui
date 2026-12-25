import type { SlatuiConfig } from "../../config/schema.ts";
import { formatShortDeadline, formatWaitingDuration } from "../../core/services/time.ts";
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
  now?: Date;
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
  now = new Date(),
}: TaskCardProps) {
  const statusInfo = STATUS_META[card.status];
  const prio = priorityBadge(card.priority);
  const ownTimeFull = formatShortDeadline(card.due_at ?? card.scheduled_at, now, {
    compact: layoutMode !== "wide",
  });
  const ownTimeCompact = formatShortDeadline(card.due_at ?? card.scheduled_at, now, {
    compact: true,
  });
  const inheritedDdl =
    !ownTimeFull.text && card.project_deadline_at
      ? formatShortDeadline(card.project_deadline_at, now, {
          compact: layoutMode !== "wide",
        })
      : { text: "", urgency: "none" as const };
  const activeUrgency = ownTimeFull.urgency !== "none" ? ownTimeFull.urgency : inheritedDdl.urgency;

  const waitingAge =
    card.status === "waiting" ? formatWaitingDuration(card.waiting_since, now) : "";
  // Subtract card's own border (2) + paddingLeft/Right (2) = 4 cols.
  const cardInnerWidth = Math.max(10, colInnerWidth - 4);

  const borderColor = selected ? PALETTE.blue : surfaces.borderMuted;
  const bgColor = selected ? surfaces.selectedCardBg : surfaces.cardBg;

  const badgeText =
    groupMode === "status" ? `[${areaShort(config, card.area_key)}]` : statusInfo.icon;
  const badgeFg = groupMode === "status" ? areaColor(config, card.area_key) : statusInfo.color;

  const checklistLabelFull =
    card.checklist_total > 0
      ? layoutMode === "wide"
        ? `${card.checklist_done}/${card.checklist_total} ${buildMiniProgressBar(card.checklist_done, card.checklist_total)}`
        : `${card.checklist_done}/${card.checklist_total}`
      : "";
  const checklistLabelCompact =
    card.checklist_total > 0 ? `${card.checklist_done}/${card.checklist_total}` : "";

  const inheritedToken = inheritedDdl.text ? `◆ ${inheritedDdl.text}` : "";
  const inheritedWidth = inheritedToken ? Bun.stringWidth(inheritedToken) + 1 : 0;

  const thirdParts: string[] = [];
  if (card.stage_title) thirdParts.push(card.stage_title);
  if (card.external_ref) thirdParts.push(card.external_ref);
  if (card.blocker_count > 0) thirdParts.push(`blk:${card.blocker_count}`);
  if (card.blocker_note) thirdParts.push(`Blocked: ${card.blocker_note}`);
  const hasStructuredThird = thirdParts.length > 0;
  const notesSnippet =
    !hasStructuredThird && card.notes.trim() ? card.notes.replace(/\s+/g, " ").trim() : "";
  const showThirdLine = layoutMode === "wide" && (hasStructuredThird || Boolean(notesSnippet));

  const titlePrefixWidth = Bun.stringWidth(badgeText) + 1 + Bun.stringWidth(`#${card.seq_id}`) + 1;
  // Reserve 1 extra col on CJK titles so double-width boundaries never wrap onto a second/blank row.
  const titleText = truncateDisplay(card.title, Math.max(4, cardInnerWidth - titlePrefixWidth - 1));
  const prioWidth = prio.label ? Bun.stringWidth(prio.label) + 1 : 0;
  const metaMaxWidth = Math.max(4, cardInnerWidth - prioWidth - inheritedWidth);

  const buildMetaParts = (opts: {
    slug: string | null;
    timeText: string;
    includeWait: boolean;
    checklist: string;
  }): string[] => {
    const parts = [`[${card.kind}]`];
    if (opts.slug) parts.push(`@${opts.slug}`);
    if (opts.timeText) parts.push(opts.timeText);
    if (opts.includeWait && waitingAge) parts.push(`wait:${waitingAge}`);
    if (card.recurrence) parts.push(`+${card.recurrence}`);
    if (opts.checklist) parts.push(opts.checklist);
    return parts;
  };

  // Preserve readable date & waiting context first; degrade gracefully if a narrow column overflows.
  const ownCountdownOnly = ownTimeCompact.text.includes(" · ")
    ? (ownTimeCompact.text.split(" · ")[1] ?? ownTimeCompact.text)
    : ownTimeCompact.text;
  const candidates: string[] = [
    buildMetaParts({
      slug: card.project_slug,
      timeText: ownTimeFull.text,
      includeWait: true,
      checklist: checklistLabelFull,
    }).join(" · "),
    buildMetaParts({
      slug: card.project_slug,
      timeText: ownTimeCompact.text,
      includeWait: true,
      checklist: checklistLabelCompact,
    }).join(" · "),
    buildMetaParts({
      slug: card.project_slug,
      timeText: ownCountdownOnly,
      includeWait: true,
      checklist: checklistLabelCompact,
    }).join(" · "),
    buildMetaParts({
      slug: null,
      timeText: ownTimeCompact.text,
      includeWait: true,
      checklist: checklistLabelCompact,
    }).join(" · "),
    buildMetaParts({
      slug: null,
      timeText: ownCountdownOnly,
      includeWait: true,
      checklist: checklistLabelCompact,
    }).join(" · "),
    // Prefer complete short tokens over mid-token truncation like `wait:<…`.
    buildMetaParts({
      slug: null,
      timeText: ownCountdownOnly,
      includeWait: false,
      checklist: checklistLabelCompact,
    }).join(" · "),
    buildMetaParts({
      slug: null,
      timeText: ownCountdownOnly,
      includeWait: true,
      checklist: "",
    }).join(" · "),
    buildMetaParts({
      slug: null,
      timeText: "",
      includeWait: false,
      checklist: checklistLabelCompact,
    }).join(" · "),
    buildMetaParts({
      slug: null,
      timeText: ownCountdownOnly,
      includeWait: false,
      checklist: "",
    }).join(" · "),
  ];

  let rawMeta = candidates[0] ?? "";
  let matched = false;
  for (const cand of candidates) {
    if (Bun.stringWidth(cand) <= metaMaxWidth) {
      rawMeta = cand;
      matched = true;
      break;
    }
    rawMeta = cand;
  }

  if (!matched && card.project_slug) {
    const countdownCand = buildMetaParts({
      slug: card.project_slug,
      timeText: ownCountdownOnly,
      includeWait: layoutMode === "wide" || !ownCountdownOnly,
      checklist: checklistLabelCompact,
    }).join(" · ");
    const overflow = Bun.stringWidth(countdownCand) - metaMaxWidth;
    const maxSlugWidth = Bun.stringWidth(card.project_slug) - overflow;
    if (maxSlugWidth >= 6) {
      const shortSlug = truncateDisplay(card.project_slug, maxSlugWidth);
      const shortened = buildMetaParts({
        slug: shortSlug,
        timeText: ownCountdownOnly,
        includeWait: layoutMode === "wide" || !ownCountdownOnly,
        checklist: checklistLabelCompact,
      }).join(" · ");
      if (Bun.stringWidth(shortened) <= metaMaxWidth) {
        rawMeta = shortened;
      }
    }
  }

  const metaLine = truncateDisplay(rawMeta, metaMaxWidth);
  const thirdLine = truncateDisplay(
    hasStructuredThird ? thirdParts.join(" · ") : notesSnippet,
    Math.max(4, cardInnerWidth - 1),
  );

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
        <box flexDirection="row" gap={1} flexShrink={1}>
          <text fg={kindColor(config, card.kind)} flexShrink={1}>
            {metaLine}
          </text>
          {inheritedToken ? (
            <text fg={urgencyColor(inheritedDdl.urgency)} flexShrink={0}>
              {inheritedToken}
            </text>
          ) : null}
        </box>
        <text
          fg={activeUrgency !== "none" ? urgencyColor(activeUrgency) : prio.color}
          flexShrink={0}
        >
          {prio.label}
        </text>
      </box>
      {showThirdLine ? (
        <text fg={hasStructuredThird ? PALETTE.subtext0 : PALETTE.overlay1}>{thirdLine}</text>
      ) : null}
    </box>
  );
}
