import { truncateDisplay } from "../state/board-model.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface ScopeOption {
  kind: "all" | "area" | "project";
  key: string;
  label: string;
  scopeLabel?: string;
  badge: string;
  color: string;
  areaKey?: string;
  projectId?: string;
}

export interface ScopeOverlayProps {
  options: ScopeOption[];
  selectedIndex: number;
  width: number;
  surfaces: ThemeSurfaces;
}

export function ScopeOverlay({ options, selectedIndex, width, surfaces }: ScopeOverlayProps) {
  const modalWidth = Math.max(36, Math.min(60, width - 8));
  const innerWidth = modalWidth - 4;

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
        borderColor={PALETTE.mauve}
        backgroundColor={surfaces.overlayBg}
        title=" Focus Scope (Enter apply · Esc close) "
        padding={1}
        gap={0}
      >
        {options.map((opt, idx) => {
          const active = idx === selectedIndex;
          return (
            <text
              key={`${opt.kind}-${opt.key}`}
              fg={active ? opt.color : PALETTE.text}
              bg={active ? PALETTE.surface0 : undefined}
            >
              {truncateDisplay(`${active ? ">" : " "} [${opt.badge}] ${opt.label}`, innerWidth)}
            </text>
          );
        })}
      </box>
    </box>
  );
}
