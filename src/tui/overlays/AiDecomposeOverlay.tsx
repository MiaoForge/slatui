import type { Database } from "bun:sqlite";
import type { TextareaRenderable } from "@opentui/core";
import { useRef } from "react";
import { resolveAiRoute } from "../../ai/route.ts";
import type { SlatuiConfig } from "../../config/schema.ts";
import type { DecomposeDraft } from "../../core/schemas/draft.ts";
import { DraftPreview } from "../components/DraftPreview.tsx";
import { truncateDisplay } from "../state/board-model.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

export type AiDecomposePhase = "input" | "loading" | "error" | "preview" | "answer";

export interface AiDecomposeOverlayProps {
  asking: boolean;
  answer: string | null;
  scopeLabel: string;
  db: Database;
  areaKey?: string;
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
  asking,
  answer,
  scopeLabel,
  db,
  areaKey,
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
  const editor = useRef<TextareaRenderable>(null);
  let model = routeLabel;
  if (phase !== "preview") {
    try {
      const route = resolveAiRoute(config, {
        task: asking ? "cli_nl" : "decompose",
        areaKey,
        explicitRoute: routeMode,
      });
      model = `${route.profileName} / ${route.profile.model}`;
    } catch {
      model = "unconfigured · slt doctor --ai";
    }
  }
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
        title={` ${asking ? "Ask · read only" : "AI Decompose"} ${routeBadge} `}
        padding={1}
        gap={1}
      >
        <text fg={routeColor}>
          {truncateDisplay(
            `${routeBadge} ${routeMode === "cloud" && scopeLabel === "All" ? "Public areas" : scopeLabel} · ${model ?? "loading"}`,
            innerW,
          )}
        </text>

        {phase === "input" ? (
          <box flexDirection="column" gap={1}>
            <box
              height={5}
              border
              borderStyle="rounded"
              borderColor={PALETTE.green}
              title={asking ? " Ask a question · no writes " : " Paste task notes / email / idea "}
              paddingLeft={1}
              paddingRight={1}
              justifyContent="center"
            >
              <textarea
                ref={editor}
                focused
                initialValue={inputText}
                keyBindings={[
                  { name: "return", action: "submit" },
                  { name: "return", shift: true, action: "newline" },
                ]}
                placeholder={
                  asking
                    ? "What is due this week?"
                    : "Prepare experiments and email coauthors by Friday"
                }
                backgroundColor={surfaces.inputBg}
                textColor={PALETTE.text}
                onContentChange={() => {
                  if (editor.current) onInputChange(editor.current.plainText);
                }}
                onSubmit={() => onInputSubmit(editor.current?.plainText ?? inputText)}
              />
            </box>
            <text fg={PALETTE.overlay1}>
              {truncateDisplay(
                asking
                  ? "Enter:ask Ctrl+R:draft Tab:route Esc:close"
                  : "Enter:decompose Ctrl+R:ask Shift+Enter:line Tab:route Ctrl+S:save raw",
                innerW,
              )}
            </text>
          </box>
        ) : null}

        {phase === "answer" ? (
          <scrollbox flexGrow={1} scrollY>
            <text fg={PALETTE.text}>{answer}</text>
          </scrollbox>
        ) : null}
        {phase === "loading" ? (
          <box flexDirection="column" gap={1}>
            <text fg={PALETTE.yellow}>
              {asking ? "Reading tasks..." : "Decomposing with AI..."}
            </text>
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
              <DraftPreview db={db} draft={draft} config={config} />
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
