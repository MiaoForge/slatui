import type { Database } from "bun:sqlite";
import type { SlatuiConfig } from "../../config/schema.ts";
import { normalizeOptionalTime } from "../../core/repos/inbox.ts";
import { resolveProjectRef } from "../../core/repos/nodes.ts";
import type { DecomposeDraft } from "../../core/schemas/draft.ts";
import { areaShort, PALETTE } from "../theme.ts";

export function DraftPreview({
  db,
  draft,
  config,
}: {
  db: Database;
  draft: DecomposeDraft;
  config: SlatuiConfig;
}) {
  const now = new Date();
  const project = draft.create_project;
  const existing = project ? resolveProjectRef(db, project.slug) : null;
  return (
    <box flexDirection="column">
      <text fg={PALETTE.lavender}>Summary: {draft.summary}</text>
      <text fg={PALETTE.teal}>
        {draft.tasks.length} tasks · {draft.milestones.length} milestones ·{" "}
        {draft.tasks.reduce((n, t) => n + t.checklist.length, 0)} steps · v:edit/select
      </text>
      {project ? (
        <text fg={PALETTE.peach}>
          {existing ? "Reuse" : "Create"} @{project.slug} {existing?.title ?? project.title}
        </text>
      ) : null}
      {[...draft.tasks, ...draft.milestones].map((item, i) => {
        const ref = item.target_project_ref?.trim();
        const target = ref ? resolveProjectRef(db, ref) : existing;
        const planned =
          project && (!ref || ref.replace(/^@/, "").toLowerCase() === project.slug.toLowerCase())
            ? project
            : null;
        const stage = "title" in item ? item.target_stage_title : null;
        const missing = !target && !planned && (ref || stage);
        const destination = target
          ? target.slug
            ? `@${target.slug}`
            : target.title
          : planned
            ? `@${planned.slug}`
            : missing
              ? `Unresolved: ${ref || "stage requires project"}`
              : "Standalone";
        const area = target?.area_key ?? planned?.area_key ?? item.area_key;
        const date = "title" in item ? item.due_at : item.deadline_at;
        let due = "";
        if (date) {
          try {
            due = ` · due ${normalizeOptionalTime(date, now)}`;
          } catch {
            due = ` · Invalid date: ${date}`;
          }
        }
        const title = "title" in item ? item.title : `${item.venue} (${item.phase})`;
        const key = `${i}:${title}`;
        return (
          <box key={key} flexDirection="column">
            <text fg={PALETTE.text}>
              {i + 1}. [{areaShort(config, area)}] {title}
            </text>
            <text fg={missing ? PALETTE.red : PALETTE.sky}>
              {" "}
              {destination}
              {stage ? ` / ${stage}` : ""}
              {due}
            </text>
            {"title" in item ? (
              <text fg={PALETTE.subtext1}>
                {[
                  item.kind,
                  item.priority,
                  item.status,
                  item.scheduled_at && `at ${item.scheduled_at}`,
                  item.defer_until && `defer ${item.defer_until}`,
                  item.recurrence,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </text>
            ) : null}
            {"title" in item && item.checklist.length ? (
              <text fg={PALETTE.subtext0}>
                {item.checklist.map((s) => `  [ ] ${s}`).join("\n")}
              </text>
            ) : null}
          </box>
        );
      })}
    </box>
  );
}
