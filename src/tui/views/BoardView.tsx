import type { SlatuiConfig } from "../../config/schema.ts";
import type { BoardGroupMode, BoardLayoutMode } from "../../core/types.ts";
import { TaskCard } from "../components/TaskCard.tsx";
import { type BoardColumn, getVisibleColumnWindow, truncateDisplay } from "../state/board-model.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface BoardViewProps {
  columns: BoardColumn[];
  focusedCol: number;
  focusedRow: number;
  groupMode: BoardGroupMode;
  layoutMode: BoardLayoutMode;
  width: number;
  config: SlatuiConfig;
  surfaces: ThemeSurfaces;
  captureOpen: boolean;
  captureText: string;
  captureTargetLabel: string;
  onCaptureInput: (value: string) => void;
  onCaptureSubmit: (value: string) => void;
}

export function BoardView({
  columns,
  focusedCol,
  focusedRow,
  groupMode,
  layoutMode,
  width,
  config,
  surfaces,
  captureOpen,
  captureText,
  captureTargetLabel,
  onCaptureInput,
  onCaptureSubmit,
}: BoardViewProps) {
  const maxVisible = layoutMode === "narrow" ? 1 : layoutMode === "medium" ? 3 : columns.length;
  const windowInfo = getVisibleColumnWindow(columns.length, focusedCol, maxVisible);
  const visibleColumns = columns.slice(windowInfo.startIndex, windowInfo.endIndex);
  const sideRailCols =
    layoutMode === "medium"
      ? (windowInfo.hiddenLeft > 0 ? 4 : 0) + (windowInfo.hiddenRight > 0 ? 4 : 0)
      : 0;
  const usableWidth = Math.max(24, width - sideRailCols - 2);
  const perColWidth = Math.max(
    18,
    Math.floor(usableWidth / Math.max(1, visibleColumns.length)) - 2,
  );

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      width="100%"
      backgroundColor={surfaces.panelBg}
      paddingLeft={1}
      paddingRight={1}
    >
      {layoutMode === "narrow" ? (
        <box flexDirection="row" gap={1} height={1} width="100%">
          {columns.map((col, idx) => {
            const active = idx === focusedCol;
            return (
              <text
                key={col.key}
                fg={active ? col.color : PALETTE.overlay1}
                bg={active ? PALETTE.surface0 : undefined}
              >
                {`${col.short}(${col.cards.length})`}
              </text>
            );
          })}
        </box>
      ) : null}

      <box flexDirection="row" flexGrow={1} width="100%" gap={1}>
        {layoutMode === "medium" && windowInfo.hiddenLeft > 0 ? (
          <box
            width={3}
            border
            borderStyle="single"
            borderColor={surfaces.borderMuted}
            alignItems="center"
            justifyContent="center"
          >
            <text fg={PALETTE.overlay1}>{`<${windowInfo.hiddenLeft}`}</text>
          </box>
        ) : null}

        {visibleColumns.map((col, localIdx) => {
          const absoluteColIdx = windowInfo.startIndex + localIdx;
          const isColFocused = absoluteColIdx === focusedCol;
          const headerBorder = isColFocused ? col.color : surfaces.borderMuted;

          return (
            <box
              key={col.key}
              flexGrow={1}
              flexBasis={0}
              flexDirection="column"
              border
              borderStyle={isColFocused ? "rounded" : "single"}
              borderColor={headerBorder}
              backgroundColor={surfaces.panelBg}
              paddingLeft={1}
              paddingRight={1}
              gap={0}
            >
              <box flexDirection="row" justifyContent="space-between" width="100%" height={1}>
                <text fg={col.color}>
                  {truncateDisplay(
                    `${col.label} (${col.cards.length})`,
                    Math.max(8, perColWidth - 10),
                  )}
                </text>
                <text fg={PALETTE.subtext0}>
                  {truncateDisplay(col.summary, Math.max(4, Math.floor(perColWidth / 2)))}
                </text>
              </box>

              <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={0}>
                {col.cards.length === 0 ? (
                  <text fg={PALETTE.overlay0}>(empty)</text>
                ) : (
                  col.cards.map((card, cardIdx) => (
                    <TaskCard
                      key={card.id}
                      card={card}
                      selected={isColFocused && cardIdx === focusedRow && !captureOpen}
                      groupMode={groupMode}
                      layoutMode={layoutMode}
                      colInnerWidth={perColWidth}
                      config={config}
                      surfaces={surfaces}
                    />
                  ))
                )}
              </scrollbox>

              {col.footerSummary ? (
                <box height={1} width="100%">
                  <text fg={PALETTE.overlay1}>
                    {truncateDisplay(col.footerSummary, perColWidth)}
                  </text>
                </box>
              ) : null}
            </box>
          );
        })}

        {layoutMode === "medium" && windowInfo.hiddenRight > 0 ? (
          <box
            width={3}
            border
            borderStyle="single"
            borderColor={surfaces.borderMuted}
            alignItems="center"
            justifyContent="center"
          >
            <text fg={PALETTE.overlay1}>{`${windowInfo.hiddenRight}>`}</text>
          </box>
        ) : null}
      </box>

      {captureOpen ? (
        <box
          height={3}
          width="100%"
          border
          borderStyle="rounded"
          borderColor={PALETTE.green}
          backgroundColor={surfaces.overlayBg}
          title={` Quick Capture → ${captureTargetLabel} `}
          paddingLeft={1}
          paddingRight={1}
          justifyContent="center"
        >
          <input
            focused
            value={captureText}
            placeholder="e.g. Fix ablation table #exp @cvpr27 !high due:3d"
            backgroundColor={surfaces.inputBg}
            textColor={PALETTE.text}
            onInput={onCaptureInput}
            onSubmit={onCaptureSubmit}
          />
        </box>
      ) : null}
    </box>
  );
}
