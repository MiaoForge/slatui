import { truncateDisplay } from "../state/board-model.ts";
import type { CommandDefinition } from "../state/commands.ts";
import { formatKeyLabel } from "../state/keymap.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface CommandPaletteOverlayProps {
  query: string;
  commands: CommandDefinition[];
  selectedIndex: number;
  width: number;
  surfaces: ThemeSurfaces;
  onQueryInput: (value: string) => void;
  onQuerySubmit: (value: string) => void;
}

const MAX_VISIBLE = 10;

export function CommandPaletteOverlay({
  query,
  commands,
  selectedIndex,
  width,
  surfaces,
  onQueryInput,
  onQuerySubmit,
}: CommandPaletteOverlayProps) {
  const modalWidth = Math.max(46, Math.min(78, width - 6));
  const innerWidth = modalWidth - 4;
  const clampedIdx =
    commands.length > 0 ? Math.max(0, Math.min(selectedIndex, commands.length - 1)) : 0;

  let startIndex = 0;
  if (commands.length > MAX_VISIBLE) {
    startIndex = Math.max(0, clampedIdx - Math.floor(MAX_VISIBLE / 2));
    if (startIndex + MAX_VISIBLE > commands.length) {
      startIndex = commands.length - MAX_VISIBLE;
    }
  }
  const visible = commands.slice(startIndex, startIndex + MAX_VISIBLE);
  const rangeText =
    commands.length > MAX_VISIBLE
      ? ` (${startIndex + 1}-${startIndex + visible.length}/${commands.length})`
      : "";

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      alignItems="center"
      zIndex={35}
    >
      <box
        marginTop={2}
        width={modalWidth}
        flexDirection="column"
        border
        borderStyle="rounded"
        borderColor={PALETTE.lavender}
        backgroundColor={surfaces.overlayBg}
        title={` Command Palette${rangeText} `}
        padding={1}
        gap={1}
      >
        <input
          focused
          value={query}
          placeholder="Type a command (config, help, ai, scope, add ...)..."
          backgroundColor={surfaces.inputBg}
          textColor={PALETTE.text}
          onInput={onQueryInput}
          onSubmit={onQuerySubmit}
        />

        <box flexDirection="column">
          {visible.length === 0 ? (
            <text fg={PALETTE.overlay0}>No matching commands.</text>
          ) : (
            visible.map((cmd, localIdx) => {
              const absoluteIdx = startIndex + localIdx;
              const active = absoluteIdx === clampedIdx;
              const badge = cmd.shortcutKey ? formatKeyLabel(cmd.shortcutKey) : "";
              const badgeCols = badge ? Bun.stringWidth(badge) + 2 : 0;
              const leftMax = Math.max(18, innerWidth - badgeCols);
              const leftText = truncateDisplay(
                `${active ? ">" : " "} ${cmd.name.padEnd(15)} ${cmd.description}`,
                leftMax,
              );
              return (
                <box
                  key={cmd.id}
                  flexDirection="row"
                  justifyContent="space-between"
                  width="100%"
                  backgroundColor={active ? PALETTE.surface0 : undefined}
                >
                  <text fg={active ? PALETTE.lavender : PALETTE.text}>{leftText}</text>
                  {badge ? (
                    <text fg={active ? PALETTE.yellow : PALETTE.overlay1}>{badge}</text>
                  ) : null}
                </box>
              );
            })
          )}
        </box>

        <text fg={PALETTE.overlay1}>
          {truncateDisplay("Up/Down select · Tab autocomplete · Enter run · Esc close", innerWidth)}
        </text>
      </box>
    </box>
  );
}
