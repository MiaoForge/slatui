import type { SlatuiConfig } from "../../config/schema.ts";
import type { InboxDraftRecord } from "../../core/repos/inbox.ts";
import { DecomposeDraftSchema, UpdateTaskProposalSchema } from "../../core/schemas/draft.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { areaColor, areaShort, PALETTE, type ThemeSurfaces } from "../theme.ts";

export interface InboxViewProps {
  drafts: InboxDraftRecord[];
  selectedIndex: number;
  width: number;
  config: SlatuiConfig;
  surfaces: ThemeSurfaces;
  showRaw: boolean;
  narrowPane: "list" | "preview";
  parsingDraftId: string | null;
  editAreaOpen: boolean;
  editAreaText: string;
  onEditAreaInput: (value: string) => void;
  onEditAreaSubmit: (value: string) => void;
}

function sourceBadge(source: InboxDraftRecord["source"]): string {
  switch (source) {
    case "pipe":
      return "[PIPE]";
    case "clipboard":
      return "[CLIP]";
    case "manual":
      return "[MANUAL]";
  }
}

function parseStateBadge(state: InboxDraftRecord["parse_state"]): {
  label: string;
  color: string;
} {
  switch (state) {
    case "parsed":
      return { label: "[PARSED]", color: PALETTE.green };
    case "unparsed":
      return { label: "[UNPARSED]", color: PALETTE.yellow };
    case "failed":
      return { label: "[FAILED]", color: PALETTE.red };
  }
}

function draftTitlePreview(draft: InboxDraftRecord): string {
  if (draft.parse_state === "parsed") {
    if (draft.parsed_payload.proposal_type === "update_task") {
      const parsed = UpdateTaskProposalSchema.safeParse(draft.parsed_payload);
      if (parsed.success) {
        return `Update ${parsed.data.ref}: ${draft.raw_text.replace(/\s+/g, " ").trim()}`;
      }
    }
    const dec = DecomposeDraftSchema.safeParse(draft.parsed_payload);
    if (dec.success) {
      return dec.data.summary;
    }
  }
  return draft.raw_text.replace(/\s+/g, " ").trim() || "(empty)";
}

export function InboxView({
  drafts,
  selectedIndex,
  width,
  config,
  surfaces,
  showRaw,
  narrowPane,
  parsingDraftId,
  editAreaOpen,
  editAreaText,
  onEditAreaInput,
  onEditAreaSubmit,
}: InboxViewProps) {
  const isWide = width >= 110;
  const selected = drafts[selectedIndex] ?? null;

  const listWidth = isWide ? Math.max(32, Math.floor(width * 0.36)) : width;
  const previewWidth = isWide ? Math.max(40, width - listWidth - 1) : width;

  const renderListPane = () => (
    <box
      width={isWide ? listWidth : "100%"}
      flexGrow={isWide ? 0 : 1}
      flexDirection="column"
      border
      borderStyle="rounded"
      borderColor={narrowPane === "list" || isWide ? surfaces.borderActive : surfaces.borderMuted}
      backgroundColor={surfaces.panelBg}
      title={` Inbox Drafts (${drafts.length} pending) `}
      paddingLeft={1}
      paddingRight={1}
    >
      {drafts.length === 0 ? (
        <box flexGrow={1} justifyContent="center" alignItems="center">
          <text fg={PALETTE.overlay0}>No pending drafts. Press i / Ctrl+K to decompose text.</text>
        </box>
      ) : (
        <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={0}>
          {drafts.map((draft, idx) => {
            const active = idx === selectedIndex;
            const st = parseStateBadge(draft.parse_state);
            const routeTag = draft.route_used === "cloud" ? "[CLOUD]" : "[LOCAL]";
            const areaTag = draft.area_key ? `[${areaShort(config, draft.area_key)}]` : "[ANY]";
            const isParsing = draft.id === parsingDraftId;
            const innerW = Math.max(18, listWidth - 4);
            const line1 = `${active ? ">" : " "} ${sourceBadge(draft.source)} ${routeTag} ${st.label}${isParsing ? " ..." : ""}`;
            const line2 = `  ${areaTag} ${draftTitlePreview(draft)}`;
            return (
              <box
                key={draft.id}
                flexDirection="column"
                width="100%"
                backgroundColor={active ? surfaces.selectedCardBg : undefined}
                paddingLeft={0}
                paddingRight={0}
              >
                <text fg={active ? st.color : PALETTE.subtext1}>
                  {truncateDisplay(line1, innerW)}
                </text>
                <text
                  fg={
                    active
                      ? PALETTE.text
                      : draft.area_key
                        ? areaColor(config, draft.area_key)
                        : PALETTE.subtext0
                  }
                >
                  {truncateDisplay(line2, innerW)}
                </text>
              </box>
            );
          })}
        </scrollbox>
      )}
    </box>
  );

  const renderPreviewBody = (draft: InboxDraftRecord, innerW: number) => {
    const isParsing = draft.id === parsingDraftId;
    if (isParsing) {
      return (
        <box flexDirection="column" gap={1}>
          <text fg={PALETTE.yellow}>Parsing draft with AI... (Esc to cancel)</text>
          <text fg={PALETTE.subtext0}>{truncateDisplay(draft.raw_text, innerW)}</text>
        </box>
      );
    }

    if (showRaw) {
      return (
        <box flexDirection="column" gap={1}>
          <text fg={PALETTE.teal}>Raw Input (press r for structured preview)</text>
          {draft.raw_text.split("\n").map((line, i) => {
            const key = `${draft.id}:raw:${i}`;
            return (
              <text key={key} fg={PALETTE.text}>
                {truncateDisplay(line, innerW)}
              </text>
            );
          })}
        </box>
      );
    }

    if (draft.parse_state !== "parsed") {
      const errText =
        typeof draft.parsed_payload.error === "string" ? draft.parsed_payload.error : null;
      return (
        <box flexDirection="column" gap={1}>
          <text fg={draft.parse_state === "failed" ? PALETTE.red : PALETTE.yellow}>
            {draft.parse_state === "failed"
              ? "Parse failed — press p to retry parsing or d to discard."
              : "Unparsed draft — press p to parse with AI or d to discard."}
          </text>
          {errText ? (
            <text fg={PALETTE.red}>{truncateDisplay(`Error: ${errText}`, innerW)}</text>
          ) : null}
          <text fg={PALETTE.subtext1}>Raw Text:</text>
          {draft.raw_text.split("\n").map((line, i) => {
            const key = `${draft.id}:unp:${i}`;
            return (
              <text key={key} fg={PALETTE.subtext0}>
                {truncateDisplay(line, innerW)}
              </text>
            );
          })}
        </box>
      );
    }

    if (draft.parsed_payload.proposal_type === "update_task") {
      const upd = UpdateTaskProposalSchema.safeParse(draft.parsed_payload);
      if (!upd.success) {
        return <text fg={PALETTE.red}>Invalid update proposal payload. Press p to re-parse.</text>;
      }
      const p = upd.data.patch;
      const lines: string[] = [];
      if (p.title) lines.push(`Title → ${p.title}`);
      if (p.status) lines.push(`Status → ${p.status}`);
      if (p.priority) lines.push(`Priority → ${p.priority}`);
      if (p.blocker_note !== undefined) lines.push(`Blocker → ${p.blocker_note ?? "(clear)"}`);
      if (p.due_at !== undefined) lines.push(`Due → ${p.due_at ?? "(clear)"}`);
      if (p.defer_until !== undefined) lines.push(`Defer → ${p.defer_until ?? "(clear)"}`);
      if (p.notes !== undefined) lines.push(`Notes → ${p.notes || "(clear)"}`);
      return (
        <box flexDirection="column" gap={1}>
          <text fg={PALETTE.lavender}>{`Task Update Proposal → ${upd.data.ref}`}</text>
          {lines.map((line) => (
            <text key={line} fg={PALETTE.text}>
              {truncateDisplay(`• ${line}`, innerW)}
            </text>
          ))}
          {p.add_checklist && p.add_checklist.length > 0 ? (
            <box flexDirection="column">
              <text fg={PALETTE.teal}>Add Checklist Items:</text>
              {p.add_checklist.map((step, i) => {
                const key = `${draft.id}:chk:${i}`;
                return (
                  <text key={key} fg={PALETTE.subtext1}>
                    {truncateDisplay(`  [ ] ${step}`, innerW)}
                  </text>
                );
              })}
            </box>
          ) : null}
        </box>
      );
    }

    const dec = DecomposeDraftSchema.safeParse(draft.parsed_payload);
    if (!dec.success) {
      return <text fg={PALETTE.red}>Invalid draft payload. Press p to re-parse.</text>;
    }
    const payload = dec.data;
    return (
      <box flexDirection="column" gap={1}>
        <text fg={PALETTE.lavender}>{truncateDisplay(`Summary: ${payload.summary}`, innerW)}</text>
        {payload.create_project ? (
          <text fg={PALETTE.peach}>
            {truncateDisplay(
              `+ Project: @${payload.create_project.slug} "${payload.create_project.title}" [${payload.create_project.area_key}]`,
              innerW,
            )}
          </text>
        ) : null}
        <box flexDirection="column" gap={0}>
          <text fg={PALETTE.teal}>{`Tasks (${payload.tasks.length}):`}</text>
          {payload.tasks.length === 0 ? (
            <text fg={PALETTE.overlay0}> (none)</text>
          ) : (
            payload.tasks.map((t, i) => {
              const key = `${draft.id}:task:${i}`;
              const meta = [
                `[${areaShort(config, t.area_key)}]`,
                t.target_project_ref ?? "",
                t.kind,
                t.priority,
                t.due_at ? `due:${t.due_at}` : "",
              ]
                .filter(Boolean)
                .join(" ");
              return (
                <box key={key} flexDirection="column">
                  <text fg={PALETTE.text}>
                    {truncateDisplay(`  • ${t.title}  ${meta}`, innerW)}
                  </text>
                  {t.checklist.map((step, j) => {
                    const ckey = `${key}:c:${j}`;
                    return (
                      <text key={ckey} fg={PALETTE.subtext0}>
                        {truncateDisplay(`      [ ] ${step}`, innerW)}
                      </text>
                    );
                  })}
                </box>
              );
            })
          )}
        </box>
        {payload.milestones.length > 0 ? (
          <box flexDirection="column">
            <text fg={PALETTE.sky}>{`Milestones (${payload.milestones.length}):`}</text>
            {payload.milestones.map((ms, i) => {
              const key = `${draft.id}:ms:${i}`;
              return (
                <text key={key} fg={PALETTE.text}>
                  {truncateDisplay(
                    `  ◆ [${areaShort(config, ms.area_key)}] ${ms.venue} (${ms.phase}) ${ms.deadline_at}`,
                    innerW,
                  )}
                </text>
              );
            })}
          </box>
        ) : null}
      </box>
    );
  };

  const renderPreviewPane = () => {
    const innerW = Math.max(20, previewWidth - 4);
    const st = selected ? parseStateBadge(selected.parse_state) : null;
    return (
      <box
        flexGrow={1}
        flexDirection="column"
        border
        borderStyle="rounded"
        borderColor={
          narrowPane === "preview" && !isWide ? surfaces.borderActive : surfaces.borderMuted
        }
        backgroundColor={surfaces.panelBg}
        title={
          selected
            ? ` Preview ${sourceBadge(selected.source)} ${selected.route_used.toUpperCase()} ${selected.model_used ? `· ${selected.model_used}` : ""} `
            : " Preview "
        }
        padding={1}
        gap={1}
      >
        {selected ? (
          <>
            <text fg={st?.color ?? PALETTE.subtext0}>
              {truncateDisplay(
                `State: ${st?.label ?? ""} · Area: ${selected.area_key ?? "(per-item)"} · Mode: ${showRaw ? "RAW" : "STRUCTURED"}`,
                innerW,
              )}
            </text>
            <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={1}>
              {renderPreviewBody(selected, innerW)}
            </scrollbox>
          </>
        ) : (
          <box flexGrow={1} justifyContent="center" alignItems="center">
            <text fg={PALETTE.overlay0}>Select a draft to preview.</text>
          </box>
        )}
      </box>
    );
  };

  return (
    <box flexDirection="column" flexGrow={1} width="100%" backgroundColor={surfaces.panelBg}>
      {isWide ? (
        <box flexDirection="row" flexGrow={1} width="100%" gap={1}>
          {renderListPane()}
          {renderPreviewPane()}
        </box>
      ) : narrowPane === "list" ? (
        renderListPane()
      ) : (
        renderPreviewPane()
      )}

      {editAreaOpen ? (
        <box
          height={3}
          width="100%"
          border
          borderStyle="rounded"
          borderColor={PALETTE.green}
          backgroundColor={surfaces.overlayBg}
          title=" Override Draft Area (Enter save · empty clears · Esc cancel) "
          paddingLeft={1}
          paddingRight={1}
          justifyContent="center"
        >
          <input
            focused
            value={editAreaText}
            placeholder={`${config.areas.map((a) => a.key).join(" | ")} (current: ${selected?.area_key ?? "none"})`}
            backgroundColor={surfaces.inputBg}
            textColor={PALETTE.text}
            onInput={onEditAreaInput}
            onSubmit={onEditAreaSubmit}
          />
        </box>
      ) : null}
    </box>
  );
}
