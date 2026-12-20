import type { SlatuiConfig } from "../../config/schema.ts";
import { formatCountdown, formatLocalDateTime } from "../../core/services/time.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { buildMiniProgressBar, type TreeItem, type TreeRow } from "../state/tree-model.ts";
import {
  areaColor,
  areaShort,
  kindColor,
  PALETTE,
  STATUS_META,
  type ThemeSurfaces,
  urgencyColor,
} from "../theme.ts";

export interface TreeViewProps {
  rows: TreeRow[];
  selectedIndex: number;
  width: number;
  config: SlatuiConfig;
  surfaces: ThemeSurfaces;
  createChildOpen: boolean;
  createChildText: string;
  createChildLabel: string;
  onCreateChildInput: (value: string) => void;
  onCreateChildSubmit: (value: string) => void;
}

function renderInspector(item: TreeItem | undefined, innerWidth: number, config: SlatuiConfig) {
  if (!item) {
    return <text fg={PALETTE.overlay0}>Select a node to inspect.</text>;
  }

  const aColor = areaColor(config, item.areaKey);
  const aShort = areaShort(config, item.areaKey);
  const stats = item.stats;
  const statsLine = `Done ${stats.done}/${stats.total}  WIP ${stats.wip}  Wait ${stats.waiting}${stats.deferred > 0 ? `  Defer ${stats.deferred}` : ""}`;
  const bar = buildMiniProgressBar(stats.done, stats.total, 10);

  if (item.kind === "area") {
    const privacy = item.areaConfig?.default_privacy ?? config.ai.default_privacy;
    const nextMs = item.nextMilestone;
    const nextCd = nextMs ? formatCountdown(nextMs.deadline_at) : null;
    return (
      <box flexDirection="column" gap={1}>
        <text fg={aColor}>{truncateDisplay(`[${aShort}] ${item.label}`, innerWidth)}</text>
        <text fg={PALETTE.subtext1}>{`Default privacy: ${privacy}`}</text>
        <text fg={PALETTE.subtext1}>{`Projects: ${item.projectCount ?? 0}`}</text>
        <text fg={PALETTE.teal}>{truncateDisplay(`${bar} ${statsLine}`, innerWidth)}</text>
        {nextMs && nextCd ? (
          <text fg={urgencyColor(nextCd.urgency)}>
            {truncateDisplay(
              `Next DDL: ${nextMs.venue || nextMs.label} (${nextCd.text})`,
              innerWidth,
            )}
          </text>
        ) : (
          <text fg={PALETTE.overlay0}>No upcoming area milestone.</text>
        )}
      </box>
    );
  }

  const node = item.node;
  if (!node) return null;

  if (item.kind === "project") {
    const activeSub = item.activeSubmission;
    const pastSubs = (item.submissions ?? []).filter((s) => !s.is_active);
    const milestones = item.milestones ?? [];
    return (
      <box flexDirection="column" gap={1}>
        <box flexDirection="column">
          <text fg={aColor}>
            {truncateDisplay(
              `[${aShort}] ${node.slug ? `@${node.slug} ` : ""}${node.title}`,
              innerWidth,
            )}
          </text>
          <text fg={PALETTE.subtext0}>{`Privacy: ${node.privacy} · #${node.seq_id}`}</text>
          <text fg={PALETTE.teal}>{truncateDisplay(`${bar} ${statsLine}`, innerWidth)}</text>
        </box>

        <box flexDirection="column">
          <text fg={PALETTE.lavender}>
            {activeSub ? `Venue: ${activeSub.venue_label} (${activeSub.status})` : "Venue: unbound"}
          </text>
          {milestones.length > 0 ? (
            milestones.map((ms) => {
              const cd = formatCountdown(ms.deadline_at);
              return (
                <text key={ms.id} fg={urgencyColor(cd.urgency)}>
                  {truncateDisplay(
                    `  ${ms.label || ms.phase}: ${cd.text}${ms.locked ? " [LOCKED]" : ""}`,
                    innerWidth,
                  )}
                </text>
              );
            })
          ) : (
            <text fg={PALETTE.overlay0}> (no upcoming milestones)</text>
          )}
        </box>

        {pastSubs.length > 0 ? (
          <box flexDirection="column">
            <text fg={PALETTE.subtext1}>History:</text>
            {pastSubs.slice(0, 4).map((sub) => (
              <text key={sub.id} fg={PALETTE.overlay1}>
                {truncateDisplay(`  ${sub.venue_label} (${sub.status})`, innerWidth)}
              </text>
            ))}
          </box>
        ) : null}

        {node.links.length > 0 ? (
          <box flexDirection="column">
            <text fg={PALETTE.sky}>Links (o to open):</text>
            {(() => {
              const linkKeyCounts = new Map<string, number>();
              return node.links.slice(0, 4).map((link) => {
                const baseKey = `${link.kind}:${link.label}:${link.target}`;
                const seen = (linkKeyCounts.get(baseKey) ?? 0) + 1;
                linkKeyCounts.set(baseKey, seen);
                return (
                  <text key={`${baseKey}#${seen}`} fg={PALETTE.subtext1}>
                    {truncateDisplay(`  [${link.kind}] ${link.label}`, innerWidth)}
                  </text>
                );
              });
            })()}
          </box>
        ) : null}

        {node.notes.trim() ? (
          <text fg={PALETTE.text}>
            {truncateDisplay(`Notes: ${node.notes.trim()}`, innerWidth)}
          </text>
        ) : null}
      </box>
    );
  }

  if (item.kind === "stage") {
    return (
      <box flexDirection="column" gap={1}>
        <text fg={aColor}>{truncateDisplay(`[${aShort}] Stage: ${node.title}`, innerWidth)}</text>
        <text fg={PALETTE.subtext0}>{`#${node.seq_id} · Status: ${node.status}`}</text>
        <text fg={PALETTE.teal}>{truncateDisplay(`${bar} ${statsLine}`, innerWidth)}</text>
        {node.notes.trim() ? (
          <text fg={PALETTE.text}>
            {truncateDisplay(`Notes: ${node.notes.trim()}`, innerWidth)}
          </text>
        ) : null}
      </box>
    );
  }

  const statusMeta = STATUS_META[node.status];
  const scheduledCd = formatCountdown(node.scheduled_at);
  const dueCd = formatCountdown(node.due_at);
  return (
    <box flexDirection="column" gap={1}>
      <text fg={aColor}>
        {truncateDisplay(`[${aShort}] #${node.seq_id} ${node.title}`, innerWidth)}
      </text>
      <text fg={kindColor(config, node.kind)}>
        {truncateDisplay(
          `${statusMeta.icon} ${statusMeta.label} · [${node.kind}] · ${node.priority} · ${node.privacy}`,
          innerWidth,
        )}
      </text>
      {node.external_ref ? (
        <text fg={PALETTE.subtext1}>
          {truncateDisplay(`Ref: ${node.external_ref}`, innerWidth)}
        </text>
      ) : null}
      {node.scheduled_at ? (
        <text fg={urgencyColor(scheduledCd.urgency)}>
          {truncateDisplay(
            `At: ${formatLocalDateTime(node.scheduled_at)} (${scheduledCd.text})`,
            innerWidth,
          )}
        </text>
      ) : null}
      {node.due_at ? (
        <text fg={urgencyColor(dueCd.urgency)}>
          {truncateDisplay(`Due: ${formatLocalDateTime(node.due_at)} (${dueCd.text})`, innerWidth)}
        </text>
      ) : null}
      {node.recurrence ? (
        <text fg={PALETTE.subtext1}>
          {truncateDisplay(`Repeat: +${node.recurrence}`, innerWidth)}
        </text>
      ) : null}
      {node.defer_until ? (
        <text fg={PALETTE.overlay1}>
          {truncateDisplay(`Defer: ${formatLocalDateTime(node.defer_until)}`, innerWidth)}
        </text>
      ) : null}
      {node.blocker_note ? (
        <text fg={PALETTE.yellow}>
          {truncateDisplay(`Blocked: ${node.blocker_note}`, innerWidth)}
        </text>
      ) : null}
      {node.links.length > 0 ? (
        <text fg={PALETTE.sky}>
          {truncateDisplay(
            `Links (${node.links.length}, o to open): ${node.links[0]?.label ?? ""}`,
            innerWidth,
          )}
        </text>
      ) : null}
      {node.notes.trim() ? (
        <text fg={PALETTE.text}>{truncateDisplay(`Notes: ${node.notes.trim()}`, innerWidth)}</text>
      ) : null}
    </box>
  );
}

export function TreeView({
  rows,
  selectedIndex,
  width,
  config,
  surfaces,
  createChildOpen,
  createChildText,
  createChildLabel,
  onCreateChildInput,
  onCreateChildSubmit,
}: TreeViewProps) {
  const showInspector = width >= 110;
  const usableWidth = Math.max(30, width - 4);
  const treePanelWidth = showInspector ? Math.floor(usableWidth * 0.65) : usableWidth;
  const inspectorWidth = showInspector ? usableWidth - treePanelWidth - 1 : 0;
  // Border (2) + padding (2) + scrollbox scrollbar (1) + CJK boundary margin (1) = 6 cols.
  const treeInnerWidth = Math.max(18, treePanelWidth - 6);
  const inspectorInnerWidth = Math.max(16, inspectorWidth - 4);
  const selectedRow = rows[selectedIndex];

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      width="100%"
      backgroundColor={surfaces.panelBg}
      paddingLeft={1}
      paddingRight={1}
    >
      <box flexDirection="row" flexGrow={1} width="100%" gap={1}>
        <box
          width={showInspector ? treePanelWidth : "100%"}
          flexGrow={showInspector ? 0 : 1}
          flexDirection="column"
          border
          borderStyle="rounded"
          borderColor={surfaces.borderActive}
          backgroundColor={surfaces.panelBg}
          title=" Tree (Area → Project → Stage → Task) "
          paddingLeft={1}
          paddingRight={1}
        >
          <scrollbox
            ref={(box) => {
              const id = rows[selectedIndex]?.id;
              if (id) box?.scrollChildIntoView(id);
            }}
            flexDirection="column"
            flexGrow={1}
            width="100%"
            scrollY
            gap={0}
          >
            {rows.length === 0 ? (
              <text fg={PALETTE.overlay0}>(empty workspace)</text>
            ) : (
              rows.map((row, idx) => {
                const { item } = row;
                const isSelected = idx === selectedIndex && !createChildOpen;
                const indent = "  ".repeat(item.depth);
                const glyph = row.hasChildren ? (row.isExpanded ? "▾" : "▸") : "·";
                const aColor = areaColor(config, item.areaKey);

                let line = "";
                let fg: string = PALETTE.text;

                if (item.kind === "area") {
                  const privacyTag = item.areaConfig?.default_privacy === "public" ? "pub" : "prv";
                  const bar = buildMiniProgressBar(item.stats.done, item.stats.total, 5);
                  line = `${indent}${glyph} ${item.label} [${privacyTag}] ${bar} ${item.stats.done}/${item.stats.total}`;
                  fg = aColor;
                } else if (item.kind === "project") {
                  const slug = item.node?.slug ? `@${item.node.slug} ` : "";
                  const privacyTag = item.node?.privacy === "public" ? "pub" : "prv";
                  const ddl = item.nextMilestone
                    ? ` · ${item.nextMilestone.venue || item.nextMilestone.phase} ${formatCountdown(item.nextMilestone.deadline_at).text}`
                    : "";
                  const bar = buildMiniProgressBar(item.stats.done, item.stats.total, 5);
                  line = `${indent}${glyph} ${slug}${item.label} [${privacyTag}] ${bar} ${item.stats.done}/${item.stats.total}${ddl}`;
                  fg = PALETTE.lavender;
                } else if (item.kind === "stage") {
                  const bar = buildMiniProgressBar(item.stats.done, item.stats.total, 4);
                  line = `${indent}${glyph} ${item.label} ${bar} ${item.stats.done}/${item.stats.total}`;
                  fg = PALETTE.subtext1;
                } else if (item.node) {
                  const statusMeta = STATUS_META[item.node.status];
                  line = `${indent}${statusMeta.icon} #${item.node.seq_id} [${item.node.kind}] ${item.node.title}`;
                  fg =
                    item.node.status === "done"
                      ? PALETTE.overlay1
                      : kindColor(config, item.node.kind);
                }

                return (
                  <text
                    key={row.id}
                    id={row.id}
                    fg={isSelected ? PALETTE.blue : fg}
                    bg={isSelected ? PALETTE.surface0 : undefined}
                  >
                    {truncateDisplay(`${isSelected ? ">" : " "}${line}`, treeInnerWidth)}
                  </text>
                );
              })
            )}
          </scrollbox>
        </box>

        {showInspector ? (
          <box
            flexGrow={1}
            flexDirection="column"
            border
            borderStyle="single"
            borderColor={surfaces.borderMuted}
            backgroundColor={surfaces.panelBg}
            title=" Scope Inspector "
            paddingLeft={1}
            paddingRight={1}
          >
            <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={0}>
              {renderInspector(selectedRow?.item, inspectorInnerWidth, config)}
            </scrollbox>
          </box>
        ) : null}
      </box>

      {createChildOpen ? (
        <box
          height={3}
          width="100%"
          border
          borderStyle="rounded"
          borderColor={PALETTE.green}
          backgroundColor={surfaces.overlayBg}
          title={` New ${createChildLabel} (Enter create · Esc cancel) `}
          paddingLeft={1}
          paddingRight={1}
          justifyContent="center"
        >
          <input
            focused
            value={createChildText}
            placeholder={
              createChildLabel.startsWith("Project")
                ? "@slug Project title (or plain title)"
                : "Title..."
            }
            backgroundColor={surfaces.inputBg}
            textColor={PALETTE.text}
            onInput={onCreateChildInput}
            onSubmit={onCreateChildSubmit}
          />
        </box>
      ) : null}
    </box>
  );
}
