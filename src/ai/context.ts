import type { Database } from "bun:sqlite";
import type { SlatuiConfig } from "../config/schema.ts";
import { listWatchedConferences } from "../core/repos/conferences.ts";
import { listMilestones } from "../core/repos/milestones.ts";
import { listNodes } from "../core/repos/nodes.ts";
import { formatCountdown } from "../core/services/time.ts";

import { workspaceScope } from "./scope.ts";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function formatNowHeader(now: Date): string {
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const hh = String(Math.floor(absMin / 60)).padStart(2, "0");
  const mm = String(absMin % 60).padStart(2, "0");
  const tz = mm === "00" ? `UTC${sign}${Number(hh)}` : `UTC${sign}${hh}:${mm}`;
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const day = WEEKDAYS[now.getDay()] ?? "";
  return `Now: ${dateStr} (${day}) ${timeStr} ${tz}`;
}

/**
 * Builds a compact (~350-500 token) workspace skeleton injected into AI prompts
 * so local models stay fast during prefill and reuse existing project slugs.
 */
export function buildWorkspaceContextSkeleton(
  db: Database,
  config: SlatuiConfig,
  now: Date = new Date(),
  scope = workspaceScope(db, config),
): string {
  const nowIso = now.toISOString();
  const allNodes = listNodes(db).filter(scope.node);
  const projects = allNodes.filter((n) => n.node_type === "project").slice(0, 20);
  const stagesByProject = new Map<string, string[]>();
  for (const node of allNodes) {
    if (node.node_type === "stage" && node.parent_id) {
      const list = stagesByProject.get(node.parent_id) ?? [];
      list.push(node.title);
      stagesByProject.set(node.parent_id, list);
    }
  }

  const upcomingMs = listMilestones(db, { upcomingOnly: true });
  const nextDdlByProject = new Map<string, string>();
  for (const ms of upcomingMs) {
    if (scope.milestone(ms) && ms.project_id && !nextDdlByProject.has(ms.project_id)) {
      const cd = formatCountdown(ms.deadline_at, now).text;
      nextDdlByProject.set(ms.project_id, `${ms.venue || ms.phase} (${cd})`);
    }
  }

  const areasLine = config.areas
    .filter((a) => scope.area(a.key))
    .map((a) => `${a.key} (${a.default_privacy})`)
    .join(" | ");
  const kindsLine = Object.keys(config.kinds).join(", ");

  const projectLines = projects.map((proj) => {
    const slug = proj.slug ? `@${proj.slug}` : `#${proj.seq_id}`;
    const ddl = nextDdlByProject.get(proj.id);
    const stages = stagesByProject.get(proj.id);
    const parts = [`- ${slug} [${proj.area_key}/${proj.privacy}] ${proj.title}`];
    if (ddl) parts.push(`ddl:${ddl}`);
    if (stages && stages.length > 0) parts.push(`stages:[${stages.slice(0, 6).join(", ")}]`);
    return parts.join(" · ");
  });

  const watched = scope.restricted ? [] : listWatchedConferences(db, nowIso).slice(0, 12);
  const confLine =
    watched.length > 0
      ? watched
          .map((w) => {
            const cd = w.catalog?.deadline_at
              ? formatCountdown(w.catalog.deadline_at, now).text
              : "TBD";
            const yr = w.catalog ? ` '${String(w.catalog.year).slice(-2)}` : "";
            return `${w.watch.conf_key}${yr} (${cd})`;
          })
          .join(", ")
      : "(none)";

  return [
    formatNowHeader(now),
    `Areas: ${areasLine}`,
    `Kinds: ${kindsLine}`,
    `Watched Confs: ${confLine}`,
    `Projects (${projects.length}):`,
    projectLines.length > 0 ? projectLines.join("\n") : "- (none)",
  ].join("\n");
}
