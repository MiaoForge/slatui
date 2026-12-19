import type { SlatuiConfig } from "../../config/schema.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { formatKeyLabel, type NavOverrideKey, type ResolvedKeymap } from "../state/keymap.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export type ConfigTab = "general" | "ai" | "keybindings";

export const CONFIG_TABS: readonly ConfigTab[] = ["general", "ai", "keybindings"];

const CONFIG_TAB_LABELS: Record<ConfigTab, string> = {
  general: "General & UI",
  ai: "AI & Privacy",
  keybindings: "Keybindings",
};

export type ConfigRowItem = {
  path: string;
  label: string;
  valueText: string;
  rawValue: string;
  kind: "toggle" | "cycle" | "edit";
  options?: string[];
  badge?: string;
  isKeybinding?: boolean;
};

const NAV_BINDING_ROWS: Array<{ path: string; key: NavOverrideKey; label: string }> = [
  { path: "keybindings.nav_up", key: "nav_up", label: "nav_up" },
  { path: "keybindings.nav_down", key: "nav_down", label: "nav_down" },
  { path: "keybindings.nav_left", key: "nav_left", label: "nav_left" },
  { path: "keybindings.nav_right", key: "nav_right", label: "nav_right" },
  { path: "keybindings.move_left", key: "move_left", label: "move_left" },
  { path: "keybindings.move_right", key: "move_right", label: "move_right" },
];

export function buildConfigRows(
  tab: ConfigTab,
  config: SlatuiConfig,
  keymap: ResolvedKeymap,
): ConfigRowItem[] {
  if (tab === "general") {
    return [
      {
        path: "ui.transparent",
        label: "ui.transparent",
        valueText: String(config.ui.transparent),
        rawValue: String(config.ui.transparent),
        kind: "toggle",
        options: ["true", "false"],
      },
      {
        path: "ui.default_board_group",
        label: "ui.default_board_group",
        valueText: config.ui.default_board_group,
        rawValue: config.ui.default_board_group,
        kind: "cycle",
        options: ["area", "status"],
      },
      {
        path: "general.default_area",
        label: "general.default_area",
        valueText: config.general.default_area,
        rawValue: config.general.default_area,
        kind: "cycle",
        options: config.areas.map((a) => a.key),
      },
      {
        path: "general.timezone",
        label: "general.timezone",
        valueText: config.general.timezone,
        rawValue: config.general.timezone,
        kind: "edit",
      },
      {
        path: "general.archive_done_after_days",
        label: "general.archive_done_after_days",
        valueText: String(config.general.archive_done_after_days),
        rawValue: String(config.general.archive_done_after_days),
        kind: "edit",
      },
    ];
  }

  if (tab === "ai") {
    const privateProfiles = Object.entries(config.ai.profiles)
      .filter(([, p]) => p.trust === "private")
      .map(([name]) => name);
    const cloudProfiles = Object.entries(config.ai.profiles)
      .filter(([, p]) => p.trust === "cloud")
      .map(([name]) => name);

    return [
      {
        path: "ai.cli_write_mode",
        label: "ai.cli_write_mode",
        valueText: config.ai.cli_write_mode,
        rawValue: config.ai.cli_write_mode,
        kind: "cycle",
        options: ["confirm", "smart", "inbox"],
      },
      {
        path: "ai.default_privacy",
        label: "ai.default_privacy",
        valueText: config.ai.default_privacy,
        rawValue: config.ai.default_privacy,
        kind: "cycle",
        options: ["private", "public"],
      },
      {
        path: "ai.default_private_profile",
        label: "ai.default_private_profile",
        valueText: config.ai.default_private_profile,
        rawValue: config.ai.default_private_profile,
        kind: privateProfiles.length > 1 ? "cycle" : "edit",
        options: privateProfiles.length > 1 ? privateProfiles : undefined,
      },
      {
        path: "ai.default_cloud_profile",
        label: "ai.default_cloud_profile",
        valueText: config.ai.default_cloud_profile,
        rawValue: config.ai.default_cloud_profile,
        kind: cloudProfiles.length > 1 ? "cycle" : "edit",
        options: cloudProfiles.length > 1 ? cloudProfiles : undefined,
      },
      {
        path: "ai.timeout_ms",
        label: "ai.timeout_ms",
        valueText: String(config.ai.timeout_ms),
        rawValue: String(config.ai.timeout_ms),
        kind: "edit",
      },
    ];
  }

  const kb = config.keybindings;
  const rows: ConfigRowItem[] = [
    {
      path: "keybindings.preset",
      label: "preset",
      valueText: kb.preset,
      rawValue: kb.preset,
      kind: "cycle",
      options: ["ijkl", "vim"],
      isKeybinding: true,
    },
    {
      path: "keybindings.command_palette",
      label: "command_palette",
      valueText: formatKeyLabel(keymap.command_palette),
      rawValue: kb.command_palette,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.command_palette_alt",
      label: "command_palette_alt",
      valueText: formatKeyLabel(keymap.command_palette_alt),
      rawValue: kb.command_palette_alt,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.search",
      label: "search",
      valueText: formatKeyLabel(keymap.search),
      rawValue: kb.search,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.ai_decompose",
      label: "ai_decompose",
      valueText: formatKeyLabel(keymap.ai_decompose),
      rawValue: kb.ai_decompose,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.add",
      label: "add",
      valueText: formatKeyLabel(keymap.add),
      rawValue: kb.add,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.edit",
      label: "edit",
      valueText: formatKeyLabel(keymap.edit),
      rawValue: kb.edit,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.delete",
      label: "delete",
      valueText: formatKeyLabel(keymap.delete),
      rawValue: kb.delete,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.step_status",
      label: "step_status",
      valueText: formatKeyLabel(keymap.step_status),
      rawValue: kb.step_status,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.group_toggle",
      label: "group_toggle",
      valueText: formatKeyLabel(keymap.group_toggle),
      rawValue: kb.group_toggle,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.scope",
      label: "scope",
      valueText: formatKeyLabel(keymap.scope),
      rawValue: kb.scope,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.undo",
      label: "undo",
      valueText: formatKeyLabel(keymap.undo),
      rawValue: kb.undo,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.quit",
      label: "quit",
      valueText: formatKeyLabel(keymap.quit),
      rawValue: kb.quit,
      kind: "edit",
      isKeybinding: true,
    },
  ];

  for (const nav of NAV_BINDING_ROWS) {
    rows.push({
      path: nav.path,
      label: nav.label,
      valueText: formatKeyLabel(keymap[nav.key]),
      rawValue: kb[nav.key] ?? "",
      kind: "edit",
      badge: keymap.nav_sources[nav.key] === "custom" ? "(custom)" : "(preset)",
      isKeybinding: true,
    });
  }

  rows.push(
    {
      path: "keybindings.view_board",
      label: "view_board",
      valueText: formatKeyLabel(keymap.view_board),
      rawValue: kb.view_board,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.view_tree",
      label: "view_tree",
      valueText: formatKeyLabel(keymap.view_tree),
      rawValue: kb.view_tree,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.view_radar",
      label: "view_radar",
      valueText: formatKeyLabel(keymap.view_radar),
      rawValue: kb.view_radar,
      kind: "edit",
      isKeybinding: true,
    },
    {
      path: "keybindings.view_inbox",
      label: "view_inbox",
      valueText: formatKeyLabel(keymap.view_inbox),
      rawValue: kb.view_inbox,
      kind: "edit",
      isKeybinding: true,
    },
  );

  return rows;
}

export interface ConfigOverlayProps {
  tab: ConfigTab;
  selectedIndex: number;
  config: SlatuiConfig;
  keymap: ResolvedKeymap;
  configFile: string | undefined;
  editing: boolean;
  editValue: string;
  width: number;
  height: number;
  surfaces: ThemeSurfaces;
  onEditInput: (value: string) => void;
  onEditSubmit: (value: string) => void;
}

export function ConfigOverlay({
  tab,
  selectedIndex,
  config,
  keymap,
  configFile,
  editing,
  editValue,
  width,
  height,
  surfaces,
  onEditInput,
  onEditSubmit,
}: ConfigOverlayProps) {
  const modalWidth = Math.max(50, Math.min(82, width - 6));
  const maxHeight = Math.max(14, height - 4);
  const innerWidth = modalWidth - 4;
  const rows = buildConfigRows(tab, config, keymap);
  const safeIdx = rows.length > 0 ? Math.max(0, Math.min(selectedIndex, rows.length - 1)) : 0;
  const maxVisible = Math.max(6, maxHeight - (tab === "ai" ? 13 : 8));
  let startIndex = 0;
  if (rows.length > maxVisible) {
    startIndex = Math.max(0, safeIdx - Math.floor(maxVisible / 2));
    if (startIndex + maxVisible > rows.length) {
      startIndex = rows.length - maxVisible;
    }
  }
  const visibleRows = rows.slice(startIndex, startIndex + maxVisible);
  const rangeText =
    rows.length > maxVisible
      ? ` (${startIndex + 1}-${startIndex + visibleRows.length}/${rows.length})`
      : "";
  const selectedRow = rows[safeIdx];
  const profileEntries = Object.entries(config.ai.profiles);

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      justifyContent="center"
      alignItems="center"
      zIndex={32}
    >
      <box
        width={modalWidth}
        maxHeight={maxHeight}
        flexDirection="column"
        border
        borderStyle="rounded"
        borderColor={PALETTE.sky}
        backgroundColor={surfaces.overlayBg}
        title={` Config & Keybindings${rangeText} (Tab switch · Esc close) `}
        padding={1}
        gap={1}
      >
        <box flexDirection="row" gap={2} width="100%">
          {CONFIG_TABS.map((t) => {
            const active = t === tab;
            return (
              <text
                key={t}
                fg={active ? PALETTE.sky : PALETTE.overlay1}
                bg={active ? PALETTE.surface0 : undefined}
              >
                {active ? `[${CONFIG_TAB_LABELS[t]}]` : ` ${CONFIG_TAB_LABELS[t]} `}
              </text>
            );
          })}
        </box>

        <box flexDirection="column" flexGrow={1} width="100%" gap={0}>
          {visibleRows.map((row, localIdx) => {
            const absoluteIdx = startIndex + localIdx;
            const active = absoluteIdx === safeIdx;
            const valuePart = row.badge ? `${row.valueText} ${row.badge}` : row.valueText;
            const actionHint =
              row.kind === "toggle" ? " [toggle]" : row.kind === "cycle" ? " [cycle]" : " [edit]";
            const rightText = active ? `${valuePart}${actionHint}` : valuePart;
            const leftMax = Math.max(16, innerWidth - Bun.stringWidth(rightText) - 2);
            return (
              <box
                key={row.path}
                flexDirection="row"
                justifyContent="space-between"
                width="100%"
                backgroundColor={active ? PALETTE.surface0 : undefined}
              >
                <text fg={active ? PALETTE.blue : PALETTE.text}>
                  {truncateDisplay(`${active ? ">" : " "} ${row.label}`, leftMax)}
                </text>
                <text
                  fg={
                    row.badge === "(custom)"
                      ? PALETTE.peach
                      : active
                        ? PALETTE.yellow
                        : PALETTE.subtext1
                  }
                >
                  {truncateDisplay(rightText, Math.max(12, innerWidth - 18))}
                </text>
              </box>
            );
          })}
        </box>

        {tab === "ai" ? (
          <box flexDirection="column" flexShrink={0}>
            <text fg={PALETTE.teal}>Configured AI Profiles (read-only):</text>
            {profileEntries.length === 0 ? (
              <text fg={PALETTE.overlay0}> (none — run `slt config ai add` in terminal)</text>
            ) : (
              profileEntries.map(([name, prof]) => (
                <text key={name} fg={PALETTE.subtext0}>
                  {truncateDisplay(
                    `  ${name} · ${prof.trust} · ${prof.protocol} · ${prof.model}`,
                    innerWidth,
                  )}
                </text>
              ))
            )}
          </box>
        ) : null}

        {editing && selectedRow ? (
          <box
            height={3}
            border
            borderStyle="rounded"
            borderColor={PALETTE.green}
            title={` Edit ${selectedRow.path} (Enter save · empty clears optional · Esc cancel) `}
            paddingLeft={1}
            paddingRight={1}
            justifyContent="center"
          >
            <input
              focused
              value={editValue}
              backgroundColor={surfaces.inputBg}
              textColor={PALETTE.text}
              onInput={onEditInput}
              onSubmit={onEditSubmit}
            />
          </box>
        ) : (
          <text fg={PALETTE.overlay1}>
            {truncateDisplay(
              tab === "keybindings"
                ? `Up/Down select · Enter/Space edit · R reset defaults · ${configFile ? "auto-saves" : "in-memory"}`
                : `Up/Down select · Enter/Space toggle/edit · Tab switch tab · ${configFile ? configFile : "in-memory"}`,
              innerWidth,
            )}
          </text>
        )}
      </box>
    </box>
  );
}
