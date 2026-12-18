import type { SlatuiConfig } from "../../config/schema.ts";
import type { DecomposeDraft } from "../../core/schemas/draft.ts";
import { truncateDisplay } from "../state/board-model.ts";
import { areaShort, PALETTE, type ThemeSurfaces } from "../theme.ts";

export type AiDecomposePhase = "input" | "loading" | "error" | "preview";

export interface AiDecomposeOverlayProps {
  phase: AiDecomposePhase;
  routeMode: "local" | "cloud";
  inputText: string;
  draft: DecomposeDraft | null;
  routeLabel: string | null;
  errorMessage: string | null;
  isPrivacyError: boolean;
  config: SlatuiConfig;
  width: number;
  height: number;
  surfaces: ThemeSurfaces;
  onInputChange: (value: string) => void;
  onInputSubmit: (value: string) => void;
}

export function AiDecomposeOverlay({
  phase,
  routeMode,
  inputText,
  draft,
  routeLabel,
  errorMessage,
  isPrivacyError,
  config,
  width,
  height,
  surfaces,
  onInputChange,
  onInputSubmit,
}: AiDecomposeOverlayProps) {
  const modalWidth = Math.max(46, Math.min(90, width - 6));
  const maxHeight = Math.max(12, height - 4);
  const innerW = modalWidth - 4;

  const routeBadge = routeMode === "cloud" ? "[CLOUD · PUBLIC]" : "[LOCAL · PRIVATE]";
  const routeColor = routeMode === "cloud" ? PALETTE.peach : PALETTE.mauve;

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
        borderColor={phase === "error" ? PALETTE.red : routeColor}
        backgroundColor={surfaces.overlayBg}
        title={` AI Decompose ${routeBadge} `}
        padding={1}
        gap={1}
      >
        <text fg={routeColor}>
          {truncateDisplay(
            `Route: ${routeBadge}${routeLabel ? ` (${routeLabel})` : ""}  ·  Tab: switch local/cloud`,
            innerW,
          )}
        </text>

        {phase === "input" ? (
          <box flexDirection="column" gap={1}>
            <box
              height={3}
              border
              borderStyle="rounded"
              borderColor={PALETTE.green}
              title=" Paste task notes / email / idea (Enter decompose · Esc close) "
              paddingLeft={1}
              paddingRight={1}
              justifyContent="center"
            >
              <input
                focused
                value={inputText}
                placeholder="e.g. Prepare CVPR rebuttal experiments and email coauthors by Friday"
                backgroundColor={surfaces.inputBg}
                textColor={PALETTE.text}
                onInput={onInputChange}
                onSubmit={onInputSubmit}
              />
            </box>
            <text fg={PALETTE.overlay1}>
              {truncateDisplay("Enter:decompose  Tab:local/cloud  Esc:close", innerW)}
            </text>
          </box>
        ) : null}

        {phase === "loading" ? (
          <box flexDirection="column" gap={1}>
            <text fg={PALETTE.yellow}>Decomposing with AI...</text>
            <text fg={PALETTE.subtext0}>
              {routeMode === "local"
                ? "Local lazy-loaded models may take longer on cold start."
                : "Sending to explicitly selected cloud provider."}
            </text>
            <text fg={PALETTE.overlay1}>Esc:cancel</text>
          </box>
        ) : null}

        {phase === "error" ? (
          <box flexDirection="column" gap={1}>
            <text fg={PALETTE.red}>
              {truncateDisplay(errorMessage ?? "AI decomposition failed.", innerW)}
            </text>
            {isPrivacyError ? (
              <text fg={PALETTE.yellow}>
                {truncateDisplay(
                  "Fail-closed: private text is never auto-sent to cloud. Press Tab to switch to cloud only if content is public.",
                  innerW,
                )}
              </text>
            ) : null}
            <text fg={PALETTE.overlay1}>
              {truncateDisplay("Enter:retry  Tab:switch route  Esc:edit/close", innerW)}
            </text>
          </box>
        ) : null}

        {phase === "preview" && draft ? (
          <>
            <scrollbox flexDirection="column" flexGrow={1} width="100%" scrollY gap={1}>
              <text fg={PALETTE.lavender}>
                {truncateDisplay(`Summary: ${draft.summary}`, innerW)}
              </text>
              {draft.create_project ? (
                <text fg={PALETTE.peach}>
                  {truncateDisplay(
                    `+ Project: @${draft.create_project.slug} "${draft.create_project.title}" [${draft.create_project.area_key}]`,
                    innerW,
                  )}
                </text>
              ) : null}
              <box flexDirection="column">
                <text fg={PALETTE.teal}>{`Tasks (${draft.tasks.length}):`}</text>
                {draft.tasks.length === 0 ? (
                  <text fg={PALETTE.overlay0}> (none)</text>
                ) : (
                  draft.tasks.map((t, idx) => {
                    const key = `dec-t-${idx}-${t.title}`;
                    return (
                      <box key={key} flexDirection="column">
                        <text fg={PALETTE.text}>
                          {truncateDisplay(
                            `  • [${areaShort(config, t.area_key)}] ${t.title} (${t.kind}/${t.priority})`,
                            innerW,
                          )}
                        </text>
                        {t.checklist.map((step, j) => {
                          const ckey = `${key}-c-${j}`;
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
              {draft.milestones.length > 0 ? (
                <box flexDirection="column">
                  <text fg={PALETTE.sky}>{`Milestones (${draft.milestones.length}):`}</text>
                  {draft.milestones.map((ms, idx) => {
                    const key = `dec-m-${idx}-${ms.venue}`;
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
            </scrollbox>
            <text fg={PALETTE.overlay1}>
              {truncateDisplay("Enter/y:apply to Board  Ctrl+I/s:save to Inbox  Esc:edit", innerW)}
            </text>
          </>
        ) : null}
      </box>
    </box>
  );
}
