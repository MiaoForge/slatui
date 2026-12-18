import type { Database } from "bun:sqlite";
import { getAreaConfig, type SlatuiConfig } from "../config/schema.ts";
import { listMilestones } from "../core/repos/milestones.ts";
import { listNodes } from "../core/repos/nodes.ts";
import { formatCountdown } from "../core/services/time.ts";
import type { NodeRecord } from "../core/types.ts";

export type WaybarClass = "critical" | "warning" | "normal" | "idle";

export interface WaybarPayload {
  text: string;
  tooltip: string;
  class: WaybarClass;
  alt: string;
}

export interface BuildWaybarOptions {
  nowIso?: string;
  areas?: readonly string[];
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function areaBadge(config: SlatuiConfig, areaKey: string): string {
  return getAreaConfig(config, areaKey)?.short ?? areaKey.toUpperCase().slice(0, 4);
}

function resolveProjectForNode(
  node: NodeRecord,
  nodeById: ReadonlyMap<string, NodeRecord>,
): NodeRecord | null {
  let currentId = node.parent_id;
  const seen = new Set<string>();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const parent = nodeById.get(currentId);
    if (!parent) return null;
    if (parent.node_type === "project") return parent;
    currentId = parent.parent_id;
  }
  return null;
}

export function buildWaybarPayload(
  db: Database,
  config: SlatuiConfig,
  options: BuildWaybarOptions = {},
): WaybarPayload {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const now = new Date(nowIso);
  const nowMs = now.getTime();
  const criticalMs = config.notifications.critical_within_hours * HOUR_MS;

  const rawAreas = options.areas ?? config.waybar.areas;
  const normalizedAreas = rawAreas.map((a) => a.trim().toLowerCase()).filter(Boolean);
  const includeAll = normalizedAreas.length === 0 || normalizedAreas.includes("all");
  const areaAllowed = (areaKey: string) =>
    includeAll || normalizedAreas.includes(areaKey.toLowerCase());

  const allNodes = listNodes(db);
  const nodeById = new Map(allNodes.map((n) => [n.id, n]));

  const remainingByProject = new Map<string, number>();
  const remainingByArea = new Map<string, number>();
  let wipCount = 0;
  let waitingCount = 0;

  interface DeadlineEntry {
    area_key: string;
    label: string;
    deadline_at: string;
    remainingMs: number;
    remainingTasks: number;
    urgent: boolean;
  }

  const deadlines: DeadlineEntry[] = [];
  const todayItems: Array<{
    at: string;
    ms: number;
    area_key: string;
    title: string;
    label: string;
  }> = [];

  for (const node of allNodes) {
    if (node.node_type !== "task" || !areaAllowed(node.area_key)) continue;

    if (node.status === "in_progress") wipCount += 1;
    if (node.status === "waiting") waitingCount += 1;

    if (node.status === "done") continue;

    remainingByArea.set(node.area_key, (remainingByArea.get(node.area_key) ?? 0) + 1);
    const project = resolveProjectForNode(node, nodeById);
    if (project) {
      remainingByProject.set(project.id, (remainingByProject.get(project.id) ?? 0) + 1);
    }

    if (node.due_at) {
      const targetMs = new Date(node.due_at).getTime();
      if (!Number.isNaN(targetMs)) {
        deadlines.push({
          area_key: node.area_key,
          label: node.title,
          deadline_at: node.due_at,
          remainingMs: targetMs - nowMs,
          remainingTasks: 1,
          urgent: node.priority === "urgent",
        });
      }
    }

    if (node.scheduled_at) {
      const schedDate = new Date(node.scheduled_at);
      const schedMs = schedDate.getTime();
      if (!Number.isNaN(schedMs) && isSameLocalDay(schedDate, now)) {
        const hh = String(schedDate.getHours()).padStart(2, "0");
        const mm = String(schedDate.getMinutes()).padStart(2, "0");
        todayItems.push({
          at: node.scheduled_at,
          ms: schedMs,
          area_key: node.area_key,
          title: `${hh}:${mm} ${node.title}`,
          label: node.title,
        });
      }
    }
  }

  const upcomingMilestones = listMilestones(db, { upcomingOnly: true });
  for (const ms of upcomingMilestones) {
    if (!areaAllowed(ms.area_key)) continue;
    // Skip milestones belonging to archived projects.
    if (ms.project_id !== null && !nodeById.has(ms.project_id)) continue;

    const targetMs = new Date(ms.deadline_at).getTime();
    if (Number.isNaN(targetMs)) continue;

    const title = [ms.venue, ms.label || ms.phase].filter(Boolean).join(" ");
    const remainingTasks = ms.project_id
      ? (remainingByProject.get(ms.project_id) ?? 0)
      : (remainingByArea.get(ms.area_key) ?? 0);

    deadlines.push({
      area_key: ms.area_key,
      label: title,
      deadline_at: ms.deadline_at,
      remainingMs: targetMs - nowMs,
      remainingTasks,
      urgent: false,
    });
  }

  deadlines.sort((a, b) => a.remainingMs - b.remainingMs);
  todayItems.sort((a, b) => a.ms - b.ms);

  const inboxRow = includeAll
    ? db
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM inbox_drafts WHERE status = 'pending'",
        )
        .get()
    : db
        .query<{ count: number }, string[]>(
          `SELECT COUNT(*) AS count FROM inbox_drafts
           WHERE status = 'pending'
             AND (area_key IS NULL OR LOWER(area_key) IN (${normalizedAreas.map(() => "?").join(", ")}))`,
        )
        .get(...normalizedAreas);
  const inboxCount = inboxRow?.count ?? 0;

  const top = deadlines[0];
  if (!top) {
    const nextToday = todayItems.find((item) => item.ms >= nowMs);
    if (nextToday) {
      const remainingMs = nextToday.ms - nowMs;
      const cd = formatCountdown(nextToday.at, now).text;
      const cssClass: WaybarClass = remainingMs <= criticalMs ? "critical" : "normal";
      const tooltipLines = [
        `Today: ${todayItems.map((i) => i.title).join(", ")}`,
        `Active: ${wipCount} WIP | ${waitingCount} Waiting | ${inboxCount} Inbox`,
      ];
      return {
        text: `󰃰 ${nextToday.title} (${cd})`,
        tooltip: tooltipLines.join("\n"),
        class: cssClass,
        alt: nextToday.area_key,
      };
    }

    const tooltipLines = ["No upcoming deadlines."];
    if (todayItems.length > 0) {
      tooltipLines.push(`Today: ${todayItems.map((i) => i.title).join(", ")}`);
    }
    tooltipLines.push(`Active: ${wipCount} WIP | ${waitingCount} Waiting | ${inboxCount} Inbox`);
    return {
      text: "✓ Clear",
      tooltip: tooltipLines.join("\n"),
      class: "idle",
      alt: "idle",
    };
  }

  const cd = formatCountdown(top.deadline_at, now).text;
  const cssClass: WaybarClass =
    top.remainingMs <= 0 ||
    top.remainingMs <= criticalMs ||
    (top.urgent && top.remainingMs <= 7 * DAY_MS)
      ? "critical"
      : top.remainingMs <= 7 * DAY_MS
        ? "warning"
        : "normal";

  const leftSuffix = top.remainingTasks > 0 ? ` · ${top.remainingTasks} left` : "";
  const text = `󰃰 ${top.label} ${cd}${leftSuffix}`;

  const tooltipLines: string[] = [
    `Next DDL: [${areaBadge(config, top.area_key)}] ${top.label} (${cd}${leftSuffix})`,
  ];

  const otherUrgent = deadlines
    .slice(1)
    .filter((d) => d.remainingMs <= 0 || d.remainingMs <= criticalMs || d.urgent);
  for (const item of otherUrgent.slice(0, 3)) {
    const itemCd = formatCountdown(item.deadline_at, now).text;
    tooltipLines.push(`Urgent: [${areaBadge(config, item.area_key)}] ${item.label} (${itemCd})`);
  }

  if (todayItems.length > 0) {
    tooltipLines.push(`Today: ${todayItems.map((i) => i.title).join(", ")}`);
  }

  tooltipLines.push(`Active: ${wipCount} WIP | ${waitingCount} Waiting | ${inboxCount} Inbox`);

  return {
    text,
    tooltip: tooltipLines.join("\n"),
    class: cssClass,
    alt: top.area_key,
  };
}
