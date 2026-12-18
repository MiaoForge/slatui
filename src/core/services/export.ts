import type { Database } from "bun:sqlite";
import { type AreaConfig, getAreaConfig, type SlatuiConfig } from "../../config/schema.ts";
import { getSchemaVersion } from "../db.ts";
import { listWatchedConferences } from "../repos/conferences.ts";
import { listMilestones } from "../repos/milestones.ts";
import { listNodes } from "../repos/nodes.ts";
import type {
  ChecklistItem,
  MilestoneRecord,
  NodeRecord,
  ProjectSubmissionRecord,
  SubmissionStatus,
  WatchedConferenceSummary,
} from "../types.ts";

export interface ExportNodeRecord extends NodeRecord {
  checklists: ChecklistItem[];
  blocker_ids: string[];
}

export interface ExportInboxDraftRecord {
  id: string;
  area_key: string | null;
  source: string;
  route_used: string;
  model_used: string;
  parse_state: string;
  raw_text: string;
  status: string;
  created_at: string;
}

export interface ExportSnapshot {
  schema_version: number;
  exported_at: string;
  area_filter: string | null;
  include_archived: boolean;
  areas: AreaConfig[];
  nodes: ExportNodeRecord[];
  milestones: MilestoneRecord[];
  submissions: ProjectSubmissionRecord[];
  watched_conferences: WatchedConferenceSummary[];
  pending_inbox_drafts: ExportInboxDraftRecord[];
}

export interface BuildExportOptions {
  areaKey?: string;
  includeArchived?: boolean;
  nowIso?: string;
}

interface RawChecklistRow {
  id: string;
  node_id: string;
  title: string;
  done: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface RawDepRow {
  node_id: string;
  blocker_id: string;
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

export function buildExportSnapshot(
  db: Database,
  config: SlatuiConfig,
  options: BuildExportOptions = {},
): ExportSnapshot {
  const exportedAt = options.nowIso ?? new Date().toISOString();
  const includeArchived = options.includeArchived ?? false;
  let areaFilter: string | null = null;
  if (options.areaKey?.trim()) {
    const raw = options.areaKey.trim();
    areaFilter = getAreaConfig(config, raw)?.key ?? raw;
  }

  const rawNodes = listNodes(db, {
    areaKey: areaFilter ?? undefined,
    includeArchived,
  });
  const nodeIds = new Set(rawNodes.map((n) => n.id));

  const checklistRows = db
    .query<RawChecklistRow, []>(
      "SELECT * FROM checklists ORDER BY node_id ASC, sort_order ASC, created_at ASC",
    )
    .all();
  const checklistsByNode = new Map<string, ChecklistItem[]>();
  for (const row of checklistRows) {
    if (!nodeIds.has(row.node_id)) continue;
    const list = checklistsByNode.get(row.node_id) ?? [];
    list.push({ ...row, done: row.done === 1 });
    checklistsByNode.set(row.node_id, list);
  }

  const depRows = db
    .query<RawDepRow, []>("SELECT node_id, blocker_id FROM node_dependencies")
    .all();
  const blockersByNode = new Map<string, string[]>();
  for (const row of depRows) {
    if (!nodeIds.has(row.node_id)) continue;
    const list = blockersByNode.get(row.node_id) ?? [];
    list.push(row.blocker_id);
    blockersByNode.set(row.node_id, list);
  }

  const nodes: ExportNodeRecord[] = rawNodes.map((node) => ({
    ...node,
    checklists: checklistsByNode.get(node.id) ?? [],
    blocker_ids: blockersByNode.get(node.id) ?? [],
  }));

  const milestones = listMilestones(db, {
    areaKey: areaFilter ?? undefined,
  }).filter((ms) => includeArchived || ms.project_id === null || nodeIds.has(ms.project_id));

  const submissions = db
    .query<RawSubmissionRow, []>("SELECT * FROM project_submissions ORDER BY created_at DESC")
    .all()
    .filter((s) => nodeIds.has(s.project_id))
    .map((s) => ({ ...s, is_active: s.is_active === 1 }));

  const pendingDrafts = db
    .query<ExportInboxDraftRecord, []>(
      `SELECT id, area_key, source, route_used, model_used, parse_state, raw_text, status, created_at
       FROM inbox_drafts
       WHERE status = 'pending'
       ORDER BY created_at DESC`,
    )
    .all()
    .filter((d) => !areaFilter || d.area_key === areaFilter);

  const areas = areaFilter ? config.areas.filter((a) => a.key === areaFilter) : config.areas;

  const allowedBoundSlugs = areaFilter
    ? new Set(
        rawNodes
          .filter((n) => n.node_type === "project")
          .map((n) => (n.slug ? `@${n.slug}` : `#${n.seq_id}`)),
      )
    : null;
  const watchedConferences = listWatchedConferences(db, exportedAt).map((item) =>
    allowedBoundSlugs
      ? {
          ...item,
          bound_project_slugs: item.bound_project_slugs.filter((slug) =>
            allowedBoundSlugs.has(slug),
          ),
        }
      : item,
  );

  return {
    schema_version: getSchemaVersion(db),
    exported_at: exportedAt,
    area_filter: areaFilter,
    include_archived: includeArchived,
    areas,
    nodes,
    milestones,
    submissions,
    watched_conferences: watchedConferences,
    pending_inbox_drafts: pendingDrafts,
  };
}

export function formatExportMarkdown(snapshot: ExportSnapshot): string {
  const lines: string[] = [
    "# slatui Export Snapshot",
    "",
    `- Schema: \`v${snapshot.schema_version}\``,
    `- Exported at: \`${snapshot.exported_at}\``,
    `- Area filter: \`${snapshot.area_filter ?? "all"}\``,
    `- Include archived: \`${snapshot.include_archived}\``,
    "",
    `## Nodes (${snapshot.nodes.length})`,
    "",
  ];

  for (const node of snapshot.nodes) {
    const slug = node.slug ? ` (@${node.slug})` : "";
    const arch = node.archived_at ? " [ARCHIVED]" : "";
    lines.push(
      `- **#${node.seq_id}** [${node.area_key}] \`${node.node_type}\` \`${node.status}\` [${node.kind}] ${node.title}${slug}${arch}`,
    );
    if (node.external_ref) lines.push(`  - ref: \`${node.external_ref}\``);
    if (node.due_at) lines.push(`  - due: \`${node.due_at}\``);
    if (node.defer_until) lines.push(`  - defer: \`${node.defer_until}\``);
    if (node.checklists.length > 0) {
      for (const item of node.checklists) {
        lines.push(`  - [${item.done ? "x" : " "}] ${item.title}`);
      }
    }
    if (node.blocker_ids.length > 0) {
      lines.push(`  - blocked_by: ${node.blocker_ids.join(", ")}`);
    }
    if (node.notes.trim()) {
      lines.push(`  - notes: ${node.notes.trim()}`);
    }
  }

  lines.push("", `## Milestones (${snapshot.milestones.length})`, "");
  for (const ms of snapshot.milestones) {
    const lock = ms.locked ? " [LOCKED]" : "";
    lines.push(
      `- [${ms.area_key}] **${ms.venue}** (${ms.label || ms.phase}) — \`${ms.deadline_at}\` \`${ms.status}\`${lock}`,
    );
  }

  lines.push("", `## Watched Conferences (${snapshot.watched_conferences.length})`, "");
  for (const w of snapshot.watched_conferences) {
    const ed = w.catalog
      ? `${w.catalog.edition_id} (${w.catalog.deadline_at ?? "TBD"})`
      : "no catalog";
    lines.push(`- **${w.watch.conf_key}**: ${ed}`);
  }

  lines.push("", `## Pending Inbox Drafts (${snapshot.pending_inbox_drafts.length})`, "");
  for (const draft of snapshot.pending_inbox_drafts) {
    lines.push(`- \`${draft.source}\` (${draft.parse_state}): ${draft.raw_text}`);
  }

  return `${lines.join("\n")}\n`;
}
