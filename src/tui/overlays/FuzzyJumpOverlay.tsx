import type { SlatuiConfig } from "../../config/schema.ts";
import { formatCountdown } from "../../core/services/time.ts";
import type { ConferenceCatalogRecord, NodeRecord } from "../../core/types.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { areaShort, PALETTE, STATUS_META, type ThemeSurfaces } from "../theme.ts";

export type FuzzyJumpEntry =
  | { kind: "node"; id: string; node: NodeRecord }
  | { kind: "conf"; id: string; catalog: ConferenceCatalogRecord };

export interface FuzzyJumpOverlayProps {
  query: string;
  results: FuzzyJumpEntry[];
  selectedIndex: number;
  width: number;
  config: SlatuiConfig;
  surfaces: ThemeSurfaces;
  onQueryInput: (value: string) => void;
  onQuerySubmit: (value: string) => void;
}

const MAX_VISIBLE_RESULTS = 10;

export function FuzzyJumpOverlay({
  query,
  results,
  selectedIndex,
  width,
  config,
  surfaces,
  onQueryInput,
  onQuerySubmit,
}: FuzzyJumpOverlayProps) {
  const modalWidth = Math.max(42, Math.min(76, width - 6));
  const innerWidth = modalWidth - 4;
  const clampedIdx =
    results.length > 0 ? Math.max(0, Math.min(selectedIndex, results.length - 1)) : 0;
  let startIndex = 0;
  if (results.length > MAX_VISIBLE_RESULTS) {
    startIndex = Math.max(0, clampedIdx - Math.floor(MAX_VISIBLE_RESULTS / 2));
    if (startIndex + MAX_VISIBLE_RESULTS > results.length) {
      startIndex = results.length - MAX_VISIBLE_RESULTS;
    }
  }
  const visibleResults = results.slice(startIndex, startIndex + MAX_VISIBLE_RESULTS);
  const rangeText =
    results.length > MAX_VISIBLE_RESULTS
      ? ` (${startIndex + 1}-${startIndex + visibleResults.length}/${results.length})`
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
      zIndex={20}
    >
      <box
        width={modalWidth}
        flexDirection="column"
        border
        borderStyle="rounded"
        borderColor={PALETTE.teal}
        backgroundColor={surfaces.overlayBg}
        title={` Fuzzy Jump (/ or Ctrl+P)${rangeText} `}
        padding={1}
        gap={1}
      >
        <input
          focused
          value={query}
          placeholder="Search #id, @slug, ref, title, tag, or conference..."
          backgroundColor={surfaces.inputBg}
          textColor={PALETTE.text}
          onInput={onQueryInput}
          onSubmit={onQuerySubmit}
        />

        <box flexDirection="column">
          {visibleResults.length === 0 ? (
            <text fg={PALETTE.overlay0}>No matching nodes or conferences.</text>
          ) : (
            visibleResults.map((entry, localIdx) => {
              const absoluteIdx = startIndex + localIdx;
              const active = absoluteIdx === clampedIdx;

              if (entry.kind === "conf") {
                const cat = entry.catalog;
                const cd = cat.deadline_at ? formatCountdown(cat.deadline_at).text : "TBD";
                const rank = cat.rank_ccf ? ` CCF-${cat.rank_ccf}` : "";
                const line = `${active ? ">" : " "} [CONF] ${cat.conf_key} ${cat.year} (${cat.edition_id}${rank}) · ${cd}`;
                return (
                  <text
                    key={entry.id}
                    fg={active ? PALETTE.blue : PALETTE.yellow}
                    bg={active ? PALETTE.surface0 : undefined}
                  >
                    {truncateDisplay(line, innerWidth)}
                  </text>
                );
              }

              const node = entry.node;
              const statusIcon = STATUS_META[node.status].icon;
              const areaBadge = areaShort(config, node.area_key);
              const extra =
                node.node_type === "project"
                  ? ` @${node.slug ?? node.seq_id}`
                  : node.external_ref
                    ? ` ${node.external_ref}`
                    : "";
              const line = `${active ? ">" : " "} ${statusIcon} #${node.seq_id} [${areaBadge}] ${node.node_type}:${node.title}${extra}`;
              return (
                <text
                  key={entry.id}
                  fg={active ? PALETTE.blue : PALETTE.text}
                  bg={active ? PALETTE.surface0 : undefined}
                >
                  {truncateDisplay(line, innerWidth)}
                </text>
              );
            })
          )}
        </box>

        <text fg={PALETTE.overlay1}>Up/Down select · Enter jump · Esc close</text>
      </box>
    </box>
  );
}
