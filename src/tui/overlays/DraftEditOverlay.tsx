import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import type { DecomposeDraft } from "../../core/schemas/draft.ts";
import { getPlainChar } from "../state/keys.ts";
import { PALETTE, type ThemeSurfaces } from "../theme.ts";

interface Props {
  draft: DecomposeDraft;
  surfaces: ThemeSurfaces;
  onSave: (draft: DecomposeDraft) => void;
  onCancel: () => void;
}

export function DraftEditOverlay({ draft, surfaces, onSave, onCancel }: Props) {
  const [data, setData] = useState(draft);
  const [index, setIndex] = useState(0);
  const [excluded, setExcluded] = useState(new Set<number>());
  const [field, setField] = useState<"title" | "project" | "stage" | "date" | null>(null);
  const [value, setValue] = useState("");
  const items = [...data.tasks, ...data.milestones];
  const current = items[index];
  useKeyboard((key) => {
    if (key.name === "escape") {
      if (field) setField(null);
      else onCancel();
      return;
    }
    if (field || !current) return;
    const ch = getPlainChar(key);
    if (ch === "j" || key.name === "down") setIndex(Math.min(items.length - 1, index + 1));
    if (ch === "k" || key.name === "up") setIndex(Math.max(0, index - 1));
    if (key.name === "space") {
      const next = new Set(excluded);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      setExcluded(next);
    }
    if (ch === "e") {
      setField("title");
      setValue("title" in current ? current.title : current.venue);
    }
    if (ch === "p") {
      setField("project");
      setValue(current.target_project_ref ?? "");
    }
    if (ch === "g" && "title" in current) {
      setField("stage");
      setValue(current.target_stage_title ?? "");
    }
    if (ch === "d") {
      setField("date");
      setValue(("title" in current ? current.due_at : current.deadline_at) ?? "");
    }
    if (ch === "s" && items.length > excluded.size)
      onSave({
        ...data,
        tasks: data.tasks.filter((_, i) => !excluded.has(i)),
        milestones: data.milestones.filter((_, i) => !excluded.has(i + data.tasks.length)),
      });
  });
  function commit(raw: string) {
    const text = raw.trim();
    const next = structuredClone(data);
    const item = next.tasks[index] ?? next.milestones[index - next.tasks.length];
    if (!item) return;
    if (field === "title" && text) {
      if ("title" in item) item.title = text;
      else item.venue = text;
    }
    if (field === "project") item.target_project_ref = text || null;
    if (field === "stage" && "title" in item) item.target_stage_title = text || null;
    if (field === "date") {
      if ("title" in item) item.due_at = text || null;
      else if (text) item.deadline_at = text;
    }
    setData(next);
    setField(null);
  }
  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      zIndex={50}
      justifyContent="center"
      alignItems="center"
    >
      <box
        width="94%"
        height="80%"
        border
        backgroundColor={surfaces.overlayBg}
        title=" Edit draft · s:save selected items · Esc:cancel "
        flexDirection="column"
      >
        <text fg={PALETTE.teal}>j/k:move Space:include e:title p:project g:stage d:date</text>
        <scrollbox flexGrow={1} ref={(box) => box?.scrollChildIntoView(`edit-${index}`)}>
          {items.map((item, i) => {
            const key = `edit-${i}`;
            return (
              <box key={key} id={key} flexDirection="column">
                <text fg={index === i ? PALETTE.yellow : PALETTE.text}>
                  {index === i ? "> " : "  "}
                  {excluded.has(i) ? "[ ] " : "[x] "}
                  {"title" in item ? item.title : item.venue}
                </text>
                <text fg={PALETTE.subtext0}>
                  {[
                    item.target_project_ref ?? data.create_project?.slug ?? "Standalone",
                    "title" in item ? item.target_stage_title : null,
                    "title" in item ? item.due_at : item.deadline_at,
                  ]
                    .filter(Boolean)
                    .join(" / ")}
                </text>
              </box>
            );
          })}
        </scrollbox>
        {field ? (
          <box height={3} border title={`Edit ${field} · Enter:keep`}>
            <input focused value={value} onInput={setValue} onSubmit={commit} />
          </box>
        ) : (
          <text fg={PALETTE.peach}>
            Keep {items.length - excluded.size}/{items.length} items. Saving removes unchecked items
            from the draft.
          </text>
        )}
      </box>
    </box>
  );
}
