import type { Database } from "bun:sqlite";
import { getAreaConfig, type SlatuiConfig } from "../config/schema.ts";
import {
  getNodeById,
  getNodeBySeqId,
  resolveNodeRef,
  resolveProjectRef,
} from "../core/repos/nodes.ts";
import type { ReportData } from "../core/services/report.ts";
import type { MilestoneRecord, NodeRecord } from "../core/types.ts";

export function workspaceScope(
  db: Database,
  config: SlatuiConfig,
  areaKey?: string,
  cloud = false,
  rootId?: string,
) {
  const area = (key: string) =>
    (!areaKey || areaKey === key) &&
    (!cloud || getAreaConfig(config, key)?.default_privacy === "public");
  // Recheck ancestry on each tool call. Another process can move or privatize a parent.
  const node = (item: NodeRecord | null): boolean => {
    const seen = new Set<string>();
    while (item) {
      if (seen.has(item.id) || !area(item.area_key) || (cloud && item.privacy !== "public"))
        return false;
      seen.add(item.id);
      if (!item.parent_id) return !rootId || seen.has(rootId);
      item = getNodeById(db, item.parent_id);
    }
    return false;
  };
  const permitsReferences = (text: string) => {
    if (!cloud) return true;
    // CJK words and punctuation can touch a reference without whitespace.
    for (const match of text.matchAll(/(?:^|[^A-Za-z0-9_])(@[a-zA-Z0-9_-]+|#\d+)\b/g)) {
      const ref = match[1];
      if (!ref) continue;
      const target = ref.startsWith("@") ? resolveProjectRef(db, ref) : resolveNodeRef(db, ref);
      if (target && !node(target)) return false;
    }
    return true;
  };
  const milestone = (ms: MilestoneRecord) =>
    area(ms.area_key) && (ms.project_id ? node(getNodeById(db, ms.project_id)) : !rootId);
  const report = (data: ReportData): ReportData => {
    const visible = (t: { seq_id: number }) => node(getNodeBySeqId(db, t.seq_id));
    return {
      ...data,
      project_filter:
        data.project_filter && node(resolveProjectRef(db, data.project_filter))
          ? data.project_filter
          : null,
      completed: data.completed.filter(visible),
      in_progress: data.in_progress.filter(visible),
      waiting: data.waiting.filter(visible),
      upcoming_milestones: data.upcoming_milestones.filter(milestone),
    };
  };
  return {
    areaKey,
    cloud,
    area,
    node,
    milestone,
    report,
    permitsReferences,
    restricted: cloud || !!areaKey || !!rootId,
  };
}
export type WorkspaceScope = ReturnType<typeof workspaceScope>;
