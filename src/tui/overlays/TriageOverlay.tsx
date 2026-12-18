import type { DailyTriage } from "../../core/schemas/draft.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface TriageOverlayProps {
  phase: "loading" | "error" | "ready";
  triage: DailyTriage | null;
  cached: boolean;
  routeLabel: string | null;
  errorMessage: string | null;
  selectedIndex: number;
  width: number;
  height: number;
  surfaces: ThemeSurfaces;
}

export function TriageOverlay({
  phase,
  triage,
  cached,
  routeLabel,
  errorMessage,
  selectedIndex,
  width,
  height,
  surfaces,
}: TriageOverlayProps) {
  const modalWidth = Math.max(46, Math.min(86, width - 6));
  const maxHeight = Math.max(12, height - 4);
  const innerW = modalWidth - 4;
  const badge = cached ? "cached" : (routeLabel ?? "live");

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
        borderColor={phase === "error" ? PALETTE.red : PALETTE.teal}
        backgroundColor={surfaces.overlayBg}
        title={` Daily Triage (${badge}) `}
        padding={1}
        gap={1}
      >
        {phase === "loading" ? (
          <box flexDirection="column" gap={1}>
            <text fg={PALETTE.yellow}>Generating daily triage...</text>
            <text fg={PALETTE.overlay1}>Esc:cancel</text>
          </box>
        ) : null}

        {phase === "error" ? (
          <box flexDirection="column" gap={1}>
            <text fg={PALETTE.red}>
              {truncateDisplay(errorMessage ?? "Daily triage failed.", innerW)}
            </text>
            <text fg={PALETTE.overlay1}>r:retry Esc:close</text>
          </box>
        ) : null}

        {phase === "ready" && triage ? (
          <>
            <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={1}>
              <box flexDirection="column" gap={0}>
                <text fg={PALETTE.green}>Top Focus:</text>
                {triage.top_focus.length === 0 ? (
                  <text fg={PALETTE.overlay0}> (no focus items)</text>
                ) : (
                  (() => {
                    const seen = new Map<string, number>();
                    return triage.top_focus.map((item, idx) => {
                      const active = idx === selectedIndex;
                      const base = `${item.seq_id}:${item.reason}`;
                      const count = (seen.get(base) ?? 0) + 1;
                      seen.set(base, count);
                      return (
                        <box
                          key={`${base}#${count}`}
                          flexDirection="column"
                          backgroundColor={active ? surfaces.selectedCardBg : undefined}
                        >
                          <text fg={active ? PALETTE.blue : PALETTE.text}>
                            {truncateDisplay(
                              `${active ? ">" : " "} #${item.seq_id} — ${item.reason}`,
                              innerW,
                            )}
                          </text>
                          <text fg={PALETTE.subtext0}>
                            {truncateDisplay(`    Next: ${item.next_action}`, innerW)}
                          </text>
                        </box>
                      );
                    });
                  })()
                )}
              </box>

              {triage.warnings.length > 0 ? (
                <box flexDirection="column" gap={0}>
                  <text fg={PALETTE.peach}>Warnings:</text>
                  {triage.warnings.map((w, idx) => {
                    const fg =
                      w.severity === "critical"
                        ? PALETTE.red
                        : w.severity === "warning"
                          ? PALETTE.yellow
                          : PALETTE.sky;
                    const ref = w.seq_id ? ` #${w.seq_id}` : "";
                    const key = `warn-${idx}-${w.area_key}-${w.seq_id ?? "none"}`;
                    return (
                      <text key={key} fg={fg}>
                        {truncateDisplay(
                          `  [${w.severity.toUpperCase()}/${w.area_key}]${ref} ${w.message}`,
                          innerW,
                        )}
                      </text>
                    );
                  })}
                </box>
              ) : null}
            </scrollbox>
            <text fg={PALETTE.overlay1}>
              {truncateDisplay("j/k:select  Enter:jump to Board  r:refresh  Esc:close", innerW)}
            </text>
          </>
        ) : null}
      </box>
    </box>
  );
}
