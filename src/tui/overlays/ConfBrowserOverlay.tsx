import { formatCountdown } from "../../core/services/time.ts";
import type { ConferenceCatalogRecord } from "../../core/types.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { PALETTE, type ThemeSurfaces, urgencyColor } from "../theme.ts";

export interface ConfBrowserOverlayProps {
  query: string;
  searchFocused: boolean;
  subFilter: string;
  rankFilter: string;
  results: ConferenceCatalogRecord[];
  watchedKeys: ReadonlySet<string>;
  selectedIndex: number;
  width: number;
  height: number;
  surfaces: ThemeSurfaces;
  onQueryInput: (value: string) => void;
  onQuerySubmit: (value: string) => void;
}

const MAX_VISIBLE_ROWS = 10;

export function ConfBrowserOverlay({
  query,
  searchFocused,
  subFilter,
  rankFilter,
  results,
  watchedKeys,
  selectedIndex,
  width,
  height,
  surfaces,
  onQueryInput,
  onQuerySubmit,
}: ConfBrowserOverlayProps) {
  const modalWidth = Math.max(48, Math.min(86, width - 6));
  const maxHeight = Math.max(14, height - 4);
  const innerWidth = modalWidth - 4;
  const clampedIdx =
    results.length > 0 ? Math.max(0, Math.min(selectedIndex, results.length - 1)) : 0;

  let startIndex = 0;
  if (results.length > MAX_VISIBLE_ROWS) {
    startIndex = Math.max(0, clampedIdx - Math.floor(MAX_VISIBLE_ROWS / 2));
    if (startIndex + MAX_VISIBLE_ROWS > results.length) {
      startIndex = results.length - MAX_VISIBLE_ROWS;
    }
  }
  const visible = results.slice(startIndex, startIndex + MAX_VISIBLE_ROWS);
  const rangeText =
    results.length > MAX_VISIBLE_ROWS
      ? ` (${startIndex + 1}-${startIndex + visible.length}/${results.length})`
      : "";

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      justifyContent="center"
      alignItems="center"
      zIndex={25}
    >
      <box
        width={modalWidth}
        maxHeight={maxHeight}
        flexDirection="column"
        border
        borderStyle="rounded"
        borderColor={PALETTE.sky}
        backgroundColor={surfaces.overlayBg}
        title={` Conference Browser${rangeText} `}
        padding={1}
        gap={1}
      >
        <box flexDirection="row" justifyContent="space-between" width="100%">
          <text fg={PALETTE.mauve}>{`Sub: ${subFilter || "ALL"} (Tab)`}</text>
          <text fg={PALETTE.peach}>{`CCF: ${rankFilter || "ALL"} (Ctrl+R)`}</text>
        </box>

        <input
          focused={searchFocused}
          value={query}
          placeholder={
            searchFocused
              ? "Type query, Enter to finish searching..."
              : "Press / to search conference key, edition, title, or sub..."
          }
          backgroundColor={surfaces.inputBg}
          textColor={PALETTE.text}
          onInput={onQueryInput}
          onSubmit={onQuerySubmit}
        />

        <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={0}>
          {visible.length === 0 ? (
            <text fg={PALETTE.overlay0}>No matching conferences.</text>
          ) : (
            visible.map((entry, localIdx) => {
              const absoluteIdx = startIndex + localIdx;
              const active = absoluteIdx === clampedIdx;
              const watched = watchedKeys.has(entry.conf_key);
              const cd = entry.deadline_at ? formatCountdown(entry.deadline_at) : null;
              const rank = entry.rank_ccf ? `CCF-${entry.rank_ccf}` : "-";
              const round =
                entry.round_key !== "main" ? ` (${entry.round_label || entry.round_key})` : "";
              const watchTag = watched ? "★" : " ";
              const line = `${active ? ">" : " "} ${watchTag} ${entry.conf_key} ${entry.year} [${entry.sub}/${rank}] ${entry.edition_id}${round}`;
              return (
                <box key={entry.id} flexDirection="row" justifyContent="space-between" width="100%">
                  <text
                    fg={active ? PALETTE.blue : watched ? PALETTE.yellow : PALETTE.text}
                    bg={active ? PALETTE.surface0 : undefined}
                  >
                    {truncateDisplay(line, Math.max(12, innerWidth - 10))}
                  </text>
                  <text fg={cd ? urgencyColor(cd.urgency) : PALETTE.overlay1}>
                    {cd?.text || "TBD"}
                  </text>
                </box>
              );
            })
          )}
        </scrollbox>

        <text fg={PALETTE.overlay1}>
          {truncateDisplay(
            searchFocused
              ? "Type to filter · Up/Down move · Enter finish search · Esc close"
              : "/ search · j/k move · Tab sub · Ctrl+R rank · w watch · b bind · o open · Esc close",
            innerWidth,
          )}
        </text>
      </box>
    </box>
  );
}
