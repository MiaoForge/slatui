import type { SlatuiConfig } from "../../config/schema.ts";
import { formatLocalDateTime, formatWaitingDuration } from "../../core/services/time.ts";
import type { NodeDetail } from "../../core/types.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { formatKeyLabel, type ResolvedKeymap } from "../state/keymap.ts";
import {
  areaLabel,
  kindColor,
  PALETTE,
  priorityBadge,
  STATUS_META,
  type ThemeSurfaces,
} from "../theme.ts";

export type DetailEditField =
  "title" | "checklist" | "link" | "notes" | "blocker" | "due" | "scheduled" | "defer" | "ref";

export type DetailSplitState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "preview"; items: string[]; routeLabel: string };

const EDIT_FIELD_LABELS: Record<DetailEditField, string> = {
  title: "Edit title",
  checklist: "New checklist item",
  link: "Add link (label|kind|target or url)",
  notes: "Edit notes",
  blocker: "Blocker note (empty clears)",
  due: "Due date/time (e.g. 3d, 2026-12-25, empty clears)",
  scheduled: "Scheduled time (e.g. 2026-12-25 15:00, empty clears)",
  defer: "Defer until (e.g. 2d, empty clears)",
  ref: "External ref (empty clears)",
};

export interface DetailOverlayProps {
  detail: NodeDetail;
  config: SlatuiConfig;
  keymap: ResolvedKeymap;
  surfaces: ThemeSurfaces;
  width: number;
  height: number;
  checklistIndex: number;
  linkIndex: number;
  editField: DetailEditField | null;
  editValue: string;
  splitState?: DetailSplitState;
  onEditInput: (value: string) => void;
  onEditSubmit: (value: string) => void;
}

export function DetailOverlay({
  detail,
  config,
  keymap,
  surfaces,
  width,
  height,
  checklistIndex,
  linkIndex,
  editField,
  editValue,
  splitState = { phase: "idle" },
  onEditInput,
  onEditSubmit,
}: DetailOverlayProps) {
  const { node, ancestors, checklists, checklist_progress, blockers, dependents } = detail;
  const modalWidth = Math.max(44, Math.min(92, width - 6));
  const maxHeight = Math.max(14, height - 4);
  const innerWidth = modalWidth - 4;
  const statusInfo = STATUS_META[node.status];
  const prio = priorityBadge(node.priority);
  const linkKeyCounts = new Map<string, number>();

  const pathParts = [
    areaLabel(config, node.area_key),
    ...ancestors.map((a) => (a.slug ? `@${a.slug}` : a.title)),
  ];

  const metaLine = [
    `Status: ${statusInfo.icon} ${statusInfo.label}`,
    `Kind: ${node.kind}`,
    `Prio: ${node.priority} (${prio.label})`,
    `Privacy: ${node.privacy}`,
  ].join(" · ");

  const scheduleParts: string[] = [];
  if (node.scheduled_at) scheduleParts.push(`At: ${formatLocalDateTime(node.scheduled_at)}`);
  if (node.due_at) scheduleParts.push(`Due: ${formatLocalDateTime(node.due_at)}`);
  if (node.defer_until) scheduleParts.push(`Defer: ${formatLocalDateTime(node.defer_until)}`);
  if (node.external_ref) scheduleParts.push(`Ref: ${node.external_ref}`);
  if (node.recurrence) scheduleParts.push(`Repeat: +${node.recurrence}`);
  const vertLabel = `${formatKeyLabel(keymap.nav_up)}/${formatKeyLabel(keymap.nav_down)}`;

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
        maxHeight={maxHeight}
        flexDirection="column"
        border
        borderStyle="rounded"
        borderColor={PALETTE.blue}
        backgroundColor={surfaces.overlayBg}
        title={` #${node.seq_id} ${truncateDisplay(node.title, Math.max(12, innerWidth - 10))} `}
        padding={1}
        gap={1}
      >
        <box flexDirection="column" flexShrink={0}>
          <text fg={PALETTE.lavender}>
            {truncateDisplay(`Path: ${pathParts.join(" / ")}`, innerWidth)}
          </text>
          <text fg={kindColor(config, node.kind)}>{truncateDisplay(metaLine, innerWidth)}</text>
          {scheduleParts.length > 0 ? (
            <text fg={PALETTE.subtext1}>
              {truncateDisplay(scheduleParts.join(" · "), innerWidth)}
            </text>
          ) : null}
          {node.status === "waiting" || node.blocker_note ? (
            <text fg={PALETTE.yellow}>
              {truncateDisplay(
                `Waiting${node.waiting_since ? ` (${formatWaitingDuration(node.waiting_since)})` : ""}${node.blocker_note ? `: ${node.blocker_note}` : ""}`,
                innerWidth,
              )}
            </text>
          ) : null}
        </box>

        <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={1}>
          <box flexDirection="column">
            <text fg={PALETTE.teal}>
              {`Checklist (${checklist_progress.done}/${checklist_progress.total})  [${vertLabel} move · Space toggle · c add · x del]`}
            </text>
            {checklists.length === 0 ? (
              <text fg={PALETTE.overlay0}> (no checklist items)</text>
            ) : (
              checklists.map((item, idx) => {
                const isSelected = idx === checklistIndex && !editField;
                const prefix = isSelected ? ">" : " ";
                const mark = item.done ? "[x]" : "[ ]";
                return (
                  <text
                    key={item.id}
                    fg={isSelected ? PALETTE.blue : item.done ? PALETTE.overlay1 : PALETTE.text}
                    bg={isSelected ? PALETTE.surface0 : undefined}
                  >
                    {truncateDisplay(`${prefix} ${mark} ${item.title}`, innerWidth)}
                  </text>
                );
              })
            )}
          </box>

          {blockers.length > 0 || dependents.length > 0 ? (
            <box flexDirection="column">
              {blockers.length > 0 ? (
                <text fg={PALETTE.peach}>
                  {truncateDisplay(
                    `Blocked by: ${blockers.map((b) => `#${b.seq_id} [${b.status}] ${b.title}`).join(", ")}`,
                    innerWidth,
                  )}
                </text>
              ) : null}
              {dependents.length > 0 ? (
                <text fg={PALETTE.subtext0}>
                  {truncateDisplay(
                    `Blocking: ${dependents.map((d) => `#${d.seq_id} ${d.title}`).join(", ")}`,
                    innerWidth,
                  )}
                </text>
              ) : null}
            </box>
          ) : null}

          <box flexDirection="column">
            <text fg={PALETTE.sky}>{"Links  [Tab next · L add · o open]"}</text>
            {node.links.length === 0 ? (
              <text fg={PALETTE.overlay0}> (no links)</text>
            ) : (
              node.links.map((link, idx) => {
                const active = idx === linkIndex;
                const baseKey = `${link.kind}:${link.label}:${link.target}`;
                const seen = (linkKeyCounts.get(baseKey) ?? 0) + 1;
                linkKeyCounts.set(baseKey, seen);
                return (
                  <text
                    key={`${baseKey}#${seen}`}
                    fg={active ? PALETTE.blue : PALETTE.subtext1}
                    bg={active ? PALETTE.surface0 : undefined}
                  >
                    {truncateDisplay(
                      `${active ? ">" : " "} [${link.kind}] ${link.label} → ${link.target}`,
                      innerWidth,
                    )}
                  </text>
                );
              })
            )}
          </box>

          <box flexDirection="column">
            <text fg={PALETTE.subtext1}>{"Notes  [n edit]"}</text>
            <text fg={node.notes.trim() ? PALETTE.text : PALETTE.overlay0}>
              {truncateDisplay(node.notes.trim() || "(empty)", innerWidth)}
            </text>
          </box>
        </scrollbox>

        {splitState.phase !== "idle" ? (
          <box
            flexDirection="column"
            flexShrink={0}
            height={
              splitState.phase === "preview"
                ? Math.min(Math.max(4, splitState.items.length + 3), Math.max(6, maxHeight - 8))
                : 3
            }
            border
            borderStyle="rounded"
            borderColor={
              splitState.phase === "error"
                ? PALETTE.red
                : splitState.phase === "loading"
                  ? PALETTE.yellow
                  : PALETTE.green
            }
            title={
              splitState.phase === "loading"
                ? " AI Checklist Split "
                : splitState.phase === "error"
                  ? " AI Checklist Split — Error "
                  : ` AI Checklist Split (${splitState.routeLabel}) `
            }
            paddingLeft={1}
            paddingRight={1}
          >
            {splitState.phase === "loading" ? (
              <text fg={PALETTE.yellow}>Generating checklist steps with AI... (Esc cancel)</text>
            ) : splitState.phase === "error" ? (
              <text fg={PALETTE.red}>
                {truncateDisplay(`${splitState.message} (Esc dismiss)`, innerWidth - 2)}
              </text>
            ) : (
              <box flexDirection="column" flexGrow={1}>
                <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY>
                  {(() => {
                    const seen = new Map<string, number>();
                    return splitState.items.map((item) => {
                      const count = (seen.get(item) ?? 0) + 1;
                      seen.set(item, count);
                      return (
                        <text key={`${item}#${count}`} fg={PALETTE.text}>
                          {truncateDisplay(`  + [ ] ${item}`, innerWidth - 2)}
                        </text>
                      );
                    });
                  })()}
                </scrollbox>
                <text fg={PALETTE.overlay1}>Enter/y: append items Esc/n: cancel</text>
              </box>
            )}
          </box>
        ) : null}

        {editField ? (
          <box
            height={3}
            flexShrink={0}
            border
            borderStyle="rounded"
            borderColor={PALETTE.green}
            title={` ${EDIT_FIELD_LABELS[editField]} (Enter save · Esc cancel) `}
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
          <text fg={PALETTE.overlay1} flexShrink={0}>
            {truncateDisplay(
              `${formatKeyLabel(keymap.edit)}:title s:status p:prio b:blocker t:due T:at f:defer r:ref c:check C:ai-split L:link n:notes o:open ${formatKeyLabel(keymap.delete)}:archive Esc:close`,
              innerWidth,
            )}
          </text>
        )}
      </box>
    </box>
  );
}
