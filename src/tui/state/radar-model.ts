import type { Database } from "bun:sqlite";
import type { SlatuiConfig } from "../../config/schema.ts";
import { getSyncMeta, listWatchedConferences } from "../../core/repos/conferences.ts";
import { listMilestones } from "../../core/repos/milestones.ts";
import { listNodes } from "../../core/repos/nodes.ts";
import { type CountdownInfo, formatCountdown } from "../../core/services/time.ts";
import type {
  MilestonePhase,
  MilestoneRecord,
  NodeRecord,
  WatchedConferenceSummary,
} from "../../core/types.ts";

export interface RadarMilestoneRow {
  id: string;
  kind: "pipeline" | "standalone";
  area_key: string;
  project_id: string | null;
  project_slug: string | null;
  project_title: string | null;
  submission_id: string | null;
  title: string;
  pipelineSummary: string;
  nextDeadlineAt: string;
  countdown: CountdownInfo;
  locked: boolean;
  anyLocked: boolean;
  primaryMilestoneId: string;
  primaryPhaseLabel: string;
  remainingTasks: number;
}

export type AgendaBucket = "OVERDUE" | "TODAY" | "NEXT 7D";
export type AgendaReason = "scheduled" | "due" | "defer";

export interface RadarAgendaItem {
  task: NodeRecord;
  bucket: AgendaBucket;
  reason: AgendaReason;
  at: string;
  countdown: CountdownInfo;
  projectSlug: string | null;
}

export interface RadarData {
  milestones: RadarMilestoneRow[];
  watched: WatchedConferenceSummary[];
  agenda: RadarAgendaItem[];
  lastSyncAt: string | null;
}

export interface BuildRadarOptions {
  nowIso?: string;
}

const PHASE_LABEL: Record<MilestonePhase, string> = {
  abstract: "Abstract",
  full: "Full",
  rebuttal: "Rebuttal",
  decision: "Decision",
  camera_ready: "Camera",
  release: "Release",
  deadline: "DDL",
  custom: "Custom",
};

const PHASE_ORDER: Record<MilestonePhase, number> = {
  abstract: 0,
  full: 1,
  rebuttal: 2,
  decision: 3,
  camera_ready: 4,
  release: 5,
  deadline: 6,
  custom: 7,
};

const DAY_MS = 24 * 60 * 60 * 1000;

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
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

function formatPipelineSummary(milestones: readonly MilestoneRecord[], now: Date): string {
  const sorted = [...milestones].sort((a, b) => {
    const timeDiff = a.deadline_at.localeCompare(b.deadline_at);
    if (timeDiff !== 0) return timeDiff;
    return PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase];
  });

  return sorted
    .map((ms) => {
      const label = PHASE_LABEL[ms.phase] ?? ms.label ?? ms.phase;
      if (ms.status === "done") {
        return `${label} ✓`;
      }
      const cd = formatCountdown(ms.deadline_at, now).text;
      return `${label} ${cd}${ms.locked ? "🔒" : ""}`;
    })
    .join(" → ");
}

export function buildRadarModel(
  db: Database,
  _config: SlatuiConfig,
  options: BuildRadarOptions = {},
): RadarData {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const now = new Date(nowIso);
  const nowMs = now.getTime();
  const endOf7dMs = nowMs + 7 * DAY_MS;

  const allNodes = listNodes(db);
  const nodeById = new Map(allNodes.map((n) => [n.id, n]));

  // Count remaining active tasks per project and per area in a single pass.
  const remainingByProject = new Map<string, number>();
  const remainingByArea = new Map<string, number>();
  const projectSlugByTaskId = new Map<string, string | null>();

  for (const node of allNodes) {
    if (node.node_type !== "task") continue;
    const project = resolveProjectForNode(node, nodeById);
    projectSlugByTaskId.set(node.id, project?.slug ?? null);

    if (node.status === "done") continue;
    remainingByArea.set(node.area_key, (remainingByArea.get(node.area_key) ?? 0) + 1);
    if (project) {
      remainingByProject.set(project.id, (remainingByProject.get(project.id) ?? 0) + 1);
    }
  }

  // Query all milestones so pipelines can show completed phases (`Abstract ✓`) while
  // only rows with at least one `upcoming` milestone (including overdue!) remain active.
  const allMilestones = listMilestones(db);
  const pipelineGroups = new Map<string, MilestoneRecord[]>();
  const standaloneRows: RadarMilestoneRow[] = [];

  for (const ms of allMilestones) {
    // Skip milestones belonging to archived projects (aligned with listNodes & conferences.ts).
    if (ms.project_id !== null && !nodeById.has(ms.project_id)) {
      continue;
    }

    if (ms.project_id && ms.submission_id) {
      const key = `${ms.project_id}:${ms.submission_id}`;
      const list = pipelineGroups.get(key) ?? [];
      list.push(ms);
      pipelineGroups.set(key, list);
      continue;
    }

    if (ms.status !== "upcoming") continue;
    const project = ms.project_id ? (nodeById.get(ms.project_id) ?? null) : null;
    const remaining = project
      ? (remainingByProject.get(project.id) ?? 0)
      : (remainingByArea.get(ms.area_key) ?? 0);

    standaloneRows.push({
      id: `ms:${ms.id}`,
      kind: "standalone",
      area_key: ms.area_key,
      project_id: ms.project_id,
      project_slug: project?.slug ?? null,
      project_title: project?.title ?? null,
      submission_id: null,
      title: ms.venue || ms.label || ms.phase,
      pipelineSummary: ms.label || PHASE_LABEL[ms.phase] || ms.phase,
      nextDeadlineAt: ms.deadline_at,
      countdown: formatCountdown(ms.deadline_at, now),
      locked: ms.locked,
      anyLocked: ms.locked,
      primaryMilestoneId: ms.id,
      primaryPhaseLabel: PHASE_LABEL[ms.phase] ?? ms.label ?? ms.phase,
      remainingTasks: remaining,
    });
  }

  const pipelineRows: RadarMilestoneRow[] = [];
  for (const [groupKey, group] of pipelineGroups) {
    const upcoming = group
      .filter((ms) => ms.status === "upcoming")
      .sort((a, b) => a.deadline_at.localeCompare(b.deadline_at));
    const primary = upcoming[0];
    if (!primary) continue;

    const project = primary.project_id ? (nodeById.get(primary.project_id) ?? null) : null;
    const visiblePhases = group.filter((ms) => ms.status === "upcoming" || ms.status === "done");
    const anyLocked = upcoming.some((ms) => ms.locked);

    pipelineRows.push({
      id: `sub:${groupKey}`,
      kind: "pipeline",
      area_key: primary.area_key,
      project_id: primary.project_id,
      project_slug: project?.slug ?? null,
      project_title: project?.title ?? null,
      submission_id: primary.submission_id,
      title: primary.venue || project?.title || "Submission",
      pipelineSummary: formatPipelineSummary(visiblePhases, now),
      nextDeadlineAt: primary.deadline_at,
      countdown: formatCountdown(primary.deadline_at, now),
      locked: primary.locked,
      anyLocked,
      primaryMilestoneId: primary.id,
      primaryPhaseLabel: PHASE_LABEL[primary.phase] ?? primary.label ?? primary.phase,
      remainingTasks: project
        ? (remainingByProject.get(project.id) ?? 0)
        : (remainingByArea.get(primary.area_key) ?? 0),
    });
  }

  const milestones = [...pipelineRows, ...standaloneRows].sort((a, b) =>
    a.nextDeadlineAt.localeCompare(b.nextDeadlineAt),
  );

  // Build Today & Next 7d Agenda across scheduled_at, due_at, and upcoming defer_until.
  const agenda: RadarAgendaItem[] = [];
  for (const node of allNodes) {
    if (node.node_type !== "task" || node.status === "done") continue;

    const candidates: Array<{ reason: AgendaReason; at: string; ms: number }> = [];
    if (node.scheduled_at) {
      const ms = new Date(node.scheduled_at).getTime();
      if (!Number.isNaN(ms) && ms <= endOf7dMs) {
        candidates.push({ reason: "scheduled", at: node.scheduled_at, ms });
      }
    }
    if (node.due_at) {
      const ms = new Date(node.due_at).getTime();
      if (!Number.isNaN(ms) && ms <= endOf7dMs) {
        candidates.push({ reason: "due", at: node.due_at, ms });
      }
    }
    if (node.defer_until) {
      const ms = new Date(node.defer_until).getTime();
      if (!Number.isNaN(ms) && ms > nowMs && ms <= endOf7dMs) {
        candidates.push({ reason: "defer", at: node.defer_until, ms });
      }
    }

    if (candidates.length === 0) continue;
    candidates.sort((a, b) => a.ms - b.ms);
    const picked = candidates[0];
    if (!picked) continue;

    const targetDate = new Date(picked.ms);
    const bucket: AgendaBucket =
      picked.ms < nowMs ? "OVERDUE" : isSameLocalDay(targetDate, now) ? "TODAY" : "NEXT 7D";

    agenda.push({
      task: node,
      bucket,
      reason: picked.reason,
      at: picked.at,
      countdown: formatCountdown(picked.at, now),
      projectSlug: projectSlugByTaskId.get(node.id) ?? null,
    });
  }

  agenda.sort((a, b) => a.at.localeCompare(b.at));

  return {
    milestones,
    watched: listWatchedConferences(db, nowIso),
    agenda,
    lastSyncAt: getSyncMeta(db, "ccfddl_last_sync_at"),
  };
}
