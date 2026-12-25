import type { SlatuiConfig } from "../../config/schema.ts";
import { formatCountdown } from "../../core/services/time.ts";
import { truncateDisplay } from "../state/board-model.ts";
import type { RadarData } from "../state/radar-model.ts";
import { areaColor, areaShort, PALETTE, type ThemeSurfaces, urgencyColor } from "../theme.ts";

export type RadarSection = "milestones" | "watched" | "agenda";

export interface RadarViewProps {
  data: RadarData;
  activeSection: RadarSection;
  indices: Record<RadarSection, number>;
  width: number;
  config: SlatuiConfig;
  surfaces: ThemeSurfaces;
  syncing: boolean;
}

export function RadarView({
  data,
  activeSection,
  indices,
  width,
  config,
  surfaces,
  syncing,
}: RadarViewProps) {
  const isWide = width >= 100;
  const fullInnerWidth = Math.max(24, width - 6);
  const halfInnerWidth = Math.max(18, Math.floor((width - 8) / 2));

  const renderMilestonesBox = (innerWidth: number) => {
    const focused = activeSection === "milestones";
    return (
      <box
        flexDirection="column"
        flexGrow={1}
        width="100%"
        border
        borderStyle={focused ? "rounded" : "single"}
        borderColor={focused ? surfaces.borderActive : surfaces.borderMuted}
        backgroundColor={surfaces.panelBg}
        title={` Active Hard Deadlines & Milestones (${data.milestones.length}) `}
        paddingLeft={1}
        paddingRight={1}
      >
        <scrollbox
          ref={(box) => {
            if (focused) box?.scrollChildIntoView(`milestones-${indices.milestones}`);
          }}
          flexDirection="column"
          flexGrow={1}
          width="100%"
          scrollY
          gap={0}
        >
          {data.milestones.length === 0 ? (
            <text fg={PALETTE.overlay0}>(no upcoming hard deadlines)</text>
          ) : (
            data.milestones.map((row, idx) => {
              const selected = focused && idx === indices.milestones;
              const aShort = areaShort(config, row.area_key);
              const lockTag = row.locked ? " [LOCKED]" : "";
              const leftLabel = row.remainingTasks > 0 ? ` · ${row.remainingTasks} left` : "";
              const projTag = row.project_slug ? ` @${row.project_slug}` : "";
              const line = `${selected ? ">" : " "} [${aShort}] ${row.title}${projTag}: ${row.pipelineSummary}${lockTag}${leftLabel}`;
              return (
                <box
                  key={row.id}
                  id={`milestones-${idx}`}
                  flexDirection="row"
                  justifyContent="space-between"
                  width="100%"
                >
                  <text
                    fg={selected ? PALETTE.blue : areaColor(config, row.area_key)}
                    bg={selected ? PALETTE.surface0 : undefined}
                  >
                    {truncateDisplay(line, Math.max(12, innerWidth - 10))}
                  </text>
                  <text fg={urgencyColor(row.countdown.urgency)}>{row.countdown.text}</text>
                </box>
              );
            })
          )}
        </scrollbox>
      </box>
    );
  };

  const renderWatchedBox = (innerWidth: number) => {
    const focused = activeSection === "watched";
    const syncLabel = syncing
      ? "syncing..."
      : data.lastSyncAt
        ? `synced ${data.lastSyncAt.slice(0, 10)}`
        : "never synced";
    return (
      <box
        flexDirection="column"
        flexGrow={1}
        flexBasis={0}
        border
        borderStyle={focused ? "rounded" : "single"}
        borderColor={focused ? surfaces.borderActive : surfaces.borderMuted}
        backgroundColor={surfaces.panelBg}
        title={` Watched Conferences (${data.watched.length}) · ${syncLabel} `}
        paddingLeft={1}
        paddingRight={1}
      >
        <scrollbox
          ref={(box) => {
            if (focused) box?.scrollChildIntoView(`watched-${indices.watched}`);
          }}
          flexDirection="column"
          flexGrow={1}
          width="100%"
          scrollY
          gap={0}
        >
          {data.watched.length === 0 ? (
            <text fg={PALETTE.overlay0}>Press c to browse & watch conferences.</text>
          ) : (
            data.watched.map((item, idx) => {
              const selected = focused && idx === indices.watched;
              const cat = item.catalog;
              const cd = cat?.deadline_at ? formatCountdown(cat.deadline_at) : null;
              const rank = cat?.rank_ccf ? ` CCF-${cat.rank_ccf}` : "";
              const core = cat?.rank_core ? `/${cat.rank_core}` : "";
              const bound =
                item.bound_project_slugs.length > 0
                  ? ` [BOUND ${item.bound_project_slugs.join(",")}]`
                  : "";
              const updated =
                item.unacknowledged_changes > 0 ? ` [UPDATED x${item.unacknowledged_changes}]` : "";
              const tbd = cat?.is_tbd ? " [TBD]" : "";
              const editionYear = cat ? ` '${String(cat.year).slice(-2)}` : "";
              const roundSuffix =
                cat && cat.round_key !== "main" ? ` (${cat.round_label || cat.round_key})` : "";
              const text = `${selected ? ">" : " "} ${item.watch.conf_key}${editionYear}${roundSuffix}${rank}${core}${bound}${updated}${tbd}`;
              return (
                <box
                  key={item.watch.conf_key}
                  id={`watched-${idx}`}
                  flexDirection="column"
                  width="100%"
                >
                  <box flexDirection="row" justifyContent="space-between" width="100%">
                    <text
                      fg={selected ? PALETTE.blue : PALETTE.text}
                      bg={selected ? PALETTE.surface0 : undefined}
                    >
                      {truncateDisplay(text, Math.max(10, innerWidth - 8))}
                    </text>
                    <text fg={cd ? urgencyColor(cd.urgency) : PALETTE.overlay1}>
                      {cd?.text || "TBD"}
                    </text>
                  </box>
                  {item.latest_change_summary ? (
                    <text fg={PALETTE.yellow}>
                      {truncateDisplay(`    ↳ ${item.latest_change_summary}`, innerWidth)}
                    </text>
                  ) : null}
                </box>
              );
            })
          )}
        </scrollbox>
      </box>
    );
  };

  const renderAgendaBox = (innerWidth: number) => {
    const focused = activeSection === "agenda";
    return (
      <box
        flexDirection="column"
        flexGrow={1}
        flexBasis={0}
        border
        borderStyle={focused ? "rounded" : "single"}
        borderColor={focused ? surfaces.borderActive : surfaces.borderMuted}
        backgroundColor={surfaces.panelBg}
        title={` Today & Next 7d Agenda (${data.agenda.length}) `}
        paddingLeft={1}
        paddingRight={1}
      >
        <scrollbox
          ref={(box) => {
            if (focused) box?.scrollChildIntoView(`agenda-${indices.agenda}`);
          }}
          flexDirection="column"
          flexGrow={1}
          width="100%"
          scrollY
          gap={0}
        >
          {data.agenda.length === 0 ? (
            <text fg={PALETTE.overlay0}>(nothing due or scheduled in next 7d)</text>
          ) : (
            data.agenda.map((entry, idx) => {
              const selected = focused && idx === indices.agenda;
              const aShort = areaShort(config, entry.task.area_key);
              const reasonTag = entry.reason === "defer" ? " [DEFER]" : "";
              const recurTag = entry.task.recurrence ? ` +${entry.task.recurrence}` : "";
              const projTag = entry.projectSlug ? ` @${entry.projectSlug}` : "";
              const bucketColor =
                entry.bucket === "OVERDUE"
                  ? PALETTE.red
                  : entry.bucket === "TODAY"
                    ? PALETTE.yellow
                    : PALETTE.subtext1;
              const line = `${selected ? ">" : " "} [${entry.bucket}] [${aShort}] #${entry.task.seq_id} ${entry.task.title}${projTag}${reasonTag}${recurTag}`;
              return (
                <box
                  key={entry.task.id}
                  id={`agenda-${idx}`}
                  flexDirection="row"
                  justifyContent="space-between"
                  width="100%"
                >
                  <text
                    fg={selected ? PALETTE.blue : bucketColor}
                    bg={selected ? PALETTE.surface0 : undefined}
                  >
                    {truncateDisplay(line, Math.max(10, innerWidth - 8))}
                  </text>
                  <text fg={urgencyColor(entry.countdown.urgency)}>{entry.countdown.text}</text>
                </box>
              );
            })
          )}
        </scrollbox>
      </box>
    );
  };

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      width="100%"
      backgroundColor={surfaces.panelBg}
      paddingLeft={1}
      paddingRight={1}
      gap={0}
    >
      <text
        fg={PALETTE.teal}
      >{`Today: ${data.agenda.filter((i) => i.bucket === "TODAY").length} · Overdue: ${data.agenda.filter((i) => i.bucket === "OVERDUE").length} · t:AI plan`}</text>
      {isWide ? (
        <>
          <box flexGrow={1} flexBasis={0} width="100%">
            {renderMilestonesBox(fullInnerWidth)}
          </box>
          <box flexDirection="row" flexGrow={1} flexBasis={0} width="100%" gap={1}>
            {renderWatchedBox(halfInnerWidth)}
            {renderAgendaBox(halfInnerWidth)}
          </box>
        </>
      ) : (
        <box flexDirection="column" flexGrow={1} width="100%" gap={0}>
          <box flexDirection="row" gap={1} height={1} width="100%">
            {(
              [
                ["milestones", `Milestones(${data.milestones.length})`],
                ["watched", `Watched(${data.watched.length})`],
                ["agenda", `Agenda(${data.agenda.length})`],
              ] as const
            ).map(([section, label]) => {
              const active = section === activeSection;
              return (
                <text
                  key={section}
                  fg={active ? PALETTE.blue : PALETTE.overlay1}
                  bg={active ? PALETTE.surface0 : undefined}
                >
                  {label}
                </text>
              );
            })}
          </box>
          {activeSection === "milestones" ? renderMilestonesBox(fullInnerWidth) : null}
          {activeSection === "watched" ? renderWatchedBox(fullInnerWidth) : null}
          {activeSection === "agenda" ? renderAgendaBox(fullInnerWidth) : null}
        </box>
      )}
    </box>
  );
}
