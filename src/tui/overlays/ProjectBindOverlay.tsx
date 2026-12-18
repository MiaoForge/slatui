import { truncateDisplay } from "../state/board-model.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface ProjectBindOption {
  id: string;
  label: string;
  meta: string;
  color: string;
}

export interface ProjectBindOverlayProps {
  title: string;
  subtitle: string;
  options: ProjectBindOption[];
  selectedIndex: number;
  width: number;
  height: number;
  surfaces: ThemeSurfaces;
}

const MAX_VISIBLE_OPTIONS = 10;

export function ProjectBindOverlay({
  title,
  subtitle,
  options,
  selectedIndex,
  width,
  height,
  surfaces,
}: ProjectBindOverlayProps) {
  const modalWidth = Math.max(44, Math.min(72, width - 6));
  const maxHeight = Math.max(12, height - 6);
  const innerWidth = modalWidth - 4;
  const maxVisible = Math.max(4, Math.min(MAX_VISIBLE_OPTIONS, maxHeight - 7));
  const clampedIdx =
    options.length > 0 ? Math.max(0, Math.min(selectedIndex, options.length - 1)) : 0;

  let startIndex = 0;
  if (options.length > maxVisible) {
    startIndex = Math.max(0, clampedIdx - Math.floor(maxVisible / 2));
    if (startIndex + maxVisible > options.length) {
      startIndex = options.length - maxVisible;
    }
  }
  const visibleOptions = options.slice(startIndex, startIndex + maxVisible);
  const rangeText =
    options.length > maxVisible
      ? ` (${startIndex + 1}-${startIndex + visibleOptions.length}/${options.length})`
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
      zIndex={30}
    >
      <box
        width={modalWidth}
        maxHeight={maxHeight}
        flexDirection="column"
        border
        borderStyle="rounded"
        borderColor={PALETTE.peach}
        backgroundColor={surfaces.overlayBg}
        title={` ${title}${rangeText} `}
        padding={1}
        gap={1}
      >
        <text fg={PALETTE.subtext1}>{truncateDisplay(subtitle, innerWidth)}</text>

        <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={0}>
          {visibleOptions.length === 0 ? (
            <text fg={PALETTE.overlay0}>(no matching options)</text>
          ) : (
            visibleOptions.map((opt, localIdx) => {
              const absoluteIdx = startIndex + localIdx;
              const active = absoluteIdx === clampedIdx;
              return (
                <box key={opt.id} flexDirection="row" justifyContent="space-between" width="100%">
                  <text
                    fg={active ? opt.color : PALETTE.text}
                    bg={active ? PALETTE.surface0 : undefined}
                  >
                    {truncateDisplay(
                      `${active ? ">" : " "} ${opt.label}`,
                      Math.max(12, innerWidth - 14),
                    )}
                  </text>
                  <text fg={PALETTE.overlay1}>{truncateDisplay(opt.meta, 14)}</text>
                </box>
              );
            })
          )}
        </scrollbox>

        <text fg={PALETTE.overlay1}>j/k move · Enter confirm · Esc close</text>
      </box>
    </box>
  );
}
