import type { SlatuiConfig } from "../../config/schema.ts";
import { formatShortDeadline, formatWaitingDuration } from "../../core/services/time.ts";
import type { BoardLayoutMode } from "../../core/types.ts";
import { type AreaDisplayBlock, truncateDisplay } from "../state/board-model.ts";
import {
  kindColor,
  PALETTE,
  priorityBadge,
  STATUS_META,
  type ThemeSurfaces,
  urgencyColor,
} from "../theme.ts";

export interface ProjectGroupCardProps {
  block: Extract<AreaDisplayBlock, { kind: "project" }>;
  isColFocused: boolean;
  focusedRow: number;
  captureOpen: boolean;
  layoutMode: BoardLayoutMode;
  colInnerWidth: number;
  config: SlatuiConfig;
  surfaces: ThemeSurfaces;
  now?: Date;
}

function buildMiniProgressBar(done: number, total: number, barWidth = 5): string {
  if (total <= 0) return "";
  const filled = Math.round((done / total) * barWidth);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, barWidth - filled))}`;
}

export function ProjectGroupCard({
  block,
  isColFocused,
  focusedRow,
  captureOpen,
  layoutMode,
  colInnerWidth,
  config,
  surfaces,
  now = new Date(),
}: ProjectGroupCardProps) {
  const cardInnerWidth = Math.max(12, colInnerWidth - 4);
  const hasSelectedRow =
    isColFocused &&
    !captureOpen &&
    focusedRow >= block.startRowIndex &&
    focusedRow < block.startRowIndex + block.cards.length;

  const borderColor = hasSelectedRow ? PALETTE.blue : surfaces.borderMuted;

  const progressText =
    layoutMode === "wide"
      ? `${block.tasksDone}/${block.tasksTotal} ${buildMiniProgressBar(block.tasksDone, block.tasksTotal)}`
      : `${block.tasksDone}/${block.tasksTotal}`;
  const progressWidth = Bun.stringWidth(progressText) + 1;
  const headerRaw = `◆ ${block.projectSlug ? `@${block.projectSlug} ` : ""}${block.projectTitle}`;
  const headerText = truncateDisplay(headerRaw, Math.max(4, cardInnerWidth - progressWidth - 1));

  const ddlInfo = formatShortDeadline(block.deadlineAt, now, {
    compact: layoutMode !== "wide",
  });
  const ddlLine = ddlInfo.text
    ? layoutMode === "wide"
      ? `DDL ${block.milestoneLabel ? `${block.milestoneLabel} · ` : ""}${ddlInfo.text}`
      : `DDL ${ddlInfo.text}`
    : "";

  let localOffset = 0;

  return (
    <box
      flexDirection="column"
      width="100%"
      border
      borderStyle={hasSelectedRow ? "rounded" : "single"}
      borderColor={borderColor}
      backgroundColor={surfaces.cardBg}
      paddingLeft={1}
      paddingRight={1}
    >
      <box flexDirection="row" justifyContent="space-between" width="100%" height={1}>
        <text fg={PALETTE.lavender} flexShrink={1}>
          {headerText}
        </text>
        <text fg={PALETTE.teal} flexShrink={0}>
          {progressText}
        </text>
      </box>

      {ddlLine ? (
        <text fg={urgencyColor(ddlInfo.urgency)}>
          {truncateDisplay(ddlLine, Math.max(4, cardInnerWidth - 1))}
        </text>
      ) : null}

      {block.stages.map((stage, stageIdx) => {
        const stageHeader =
          stage.stageTitle !== null
            ? truncateDisplay(
                `▸ ${stage.stageTitle} (${stage.doneCount}/${stage.totalCount})`,
                Math.max(4, cardInnerWidth - 1),
              )
            : null;
        const stageKey = stage.stageId ?? `__unstaged_${stageIdx}`;

        return (
          <box key={stageKey} flexDirection="column" width="100%">
            {stageHeader ? <text fg={PALETTE.subtext0}>{stageHeader}</text> : null}
            {stage.tasks.map((task) => {
              const rowIdx = block.startRowIndex + localOffset;
              localOffset += 1;
              const isRowSelected = isColFocused && rowIdx === focusedRow && !captureOpen;
              const statusInfo = STATUS_META[task.status];
              const prio = priorityBadge(task.priority);

              const ownTime = formatShortDeadline(task.due_at ?? task.scheduled_at, now, {
                compact: true,
              });
              const waitingAge =
                task.status === "waiting" ? formatWaitingDuration(task.waiting_since, now) : "";
              const badgeParts: string[] = [];
              if (ownTime.text) {
                badgeParts.push(ownTime.text);
              }
              if (waitingAge && (layoutMode === "wide" || !ownTime.text)) {
                badgeParts.push(`wait:${waitingAge}`);
              } else if (task.checklist_total > 0 && (layoutMode !== "wide" || !ownTime.text)) {
                badgeParts.push(`${task.checklist_done}/${task.checklist_total}`);
              }

              const cursor = isRowSelected ? "❯" : " ";
              const rightFg =
                ownTime.urgency !== "none" ? urgencyColor(ownTime.urgency) : prio.color;

              if (layoutMode !== "wide") {
                const prioWidth = prio.label ? Bun.stringWidth(prio.label) + 1 : 0;
                const maxTitleWidth = Math.max(6, cardInnerWidth - prioWidth - 1);
                const titleLine = truncateDisplay(
                  `${cursor} ${statusInfo.icon} #${task.seq_id} ${task.title}`,
                  maxTitleWidth,
                );
                const compactTime = ownTime.text.includes(" · ")
                  ? (ownTime.text.split(" · ")[1] ?? ownTime.text)
                  : ownTime.text;
                const metaMaxWidth = Math.max(4, cardInnerWidth - 1);
                const fullMeta = `  [${task.kind}]${badgeParts.length > 0 ? ` · ${badgeParts.join(" · ")}` : ""}`;
                const compactParts = [`[${task.kind}]`];
                if (compactTime) compactParts.push(compactTime);
                if (waitingAge && !compactTime) compactParts.push(`wait:${waitingAge}`);
                else if (task.checklist_total > 0 && !ownTime.text) {
                  compactParts.push(`${task.checklist_done}/${task.checklist_total}`);
                }
                const compactMeta = `  ${compactParts.join(" · ")}`;
                const metaLine =
                  Bun.stringWidth(fullMeta) <= metaMaxWidth
                    ? fullMeta
                    : Bun.stringWidth(compactMeta) <= metaMaxWidth
                      ? compactMeta
                      : truncateDisplay(`  [${task.kind}]`, metaMaxWidth);
                return (
                  <box
                    id={task.id}
                    key={task.id}
                    flexDirection="column"
                    width="100%"
                    backgroundColor={isRowSelected ? surfaces.selectedCardBg : undefined}
                  >
                    <box flexDirection="row" justifyContent="space-between" width="100%" height={1}>
                      <text
                        fg={
                          isRowSelected
                            ? PALETTE.text
                            : task.status === "done"
                              ? PALETTE.overlay1
                              : PALETTE.text
                        }
                        flexShrink={1}
                      >
                        {titleLine}
                      </text>
                      {prio.label ? (
                        <text fg={rightFg} flexShrink={0}>
                          {prio.label}
                        </text>
                      ) : null}
                    </box>
                    <text
                      fg={
                        ownTime.urgency !== "none"
                          ? urgencyColor(ownTime.urgency)
                          : kindColor(config, task.kind)
                      }
                    >
                      {metaLine}
                    </text>
                  </box>
                );
              }

              const rightParts = [...badgeParts];
              if (prio.label) {
                rightParts.push(prio.label);
              }
              const rightText = rightParts.join(" ");
              const rightWidth = rightText ? Bun.stringWidth(rightText) + 1 : 0;
              const maxLeftWidth = Math.max(6, cardInnerWidth - rightWidth - 1);

              const leftPrefix = `${cursor} ${statusInfo.icon} #${task.seq_id} [${task.kind}] `;
              const leftText = truncateDisplay(`${leftPrefix}${task.title}`, maxLeftWidth);

              return (
                <box
                  id={task.id}
                  key={task.id}
                  flexDirection="row"
                  justifyContent="space-between"
                  width="100%"
                  height={1}
                  backgroundColor={isRowSelected ? surfaces.selectedCardBg : undefined}
                >
                  <text
                    fg={
                      isRowSelected
                        ? PALETTE.text
                        : task.status === "done"
                          ? PALETTE.overlay1
                          : kindColor(config, task.kind)
                    }
                    flexShrink={1}
                  >
                    {leftText}
                  </text>
                  {rightText ? (
                    <text fg={rightFg} flexShrink={0}>
                      {rightText}
                    </text>
                  ) : null}
                </box>
              );
            })}
          </box>
        );
      })}
    </box>
  );
}
