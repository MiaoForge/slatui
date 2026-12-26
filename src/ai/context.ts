import type { Database } from "bun:sqlite";
import type { SlatuiConfig } from "../config/schema.ts";
import { listWatchedConferences } from "../core/repos/conferences.ts";
import { listMilestones } from "../core/repos/milestones.ts";
import { listBoardTasks, listNodes } from "../core/repos/nodes.ts";
import { formatCountdown } from "../core/services/time.ts";
import type { BoardTaskItem, NodeStatus } from "../core/types.ts";

import { workspaceScope } from "./scope.ts";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const STATUS_SORT_ORDER: Record<NodeStatus, number> = {
  in_progress: 0,
  waiting: 1,
  backlog: 2,
  done: 3,
};

function formatShortDate(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function truncateText(text: string, maxLen: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 1))}…`;
}

function earliestTaskTimeMs(task: BoardTaskItem): number {
  const times: number[] = [];
  if (task.scheduled_at) {
    const ms = new Date(task.scheduled_at).getTime();
    if (!Number.isNaN(ms)) times.push(ms);
  }
  if (task.due_at) {
    const ms = new Date(task.due_at).getTime();
    if (!Number.isNaN(ms)) times.push(ms);
  }
  return times.length > 0 ? Math.min(...times) : Number.POSITIVE_INFINITY;
}

/** Formats a Date in local timezone with seconds, milliseconds, and ±HH:MM offset for lossless round-tripping. */
export function formatLocalIsoMs(dt: Date): string {
  const offsetMin = -dt.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, "0");
  const offM = String(absMin % 60).padStart(2, "0");
  const dateStr = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  const timeStr = `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}:${String(dt.getSeconds()).padStart(2, "0")}.${String(dt.getMilliseconds()).padStart(3, "0")}`;
  return `${dateStr}T${timeStr}${sign}${offH}:${offM}`;
}

function formatNowHeader(now: Date): string {
  const day = WEEKDAYS[now.getDay()] ?? "";
  return `Now: ${formatLocalIsoMs(now)} (${day})`;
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

  const openTasks = listBoardTasks(db, { includeDeferred: true, nowIso })
    .filter(scope.node)
    .filter((t) => t.status !== "done")
    .sort((a, b) => {
      const statusDiff = STATUS_SORT_ORDER[a.status] - STATUS_SORT_ORDER[b.status];
      if (statusDiff !== 0) return statusDiff;
      const timeA = earliestTaskTimeMs(a);
      const timeB = earliestTaskTimeMs(b);
      if (timeA !== timeB) return timeA - timeB;
      return b.seq_id - a.seq_id;
    });

  const taskLines = openTasks.slice(0, 20).map((t) => {
    const tokens: string[] = [
      `- #${t.seq_id} [${t.area_key} · ${t.status} · ${t.kind}] ${t.title}`,
    ];
    if (t.project_slug) tokens.push(`@${t.project_slug}`);
    if (t.scheduled_at) tokens.push(`sched:${formatShortDate(t.scheduled_at)}`);
    if (t.due_at) tokens.push(`due:${formatShortDate(t.due_at)}`);
    if (t.priority === "high" || t.priority === "urgent") tokens.push(`p:${t.priority}`);
    if (t.blocker_note?.trim()) tokens.push(`wait:${truncateText(t.blocker_note, 30)}`);
    return tokens.join(" ");
  });

  return [
    formatNowHeader(now),
    `Areas: ${areasLine}`,
    `Kinds: ${kindsLine}`,
    `Watched Confs: ${confLine}`,
    `Projects (${projects.length}):`,
    projectLines.length > 0 ? projectLines.join("\n") : "- (none)",
    `Active Tasks (${openTasks.length} open):`,
    taskLines.length > 0 ? taskLines.join("\n") : "- (none)",
  ].join("\n");
}
