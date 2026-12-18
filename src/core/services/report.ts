import type { Database } from "bun:sqlite";
import { getAreaConfig, type SlatuiConfig } from "../../config/schema.ts";
import { listRecentActivity } from "../repos/activity.ts";
import { listMilestones } from "../repos/milestones.ts";
import { getDescendantIds, listNodes, resolveProjectRef } from "../repos/nodes.ts";
import type { MilestoneRecord, NodeRecord } from "../types.ts";
import { formatCountdown, formatWaitingDuration } from "./time.ts";

export interface BuildReportOptions {
  since?: string;
  areaKey?: string;
  projectRef?: string;
  nowIso?: string;
}

export interface ReportTaskSummary {
  seq_id: number;
  title: string;
  area_key: string;
  project_label: string;
  kind: string;
  checklist_done: number;
  checklist_total: number;
  blocker_note: string | null;
  waiting_duration: string;
  completed_at: string | null;
  due_at: string | null;
  scheduled_at: string | null;
}

export interface ReportData {
  since_expr: string;
  since_iso: string;
  generated_at: string;
  area_filter: string | null;
  project_filter: string | null;
  completed: ReportTaskSummary[];
  in_progress: ReportTaskSummary[];
  waiting: ReportTaskSummary[];
  upcoming_milestones: MilestoneRecord[];
}

function formatLocalDate(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function formatLocalDateTimeCompact(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 16);
  const datePart = formatLocalDate(iso);
  const hh = dt.getHours();
  const mm = dt.getMinutes();
  if (hh === 23 && mm === 59) return datePart;
  return `${datePart} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const SINCE_REL_RE = /^(\d+)([mhdw])$/i;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseSinceWindow(raw: string, now: Date = new Date()): string {
  const input = raw.trim();
  if (!input) {
    throw new Error("Since expression cannot be empty.");
  }

  const rel = SINCE_REL_RE.exec(input);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2]?.toLowerCase();
    const unitMs =
      unit === "m" ? MINUTE_MS : unit === "h" ? HOUR_MS : unit === "d" ? DAY_MS : WEEK_MS;
    return new Date(now.getTime() - amount * unitMs).toISOString();
  }

  const dateMatch = DATE_ONLY_RE.exec(input);
  if (dateMatch) {
    const y = Number(dateMatch[1]);
    const m = Number(dateMatch[2]);
    const d = Number(dateMatch[3]);
    const dt = new Date(y, m - 1, d, 0, 0, 0, 0);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
      throw new Error(`Invalid date "${raw}".`);
    }
    return dt.toISOString();
  }

  const parsed = new Date(input);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Unsupported --since value "${raw}". Expected e.g. 7d, 14d, 24h, or YYYY-MM-DD.`,
    );
  }
  return parsed.toISOString();
}

function resolveProjectLabel(node: NodeRecord, nodeById: ReadonlyMap<string, NodeRecord>): string {
  let currentId = node.parent_id;
  const seen = new Set<string>();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const parent = nodeById.get(currentId);
    if (!parent) break;
    if (parent.node_type === "project") {
      return parent.slug ? `@${parent.slug}` : parent.title;
    }
    currentId = parent.parent_id;
  }
  return "Standalone";
}

export function buildReport(
  db: Database,
  config: SlatuiConfig,
  options: BuildReportOptions = {},
): ReportData {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const now = new Date(nowIso);
  const sinceExpr = options.since?.trim() || "7d";
  const sinceIso = parseSinceWindow(sinceExpr, now);

  let areaFilter: string | null = null;
  if (options.areaKey?.trim()) {
    const raw = options.areaKey.trim();
    areaFilter = getAreaConfig(config, raw)?.key ?? raw;
  }

  let projectNode: NodeRecord | null = null;
  if (options.projectRef?.trim()) {
    projectNode = resolveProjectRef(db, options.projectRef.trim());
    if (!projectNode) {
      throw new Error(`Project not found: ${options.projectRef}`);
    }
    if (areaFilter && areaFilter !== projectNode.area_key) {
      throw new Error(
        `Area "${areaFilter}" conflicts with project @${projectNode.slug ?? projectNode.seq_id} area "${projectNode.area_key}".`,
      );
    }
    areaFilter = projectNode.area_key;
  }

  const scopeIds = projectNode
    ? new Set([projectNode.id, ...getDescendantIds(db, projectNode.id)])
    : null;

  const allNodes = listNodes(db, { includeArchived: true });
  const nodeById = new Map(allNodes.map((n) => [n.id, n]));
  const activeNodeIds = new Set(allNodes.filter((n) => n.archived_at === null).map((n) => n.id));

  // Batch checklist progress for all tasks.
  const checklistRows = db
    .query<{ node_id: string; total: number; done: number | null }, []>(
      "SELECT node_id, COUNT(*) AS total, SUM(done) AS done FROM checklists GROUP BY node_id",
    )
    .all();
  const checklistMap = new Map(
    checklistRows.map((r) => [r.node_id, { done: r.done ?? 0, total: r.total }]),
  );

  const matchesScope = (node: NodeRecord): boolean => {
    if (areaFilter && node.area_key !== areaFilter) return false;
    if (scopeIds && !scopeIds.has(node.id)) return false;
    return true;
  };

  const toSummary = (node: NodeRecord, completedAt: string | null = null): ReportTaskSummary => {
    const progress = checklistMap.get(node.id) ?? { done: 0, total: 0 };
    return {
      seq_id: node.seq_id,
      title: node.title,
      area_key: node.area_key,
      project_label: resolveProjectLabel(node, nodeById),
      kind: node.kind,
      checklist_done: progress.done,
      checklist_total: progress.total,
      blocker_note: node.blocker_note,
      waiting_duration: node.waiting_since ? formatWaitingDuration(node.waiting_since, now) : "",
      completed_at: completedAt,
      due_at: node.due_at,
      scheduled_at: node.scheduled_at,
    };
  };

  // Completed tasks: combine authoritative task `completed_at` window with non-undone
  // `done` activity logs (no area/limit truncation), scoped strictly to current node area.
  const recentLogs = listRecentActivity(db, {
    sinceIso,
    limit: 5000,
  });
  const completedIds = new Set<string>();
  const completed: ReportTaskSummary[] = [];
  const sinceMs = new Date(sinceIso).getTime();
  const nowMs = now.getTime();

  const tryAddCompleted = (node: NodeRecord, completedAt: string): void => {
    if (completedIds.has(node.id)) return;
    if (node.node_type !== "task" || node.status !== "done" || !matchesScope(node)) return;
    const completedMs = new Date(completedAt).getTime();
    if (Number.isNaN(completedMs) || completedMs < sinceMs || completedMs > nowMs) return;
    completedIds.add(node.id);
    completed.push(toSummary(node, completedAt));
  };

  for (const log of recentLogs) {
    if (log.action !== "done" || log.payload.undone === true || !log.node_id) continue;
    const node = nodeById.get(log.node_id);
    if (!node) continue;
    tryAddCompleted(node, node.completed_at ?? log.created_at);
  }

  for (const node of allNodes) {
    if (node.completed_at) {
      tryAddCompleted(node, node.completed_at);
    }
  }

  completed.sort((a, b) => (b.completed_at ?? "").localeCompare(a.completed_at ?? ""));

  const inProgress: ReportTaskSummary[] = [];
  const waiting: ReportTaskSummary[] = [];

  for (const node of allNodes) {
    if (node.node_type !== "task" || node.archived_at !== null) continue;
    if (!matchesScope(node)) continue;
    if (node.status === "in_progress") {
      inProgress.push(toSummary(node));
    } else if (node.status === "waiting") {
      waiting.push(toSummary(node));
    }
  }

  const upcomingMilestones = listMilestones(db, {
    areaKey: areaFilter ?? undefined,
    projectId: projectNode?.id,
    upcomingOnly: true,
  }).filter((ms) => ms.project_id === null || activeNodeIds.has(ms.project_id));

  return {
    since_expr: sinceExpr,
    since_iso: sinceIso,
    generated_at: nowIso,
    area_filter: areaFilter,
    project_filter: projectNode
      ? projectNode.slug
        ? `@${projectNode.slug}`
        : projectNode.title
      : null,
    completed,
    in_progress: inProgress,
    waiting,
    upcoming_milestones: upcomingMilestones,
  };
}

function groupByAreaAndProject(
  items: readonly ReportTaskSummary[],
): Map<string, Map<string, ReportTaskSummary[]>> {
  const byArea = new Map<string, Map<string, ReportTaskSummary[]>>();
  for (const item of items) {
    const byProj = byArea.get(item.area_key) ?? new Map<string, ReportTaskSummary[]>();
    const list = byProj.get(item.project_label) ?? [];
    list.push(item);
    byProj.set(item.project_label, list);
    byArea.set(item.area_key, byProj);
  }
  return byArea;
}

export function formatReportMarkdown(report: ReportData, config: SlatuiConfig): string {
  const scopeDesc = report.project_filter
    ? `${report.area_filter ?? ""} / ${report.project_filter}`
    : (report.area_filter ?? "all areas");
  const lines: string[] = [
    `# slatui Report (${scopeDesc})`,
    "",
    `- Window: since \`${report.since_expr}\` (\`${formatLocalDate(report.since_iso)}\` to \`${formatLocalDate(report.generated_at)}\`)`,
    `- Summary: **${report.completed.length}** completed · **${report.in_progress.length}** in progress · **${report.waiting.length}** waiting · **${report.upcoming_milestones.length}** upcoming milestones`,
    "",
  ];

  const renderSection = (
    title: string,
    items: readonly ReportTaskSummary[],
    mode: "done" | "wip" | "wait",
  ) => {
    lines.push(`## ${title} (${items.length})`);
    if (items.length === 0) {
      lines.push("", "_None._", "");
      return;
    }

    const grouped = groupByAreaAndProject(items);
    for (const [areaKey, byProj] of grouped) {
      const areaTitle = getAreaConfig(config, areaKey)?.label ?? areaKey;
      lines.push("", `### ${areaTitle}`);
      for (const [projLabel, tasks] of byProj) {
        lines.push(`- **${projLabel}**`);
        for (const t of tasks) {
          const checklist =
            t.checklist_total > 0 ? ` (${t.checklist_done}/${t.checklist_total})` : "";
          const dateParts: string[] = [];
          if (mode !== "done") {
            if (t.scheduled_at) dateParts.push(`at: ${formatLocalDateTimeCompact(t.scheduled_at)}`);
            if (t.due_at) dateParts.push(`due: ${formatLocalDate(t.due_at)}`);
          }
          const dateSuffix = dateParts.length > 0 ? ` (${dateParts.join(", ")})` : "";
          if (mode === "wait") {
            const waitInfo = [
              t.waiting_duration ? `waited ${t.waiting_duration}` : "",
              t.blocker_note ? `blocker: ${t.blocker_note}` : "",
            ]
              .filter(Boolean)
              .join(", ");
            lines.push(
              `  - #${t.seq_id} [${t.kind}] ${t.title}${dateSuffix}${waitInfo ? ` — ${waitInfo}` : ""}`,
            );
          } else {
            lines.push(`  - #${t.seq_id} [${t.kind}] ${t.title}${checklist}${dateSuffix}`);
          }
        }
      }
    }
    lines.push("");
  };

  renderSection("Completed", report.completed, "done");
  renderSection("In Progress", report.in_progress, "wip");
  renderSection("Waiting / Blocked", report.waiting, "wait");

  lines.push(`## Upcoming Milestones (${report.upcoming_milestones.length})`);
  if (report.upcoming_milestones.length === 0) {
    lines.push("", "_None._");
  } else {
    lines.push("");
    const now = new Date(report.generated_at);
    for (const ms of report.upcoming_milestones) {
      const badge = getAreaConfig(config, ms.area_key)?.short ?? ms.area_key.toUpperCase();
      const cd = formatCountdown(ms.deadline_at, now).text;
      const lock = ms.locked ? " [LOCKED]" : "";
      lines.push(
        `- [${badge}] ${ms.venue} (${ms.label || ms.phase}) — ${formatLocalDate(ms.deadline_at)} (${cd})${lock}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
