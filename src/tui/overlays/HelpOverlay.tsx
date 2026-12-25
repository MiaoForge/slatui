import { useState } from "react";
import { formatKeyLabel, type ResolvedKeymap } from "../state/keymap.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface HelpOverlayProps {
  view?: string;
  width: number;
  height: number;
  surfaces: ThemeSurfaces;
  keymap: ResolvedKeymap;
}

function buildHelpRows(km: ResolvedKeymap): Array<[string, string]> {
  const nav = `${formatKeyLabel(km.nav_up)}/${formatKeyLabel(km.nav_left)}/${formatKeyLabel(km.nav_down)}/${formatKeyLabel(km.nav_right)}`;
  const vert = `${formatKeyLabel(km.nav_up)}/${formatKeyLabel(km.nav_down)}`;
  const horiz = `${formatKeyLabel(km.nav_left)}/${formatKeyLabel(km.nav_right)}`;
  const move = `${formatKeyLabel(km.move_left)}/${formatKeyLabel(km.move_right)}`;
  const views = `${km.view_board}/${km.view_tree}/${km.view_radar}/${km.view_inbox}`;
  const cmdKeys = km.command_palette_alt
    ? `${formatKeyLabel(km.command_palette)} or ${formatKeyLabel(km.command_palette_alt)}`
    : formatKeyLabel(km.command_palette);

  return [
    [`--- Global (${km.preset}) ---`, ""],
    [cmdKeys, "Open Command Palette (config, help, add, ...)"],
    ["F1", "Open this Keybindings Help overlay"],
    [views, "Switch view: Board / Tree / Radar / Inbox"],
    [`${formatKeyLabel(km.search)} or Ctrl+P`, "Fuzzy Jump across nodes & conferences"],
    [formatKeyLabel(km.ai_decompose), "Open AI Decompose overlay (Tab: local/cloud)"],
    [`${formatKeyLabel(km.undo)} / ${formatKeyLabel(km.quit)}`, "Undo last action / quit"],
    ["--- Board ---", ""],
    [`${nav} (Arrows)`, "Move focus across columns and cards"],
    [move, "Move card across columns"],
    [formatKeyLabel(km.group_toggle), "Toggle Area / Status board grouping"],
    [formatKeyLabel(km.step_status), "Cycle focused card status"],
    [
      `${formatKeyLabel(km.add)} / ${formatKeyLabel(km.edit)} / ${formatKeyLabel(km.delete)}`,
      "Quick Capture / rename title / soft-archive",
    ],
    [`Enter / ${formatKeyLabel(km.scope)}`, "Card Detail / Focus Scope"],
    ["D / V / A", "Toggle Done / toggle deferred / archive Done"],
    ["--- Tree ---", ""],
    [`${vert} / ${horiz}`, "Move / collapse or parent / expand or child"],
    [`Enter / ${formatKeyLabel(km.step_status)}`, "Scope->Board (or Task Detail) / step status"],
    [
      `n / ${formatKeyLabel(km.add)} / ${formatKeyLabel(km.edit)} / ${formatKeyLabel(km.delete)}`,
      "New child / Quick Capture / rename / archive",
    ],
    ["o", "Open first external link"],
    ["--- Detail ---", ""],
    [`${vert} / Space`, "Move / toggle checklist item"],
    [`${formatKeyLabel(km.edit)} / n / t / T`, "Edit title / notes / due date / scheduled time"],
    ["f / b / r", "Edit defer / blocker note / external ref"],
    ["c / C / x", "Add item / AI split checklist / delete item"],
    ["L / o / Tab", "Add link / open link / next link"],
    [`s / p / ${formatKeyLabel(km.delete)}`, "Cycle status / priority / soft-archive card"],
    ["--- Radar ---", ""],
    ["Tab / Shift+Tab", "Switch Milestones / Watched / Agenda panes"],
    [`${vert} / Enter`, "Select row / jump to scope, conf, or Detail"],
    ["c / w / b / R", "Browse confs / unwatch / bind / retarget"],
    ["L / x / s / t / o", "Lock / ack / sync / AI triage / open URL"],
    ["--- Inbox ---", ""],
    [`${vert} / r / Tab`, "Select draft / toggle raw / switch pane"],
    ["y or Enter", "Accept parsed draft into Board"],
    ["p / e / d / u", "AI parse / override area / discard / undo"],
    ["--- Palette Commands ---", ""],
    ["config / help", "Open settings overlay / keybindings help"],
    ["add / new-project", "Create task or project inline"],
    ["scope / sync / conf", "Set scope / sync / browse conferences"],
  ];
}

export function HelpOverlay({ view, width, height, surfaces, keymap }: HelpOverlayProps) {
  const [query, setQuery] = useState("");
  const modalWidth = Math.max(48, Math.min(76, width - 6));
  const maxHeight = Math.max(12, height - 4);
  const rows = buildHelpRows(keymap);
  void view;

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
        title={` slatui Keybindings — ${keymap.preset} (F1, q, or Esc to close) `}
        padding={1}
        gap={0}
      >
        <input focused placeholder="Search all actions..." value={query} onInput={setQuery} />
        <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={0}>
          {rows
            .filter(
              ([k, d]) =>
                !query.trim() || `${k} ${d}`.toLowerCase().includes(query.trim().toLowerCase()),
            )
            .map(([keys, desc]) =>
              desc === "" ? (
                <text key={keys} fg={PALETTE.teal}>
                  {keys}
                </text>
              ) : (
                <box key={keys} flexDirection="row" justifyContent="space-between" width="100%">
                  <text fg={PALETTE.yellow}>{keys.padEnd(20)}</text>
                  <text fg={PALETTE.text}>{desc}</text>
                </box>
              ),
            )}
        </scrollbox>
      </box>
    </box>
  );
}
