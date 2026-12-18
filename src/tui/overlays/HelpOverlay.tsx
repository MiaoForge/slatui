import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface HelpOverlayProps {
  width: number;
  surfaces: ThemeSurfaces;
}

const HELP_ROWS: Array<[string, string]> = [
  ["1 / 2 / 3 / 4", "Switch view: Board / Tree / Radar / Inbox"],
  ["h / j / k / l", "Move focus across columns and cards"],
  ["g", "Toggle Area / Status board grouping"],
  ["Space", "Cycle card status (backlog -> wip -> wait -> done)"],
  ["H / L", "Move card left/right across columns (area or status)"],
  ["a", "Open Quick Capture bar (auto-targets focused Area)"],
  ["Enter", "Open Card Detail overlay"],
  ["f", "Focus Scope (All / Area / Project)"],
  ["/ or Ctrl+P", "Fuzzy Jump search across nodes"],
  ["D", "Show/hide Done cards in Area view"],
  ["V", "Show/hide deferred tasks"],
  ["A", "Archive Done tasks in current view"],
  ["u", "Undo last reversible action"],
  ["? / Esc", "Toggle / close overlay"],
  ["q / Ctrl+C", "Quit slatui"],
];

export function HelpOverlay({ width, surfaces }: HelpOverlayProps) {
  const modalWidth = Math.max(46, Math.min(72, width - 6));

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
        flexDirection="column"
        border
        borderStyle="rounded"
        borderColor={PALETTE.lavender}
        backgroundColor={surfaces.overlayBg}
        title=" slatui Keybindings (? or Esc to close) "
        padding={1}
        gap={0}
      >
        {HELP_ROWS.map(([keys, desc]) => (
          <box key={keys} flexDirection="row" justifyContent="space-between" width="100%">
            <text fg={PALETTE.yellow}>{keys.padEnd(15)}</text>
            <text fg={PALETTE.text}>{desc}</text>
          </box>
        ))}
      </box>
    </box>
  );
}
