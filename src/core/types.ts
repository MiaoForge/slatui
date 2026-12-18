export type NodeType = "project" | "stage" | "task";
export type NodeCategory = "paper" | "exp" | "meet" | "misc";
export type NodeStatus = "backlog" | "in_progress" | "waiting" | "done";
export type NodePriority = "low" | "med" | "high" | "urgent";
export type PrivacyLevel = "private" | "public";
export type RecurrenceRule = "weekly";

export type NodeLinkKind = "url" | "path" | "repo" | "wandb" | "pdf";

export interface NodeLink {
  label: string;
  kind: NodeLinkKind;
  target: string;
}

export interface NodeRecord {
  id: string;
  seq_id: number;
  parent_id: string | null;
  node_type: NodeType;
  slug: string | null;
  title: string;
  notes: string;
  category: NodeCategory;
  status: NodeStatus;
  priority: NodePriority;
  privacy: PrivacyLevel;
  blocker_note: string | null;
  waiting_since: string | null;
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

export type MilestonePhase =
  | "abstract"
  | "full"
  | "rebuttal"
  | "decision"
  | "camera_ready"
  | "custom";

export type MilestoneStatus = "upcoming" | "done" | "missed" | "skipped";

export type SubmissionStatus =
  | "target"
  | "submitted"
  | "under_review"
  | "accepted"
  | "rejected"
  | "withdrawn";

export type ConferenceChangeType =
  | "NEW_EDITION"
  | "TBD_RESOLVED"
  | "DEADLINE_MOVED"
  | "MILESTONE_ADDED";

export type BoardLayoutMode = "wide" | "medium" | "narrow";
