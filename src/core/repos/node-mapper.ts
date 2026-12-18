import type {
  NodeLink,
  NodePriority,
  NodeRecord,
  NodeStatus,
  NodeType,
  PrivacyLevel,
  RecurrenceRule,
} from "../types.ts";

export interface NodeRow {
  id: string;
  seq_id: number;
  area_key: string;
  parent_id: string | null;
  node_type: NodeType;
  slug: string | null;
  title: string;
  notes: string;
  kind: string;
  status: NodeStatus;
  priority: NodePriority;
  privacy: PrivacyLevel;
  external_ref: string | null;
  blocker_note: string | null;
  waiting_since: string | null;
  defer_until: string | null;
  due_at: string | null;
  scheduled_at: string | null;
  recurrence: RecurrenceRule | null;
  tags_json: string;
  links_json: string;
  sort_order: number;
  started_at: string | null;
  completed_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function mapNodeRow(row: NodeRow): NodeRecord {
  return {
    id: row.id,
    seq_id: row.seq_id,
    area_key: row.area_key,
    parent_id: row.parent_id,
    node_type: row.node_type,
    slug: row.slug,
    title: row.title,
    notes: row.notes,
    kind: row.kind,
    status: row.status,
    priority: row.priority,
    privacy: row.privacy,
    external_ref: row.external_ref,
    blocker_note: row.blocker_note,
    waiting_since: row.waiting_since,
    defer_until: row.defer_until,
    due_at: row.due_at,
    scheduled_at: row.scheduled_at,
    recurrence: row.recurrence,
    tags: parseJsonArray<string>(row.tags_json),
    links: parseJsonArray<NodeLink>(row.links_json),
    sort_order: row.sort_order,
    started_at: row.started_at,
    completed_at: row.completed_at,
    archived_at: row.archived_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
