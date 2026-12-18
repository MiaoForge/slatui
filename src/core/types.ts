export type NodeType = "project" | "stage" | "task";
export type NodeStatus = "backlog" | "in_progress" | "waiting" | "done";
export type NodePriority = "low" | "med" | "high" | "urgent";
export type PrivacyLevel = "private" | "public";
export type RecurrenceRule = "daily" | "weekly" | "monthly" | "yearly";

export type NodeLinkKind = "url" | "path" | "repo" | "pr" | "issue" | "doc" | "wandb" | "pdf";

export interface NodeLink {
  label: string;
  kind: NodeLinkKind;
  target: string;
}

export interface NodeRecord {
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
  tags: string[];
  links: NodeLink[];
  sort_order: number;
  started_at: string | null;
  completed_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChecklistItem {
  id: string;
  node_id: string;
  title: string;
  done: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface ChecklistProgress {
  done: number;
  total: number;
}

export interface BoardTaskItem extends NodeRecord {
  project_id: string | null;
  project_slug: string | null;
  project_title: string | null;
  stage_id: string | null;
  stage_title: string | null;
  checklist_done: number;
  checklist_total: number;
  blocker_count: number;
}

export interface NodeDetail {
  node: NodeRecord;
  ancestors: NodeRecord[];
  checklists: ChecklistItem[];
  checklist_progress: ChecklistProgress;
  blockers: NodeRecord[];
  dependents: NodeRecord[];
  unresolved_blocker_count: number;
}

export interface ActivityLogRecord {
  id: string;
  node_id: string | null;
  area_key: string | null;
  action: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface UpcomingDeadlineSummary {
  source: "milestone" | "node_due";
  area_key: string;
  label: string;
  deadline_at: string;
  node_id: string | null;
  project_id: string | null;
  remaining_tasks: number;
}

export type MilestonePhase =
  | "abstract"
  | "full"
  | "rebuttal"
  | "decision"
  | "camera_ready"
  | "release"
  | "deadline"
  | "custom";

export type MilestoneStatus = "upcoming" | "done" | "missed" | "skipped";

export type SubmissionStatus =
  "target" | "submitted" | "under_review" | "accepted" | "rejected" | "withdrawn";

export type ConferenceChangeType =
  "NEW_EDITION" | "TBD_RESOLVED" | "DEADLINE_MOVED" | "MILESTONE_ADDED";

export type InboxParseState = "parsed" | "unparsed" | "failed";

export type BoardGroupMode = "area" | "status";
export type BoardLayoutMode = "wide" | "medium" | "narrow";
