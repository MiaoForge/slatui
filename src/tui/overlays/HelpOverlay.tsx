import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface HelpOverlayProps {
  width: number;
  height: number;
  surfaces: ThemeSurfaces;
}

const HELP_ROWS: Array<[string, string]> = [
  ["1 / 2 / 3 / 4", "Switch view: Board / Tree / Radar / Inbox"],
  ["/ or Ctrl+P", "Fuzzy Jump across nodes & conferences"],
  ["i or Ctrl+K", "Open AI Decompose overlay (Tab: local/cloud)"],
  ["u / ? / q", "Undo last action / help / quit"],
  ["--- Board ---", ""],
  ["h / j / k / l", "Move focus across columns and cards"],
  ["g", "Toggle Area / Status board grouping"],
  ["Space / H / L", "Cycle status / move card across columns"],
  ["a / Enter / f", "Quick Capture / Detail / Focus Scope"],
  ["D / V / A", "Toggle Done / toggle deferred / archive Done"],
  ["--- Detail ---", ""],
  ["j / k / Space", "Move / toggle checklist item"],
  ["c / C / x", "Add item / AI split checklist / delete item"],
  ["s / p / o / l", "Cycle status / prio / open link / add link"],
  ["--- Tree ---", ""],
  ["j / k / h / l", "Move / collapse or parent / expand or child"],
  ["Enter / Space", "Scope->Board (or Task Detail) / step status"],
  ["n / a / o", "New child node / Quick Capture / open link"],
  ["--- Radar ---", ""],
  ["Tab / Shift+Tab", "Switch Milestones / Watched / Agenda panes"],
  ["Enter", "Jump to Board scope, conf, or Task Detail"],
  ["c / w / b / R", "Browse confs / unwatch / bind / retarget"],
  ["L / x / s / t / o", "Lock / ack / sync / AI triage / open URL"],
  ["--- Inbox ---", ""],
  ["j / k / r / Tab", "Select draft / toggle raw / switch pane"],
  ["y or Enter", "Accept parsed draft into Board"],
  ["p / e / d / u", "AI parse / override area / discard / undo"],
  ["--- Browser ---", ""],
  ["Tab / Ctrl+R", "Cycle sub filter / CCF rank filter"],
  ["w / b / o / Esc", "Watch toggle / bind / open / close"],
];

export function HelpOverlay({ width, height, surfaces }: HelpOverlayProps) {
  const modalWidth = Math.max(46, Math.min(72, width - 6));
  const maxHeight = Math.max(12, height - 4);

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      justifyContent="center"
      alignItems="center"
      zIndex={30}
    >
      <box
        width={modalWidth}
        maxHeight={maxHeight}
        flexDirection="column"
        border
        borderStyle="rounded"
        borderColor={PALETTE.lavender}
        backgroundColor={surfaces.overlayBg}
        title=" slatui Keybindings (? or Esc to close) "
        padding={1}
        gap={0}
      >
        <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={0}>
          {HELP_ROWS.map(([keys, desc]) =>
            desc === "" ? (
              <text key={keys} fg={PALETTE.teal}>
                {keys}
              </text>
            ) : (
              <box key={keys} flexDirection="row" justifyContent="space-between" width="100%">
                <text fg={PALETTE.yellow}>{keys.padEnd(16)}</text>
                <text fg={PALETTE.text}>{desc}</text>
              </box>
            ),
          )}
        </scrollbox>
      </box>
    </box>
  );
}
