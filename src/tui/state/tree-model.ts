import type { Database } from "bun:sqlite";
import type { AreaConfig, SlatuiConfig } from "../../config/schema.ts";
import { listMilestones } from "../../core/repos/milestones.ts";
import { listNodes } from "../../core/repos/nodes.ts";
import type {
  MilestoneRecord,
  NodeRecord,
  ProjectSubmissionRecord,
  SubmissionStatus,
} from "../../core/types.ts";

export type TreeItemKind = "area" | "project" | "stage" | "task";

export interface TreeStats {
  done: number;
  total: number;
  wip: number;
  waiting: number;
  deferred: number;
}

export interface TreeItem {
  id: string;
  kind: TreeItemKind;
  depth: number;
  parentId: string | null;
  areaKey: string;
  label: string;
  areaConfig?: AreaConfig;
  node?: NodeRecord;
  stats: TreeStats;
  children: TreeItem[];
  projectCount?: number;
  activeSubmission?: ProjectSubmissionRecord | null;
  submissions?: ProjectSubmissionRecord[];
  milestones?: MilestoneRecord[];
  nextMilestone?: MilestoneRecord | null;
}

export interface TreeRow {
  id: string;
  item: TreeItem;
  hasChildren: boolean;
  isExpanded: boolean;
}

export interface BuildTreeOptions {
  nowIso?: string;
}

interface RawSubmissionRow {
  id: string;
  project_id: string;
  catalog_id: string | null;
  venue_label: string;
  status: SubmissionStatus;
  is_active: number;
  note: string;
  created_at: string;
  updated_at: string;
}

function emptyStats(): TreeStats {
  return { done: 0, total: 0, wip: 0, waiting: 0, deferred: 0 };
}

function addStats(target: TreeStats, source: TreeStats): void {
  target.done += source.done;
  target.total += source.total;
  target.wip += source.wip;
  target.waiting += source.waiting;
  target.deferred += source.deferred;
}

export function buildMiniProgressBar(done: number, total: number, barWidth = 6): string {
  if (total <= 0) {
    return "░".repeat(barWidth);
  }
  const filled = Math.round((done / total) * barWidth);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, barWidth - filled))}`;
}

function computeTaskStats(node: NodeRecord, nowIso: string): TreeStats {
  const isDone = node.status === "done";
  const isDeferred = !isDone && node.defer_until !== null && node.defer_until > nowIso;
  return {
    done: isDone ? 1 : 0,
    total: 1,
    wip: node.status === "in_progress" ? 1 : 0,
    waiting: node.status === "waiting" ? 1 : 0,
    deferred: isDeferred ? 1 : 0,
  };
}

function earliestMilestone(milestones: readonly MilestoneRecord[]): MilestoneRecord | null {
  let best: MilestoneRecord | null = null;
  for (const ms of milestones) {
    if (ms.status !== "upcoming") continue;
    if (!best || ms.deadline_at.localeCompare(best.deadline_at) < 0) {
      best = ms;
    }
  }
  return best;
}

export function buildTreeModel(
  db: Database,
  config: SlatuiConfig,
  options: BuildTreeOptions = {},
): TreeItem[] {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nodes = listNodes(db);
  const upcomingMilestones = listMilestones(db, { upcomingOnly: true });

  const subRows = db
    .query<RawSubmissionRow, []>(
      "SELECT * FROM project_submissions ORDER BY is_active DESC, created_at DESC",
    )
    .all();
  const subsByProject = new Map<string, ProjectSubmissionRecord[]>();
  for (const row of subRows) {
    const rec: ProjectSubmissionRecord = {
      ...row,
      is_active: row.is_active === 1,
    };
    const list = subsByProject.get(row.project_id) ?? [];
    list.push(rec);
    subsByProject.set(row.project_id, list);
  }

  const activeNodeIds = new Set(nodes.map((node) => node.id));
  const milestonesByProject = new Map<string, MilestoneRecord[]>();
  const milestonesByArea = new Map<string, MilestoneRecord[]>();
  for (const ms of upcomingMilestones) {
    // Skip milestones belonging to archived projects (aligned with listNodes & conferences.ts).
    if (ms.project_id !== null && !activeNodeIds.has(ms.project_id)) {
      continue;
    }

    const areaList = milestonesByArea.get(ms.area_key) ?? [];
    areaList.push(ms);
    milestonesByArea.set(ms.area_key, areaList);

    if (ms.project_id) {
      const projList = milestonesByProject.get(ms.project_id) ?? [];
      projList.push(ms);
      milestonesByProject.set(ms.project_id, projList);
    }
  }

  // Group children by parent_id for fast recursive assembly.
  const childrenByParent = new Map<string | null, NodeRecord[]>();
  for (const node of nodes) {
    const key = node.parent_id;
    const list = childrenByParent.get(key) ?? [];
    list.push(node);
    childrenByParent.set(key, list);
  }

  const nodeSort = (a: NodeRecord, b: NodeRecord): number => {
    const typeRank = (t: NodeRecord["node_type"]) => (t === "project" ? 0 : t === "stage" ? 1 : 2);
    const diff = typeRank(a.node_type) - typeRank(b.node_type);
    if (diff !== 0) return diff;
    if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
    return a.seq_id - b.seq_id;
  };

  function buildNodeItem(node: NodeRecord, depth: number, parentId: string): TreeItem {
    if (node.node_type === "task") {
      return {
        id: node.id,
        kind: "task",
        depth,
        parentId,
        areaKey: node.area_key,
        label: node.title,
        node,
        stats: computeTaskStats(node, nowIso),
        children: [],
      };
    }

    const childNodes = [...(childrenByParent.get(node.id) ?? [])].sort(nodeSort);
    const childItems = childNodes.map((child) => buildNodeItem(child, depth + 1, node.id));
    const stats = emptyStats();
    for (const child of childItems) {
      addStats(stats, child.stats);
    }

    if (node.node_type === "project") {
      const submissions = subsByProject.get(node.id) ?? [];
      const activeSubmission = submissions.find((s) => s.is_active) ?? null;
      const projMilestones = milestonesByProject.get(node.id) ?? [];
      return {
        id: node.id,
        kind: "project",
        depth,
        parentId,
        areaKey: node.area_key,
        label: node.title,
        node,
        stats,
        children: childItems,
        activeSubmission,
        submissions,
        milestones: projMilestones,
        nextMilestone: earliestMilestone(projMilestones),
      };
    }

    return {
      id: node.id,
      kind: "stage",
      depth,
      parentId,
      areaKey: node.area_key,
      label: node.title,
      node,
      stats,
      children: childItems,
    };
  }

  // Ensure nodes referencing an unconfigured area_key are still surfaced.
  const knownAreaKeys = new Set(config.areas.map((a) => a.key));
  const extraAreas: AreaConfig[] = [];
  const seenExtra = new Set<string>();
  for (const node of nodes) {
    if (!knownAreaKeys.has(node.area_key) && !seenExtra.has(node.area_key)) {
      seenExtra.add(node.area_key);
      extraAreas.push({
        key: node.area_key,
        label: node.area_key,
        short: node.area_key.toUpperCase().slice(0, 4),
        color: "#7f849c",
        default_privacy: "private",
      });
    }
  }

  const allAreas = [...config.areas, ...extraAreas];
  const rootNodes = childrenByParent.get(null) ?? [];

  return allAreas.map((area) => {
    const areaId = `area:${area.key}`;
    const directNodes = rootNodes.filter((n) => n.area_key === area.key).sort(nodeSort);
    const childItems = directNodes.map((node) => buildNodeItem(node, 1, areaId));
    const stats = emptyStats();
    let projectCount = 0;

    for (const child of childItems) {
      addStats(stats, child.stats);
      if (child.kind === "project") {
        projectCount += 1;
      }
    }

    const areaMilestones = milestonesByArea.get(area.key) ?? [];

    return {
      id: areaId,
      kind: "area",
      depth: 0,
      parentId: null,
      areaKey: area.key,
      label: area.label,
      areaConfig: area,
      stats,
      children: childItems,
      projectCount,
      milestones: areaMilestones,
      nextMilestone: earliestMilestone(areaMilestones),
    };
  });
}

export function flattenTree(
  roots: readonly TreeItem[],
  collapsedIds: ReadonlySet<string>,
): TreeRow[] {
  const rows: TreeRow[] = [];

  function walk(item: TreeItem): void {
    const hasChildren = item.children.length > 0;
    const isExpanded = hasChildren && !collapsedIds.has(item.id);
    rows.push({ id: item.id, item, hasChildren, isExpanded });
    if (isExpanded) {
      for (const child of item.children) {
        walk(child);
      }
    }
  }

  for (const root of roots) {
    walk(root);
  }
  return rows;
}

export type TreeNavAction =
  | { action: "collapse"; id: string }
  | { action: "expand"; id: string }
  | { action: "focus"; index: number }
  | null;

export function getTreeLeftAction(rows: readonly TreeRow[], selectedIndex: number): TreeNavAction {
  const row = rows[selectedIndex];
  if (!row) return null;

  if (row.hasChildren && row.isExpanded) {
    return { action: "collapse", id: row.id };
  }

  if (row.item.parentId) {
    const parentIdx = rows.findIndex((candidate) => candidate.id === row.item.parentId);
    if (parentIdx >= 0) {
      return { action: "focus", index: parentIdx };
    }
  }
  return null;
}

export function getTreeRightAction(rows: readonly TreeRow[], selectedIndex: number): TreeNavAction {
  const row = rows[selectedIndex];
  if (!row?.hasChildren) return null;

  if (!row.isExpanded) {
    return { action: "expand", id: row.id };
  }

  if (selectedIndex + 1 < rows.length) {
    return { action: "focus", index: selectedIndex + 1 };
  }
  return null;
}
