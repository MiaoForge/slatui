export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Statically inlined SQL migrations so both `bun run` and `bun build --compile`
 * work without depending on loose .sql files on disk.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    sql: `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  seq_id INTEGER NOT NULL UNIQUE,
  area_key TEXT NOT NULL DEFAULT 'research',
  parent_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  node_type TEXT NOT NULL CHECK (node_type IN ('project', 'stage', 'task')),
  slug TEXT UNIQUE,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'misc',
  status TEXT NOT NULL DEFAULT 'backlog' CHECK (status IN ('backlog', 'in_progress', 'waiting', 'done')),
  priority TEXT NOT NULL DEFAULT 'med' CHECK (priority IN ('low', 'med', 'high', 'urgent')),
  privacy TEXT NOT NULL DEFAULT 'private' CHECK (privacy IN ('private', 'public')),
  external_ref TEXT,
  blocker_note TEXT,
  waiting_since TEXT,
  defer_until TEXT,
  due_at TEXT,
  scheduled_at TEXT,
  recurrence TEXT CHECK (recurrence IS NULL OR recurrence IN ('daily', 'weekly', 'monthly', 'yearly')),
  tags_json TEXT NOT NULL DEFAULT '[]',
  links_json TEXT NOT NULL DEFAULT '[]',
  sort_order REAL NOT NULL DEFAULT 0,
  started_at TEXT,
  completed_at TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nodes_area ON nodes(area_key, node_type, archived_at);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_nodes_board ON nodes(node_type, archived_at, status, sort_order);
CREATE INDEX IF NOT EXISTS idx_nodes_due ON nodes(due_at) WHERE due_at IS NOT NULL AND archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_sched ON nodes(scheduled_at) WHERE scheduled_at IS NOT NULL AND archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_defer ON nodes(defer_until) WHERE defer_until IS NOT NULL AND archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_extref ON nodes(external_ref) WHERE external_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS checklists (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_checklists_node ON checklists(node_id, sort_order);

CREATE TABLE IF NOT EXISTS node_dependencies (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  blocker_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (node_id, blocker_id),
  CHECK (node_id != blocker_id)
);

CREATE INDEX IF NOT EXISTS idx_deps_blocker ON node_dependencies(blocker_id);

CREATE TABLE IF NOT EXISTS conference_catalog (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('ccfddl', 'custom')),
  conf_key TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sub TEXT NOT NULL DEFAULT '',
  rank_ccf TEXT,
  rank_core TEXT,
  rank_thcpl TEXT,
  year INTEGER NOT NULL,
  edition_id TEXT NOT NULL,
  round_key TEXT NOT NULL DEFAULT 'main',
  round_label TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'AoE',
  abstract_at TEXT,
  deadline_at TEXT,
  rebuttal_at TEXT,
  decision_at TEXT,
  is_tbd INTEGER NOT NULL DEFAULT 0 CHECK (is_tbd IN (0, 1)),
  date_text TEXT NOT NULL DEFAULT '',
  place TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  raw_hash TEXT NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conf_key_year ON conference_catalog(conf_key, year DESC);
CREATE INDEX IF NOT EXISTS idx_conf_deadline ON conference_catalog(deadline_at) WHERE deadline_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conf_sub_rank ON conference_catalog(sub, rank_ccf);

CREATE TABLE IF NOT EXISTS conference_watches (
  conf_key TEXT PRIMARY KEY,
  notify_on_change INTEGER NOT NULL DEFAULT 1 CHECK (notify_on_change IN (0, 1)),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conference_changes (
  id TEXT PRIMARY KEY,
  conf_key TEXT NOT NULL,
  catalog_id TEXT NOT NULL REFERENCES conference_catalog(id) ON DELETE CASCADE,
  change_type TEXT NOT NULL CHECK (change_type IN (
    'NEW_EDITION', 'TBD_RESOLVED', 'DEADLINE_MOVED', 'MILESTONE_ADDED'
  )),
  summary TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
  detected_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conf_changes_unack ON conference_changes(acknowledged, detected_at DESC);

CREATE TABLE IF NOT EXISTS project_submissions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  catalog_id TEXT REFERENCES conference_catalog(id) ON DELETE SET NULL,
  venue_label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'target' CHECK (status IN (
    'target', 'submitted', 'under_review', 'accepted', 'rejected', 'withdrawn'
  )),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_submissions_project ON project_submissions(project_id, is_active);

CREATE TABLE IF NOT EXISTS milestones (
  id TEXT PRIMARY KEY,
  area_key TEXT NOT NULL DEFAULT 'research',
  project_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  submission_id TEXT REFERENCES project_submissions(id) ON DELETE CASCADE,
  venue TEXT NOT NULL DEFAULT '',
  phase TEXT NOT NULL DEFAULT 'deadline' CHECK (phase IN (
    'abstract', 'full', 'rebuttal', 'decision', 'camera_ready', 'release', 'deadline', 'custom'
  )),
  label TEXT NOT NULL DEFAULT '',
  deadline_at TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL DEFAULT 'custom' CHECK (source IN ('conference', 'custom')),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'done', 'missed', 'skipped')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_milestones_area ON milestones(area_key, status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_milestones_project ON milestones(project_id, deadline_at);
CREATE INDEX IF NOT EXISTS idx_milestones_upcoming ON milestones(status, deadline_at);

CREATE TABLE IF NOT EXISTS inbox_drafts (
  id TEXT PRIMARY KEY,
  area_key TEXT,
  source TEXT NOT NULL CHECK (source IN ('clipboard', 'pipe', 'manual')),
  route_used TEXT NOT NULL DEFAULT 'private',
  model_used TEXT NOT NULL DEFAULT '',
  parse_state TEXT NOT NULL DEFAULT 'parsed' CHECK (parse_state IN ('parsed', 'unparsed', 'failed')),
  raw_text TEXT NOT NULL,
  parsed_payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'discarded')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_inbox_pending ON inbox_drafts(status, created_at DESC);

CREATE TABLE IF NOT EXISTS activity_logs (
  id TEXT PRIMARY KEY,
  node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
  area_key TEXT,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activity_time ON activity_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_area ON activity_logs(area_key, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_logs (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('milestone', 'node_due', 'meeting', 'conf_change')),
  target_id TEXT NOT NULL,
  trigger_window TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  UNIQUE (target_type, target_id, trigger_window)
);

CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
];
