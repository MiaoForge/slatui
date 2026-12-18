import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { getAreaConfig, type SlatuiConfig } from "../../config/schema.ts";
import { formatCountdown } from "../services/time.ts";
import type { ConferenceChangeType, NodePriority } from "../types.ts";

export type NotificationTargetType = "milestone" | "node_due" | "meeting" | "conf_change";
export type NotificationUrgency = "normal" | "critical";

export interface PendingNotification {
  target_type: NotificationTargetType;
  target_id: string;
  trigger_window: string;
  urgency: NotificationUrgency;
  summary: string;
  body: string;
  area_key: string | null;
}

export interface CollectPendingNotificationsOptions {
  nowIso?: string;
  targetTypes?: readonly NotificationTargetType[];
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MEETING_GRACE_MS = 5 * MINUTE_MS;

const WINDOW_RE = /^(\d+)([mhdw])$/i;

export function parseNotificationWindow(expr: string): number {
  const match = WINDOW_RE.exec(expr.trim());
  if (!match) {
    throw new Error(`Invalid notification window "${expr}". Expected e.g. 15m, 24h, 3d, 7d.`);
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Notification window must be positive: "${expr}".`);
  }
  const unit = match[2]?.toLowerCase();
  const unitMs =
    unit === "m" ? MINUTE_MS : unit === "h" ? HOUR_MS : unit === "d" ? DAY_MS : WEEK_MS;
  return amount * unitMs;
}

function sortWindowsAscending(windows: readonly string[]): Array<{ expr: string; ms: number }> {
  return windows
    .map((expr) => ({ expr: expr.trim(), ms: parseNotificationWindow(expr) }))
    .sort((a, b) => a.ms - b.ms);
}

export function hasNotificationBeenSent(
  db: Database,
  targetType: NotificationTargetType,
  targetId: string,
  triggerWindow: string,
): boolean {
  const row = db
    .query<{ id: string }, [string, string, string]>(
      `SELECT id FROM notification_logs
       WHERE target_type = ?1 AND target_id = ?2 AND trigger_window = ?3
       LIMIT 1`,
    )
    .get(targetType, targetId, triggerWindow);
  return row !== null;
}

export function recordNotificationSent(
  db: Database,
  targetType: NotificationTargetType,
  targetId: string,
  triggerWindow: string,
  sentAt: string = new Date().toISOString(),
): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO notification_logs (id, target_type, target_id, trigger_window, sent_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`,
    )
    .run(randomUUID(), targetType, targetId, triggerWindow, sentAt);
  return result.changes > 0;
}

interface MilestoneQueryRow {
  id: string;
  area_key: string;
  venue: string;
  phase: string;
  label: string;
  deadline_at: string;
  project_slug: string | null;
}

interface TaskDueQueryRow {
  id: string;
  seq_id: number;
  area_key: string;
  title: string;
  priority: NodePriority;
  due_at: string;
}

interface MeetingQueryRow {
  id: string;
  seq_id: number;
  area_key: string;
  title: string;
  scheduled_at: string;
}

interface ConfChangeQueryRow {
  id: string;
  conf_key: string;
  change_type: ConferenceChangeType;
  summary: string;
}

function areaBadge(config: SlatuiConfig, areaKey: string): string {
  return getAreaConfig(config, areaKey)?.short ?? areaKey.toUpperCase().slice(0, 4);
}

export function collectPendingNotifications(
  db: Database,
  config: SlatuiConfig,
  options: CollectPendingNotificationsOptions = {},
): PendingNotification[] {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const now = new Date(nowIso);
  const nowMs = now.getTime();
  const allowed = options.targetTypes ? new Set(options.targetTypes) : null;
  const want = (type: NotificationTargetType) => !allowed || allowed.has(type);

  const ddlWindows = sortWindowsAscending(config.notifications.ddl_windows);
  const meetingWindows = sortWindowsAscending(config.notifications.meeting_windows);
  const criticalMs = config.notifications.critical_within_hours * HOUR_MS;

  const pending: PendingNotification[] = [];

  // 1. Milestones (exclude milestones belonging to archived projects).
  if (want("milestone")) {
    const milestones = db
      .query<MilestoneQueryRow, []>(
        `SELECT m.id, m.area_key, m.venue, m.phase, m.label, m.deadline_at, n.slug AS project_slug
         FROM milestones m
         LEFT JOIN nodes n ON n.id = m.project_id
         WHERE m.status = 'upcoming'
           AND (m.project_id IS NULL OR n.archived_at IS NULL)
         ORDER BY m.deadline_at ASC`,
      )
      .all();

    for (const ms of milestones) {
      const targetMs = new Date(ms.deadline_at).getTime();
      if (Number.isNaN(targetMs)) continue;
      const remainingMs = targetMs - nowMs;

      let triggerWindow: string | null = null;
      if (remainingMs <= 0) {
        triggerWindow = "overdue";
      } else {
        triggerWindow = ddlWindows.find((w) => remainingMs <= w.ms)?.expr ?? null;
      }

      if (!triggerWindow) continue;
      if (hasNotificationBeenSent(db, "milestone", ms.id, triggerWindow)) continue;

      const urgency: NotificationUrgency =
        remainingMs <= 0 || remainingMs <= criticalMs ? "critical" : "normal";
      const cd = formatCountdown(ms.deadline_at, now).text;
      const title = [ms.venue, ms.label || ms.phase].filter(Boolean).join(" ");
      const scope = ms.project_slug ? ` (@${ms.project_slug})` : "";
      const tag = areaBadge(config, ms.area_key);

      pending.push({
        target_type: "milestone",
        target_id: ms.id,
        trigger_window: triggerWindow,
        urgency,
        summary: `[${tag}] ${remainingMs <= 0 ? "Overdue" : "Deadline"}: ${title}`,
        body: `${cd}${scope} · window: ${triggerWindow}`,
        area_key: ms.area_key,
      });
    }
  }

  // 2. Task due_at deadlines.
  if (want("node_due")) {
    const dueTasks = db
      .query<TaskDueQueryRow, []>(
        `SELECT id, seq_id, area_key, title, priority, due_at
         FROM nodes
         WHERE node_type = 'task'
           AND archived_at IS NULL
           AND status != 'done'
           AND due_at IS NOT NULL
         ORDER BY due_at ASC`,
      )
      .all();

    for (const task of dueTasks) {
      const targetMs = new Date(task.due_at).getTime();
      if (Number.isNaN(targetMs)) continue;
      const remainingMs = targetMs - nowMs;

      let triggerWindow: string | null = null;
      if (remainingMs <= 0) {
        triggerWindow = "overdue";
      } else {
        triggerWindow = ddlWindows.find((w) => remainingMs <= w.ms)?.expr ?? null;
      }

      if (!triggerWindow) continue;
      if (hasNotificationBeenSent(db, "node_due", task.id, triggerWindow)) continue;

      const urgency: NotificationUrgency =
        task.priority === "urgent" || remainingMs <= 0 || remainingMs <= criticalMs
          ? "critical"
          : "normal";
      const cd = formatCountdown(task.due_at, now).text;
      const tag = areaBadge(config, task.area_key);

      pending.push({
        target_type: "node_due",
        target_id: task.id,
        trigger_window: triggerWindow,
        urgency,
        summary: `[${tag}] #${task.seq_id} ${remainingMs <= 0 ? "Overdue" : "Due"}: ${task.title}`,
        body: `${cd} · priority: ${task.priority} · window: ${triggerWindow}`,
        area_key: task.area_key,
      });
    }
  }

  // 3. Scheduled meetings/events (allow 5m grace after start).
  if (want("meeting")) {
    const meetings = db
      .query<MeetingQueryRow, []>(
        `SELECT id, seq_id, area_key, title, scheduled_at
         FROM nodes
         WHERE node_type = 'task'
           AND archived_at IS NULL
           AND status != 'done'
           AND scheduled_at IS NOT NULL
         ORDER BY scheduled_at ASC`,
      )
      .all();

    for (const meeting of meetings) {
      const targetMs = new Date(meeting.scheduled_at).getTime();
      if (Number.isNaN(targetMs)) continue;
      const remainingMs = targetMs - nowMs;

      if (remainingMs < -MEETING_GRACE_MS) continue;
      const triggerWindow = meetingWindows.find((w) => remainingMs <= w.ms)?.expr ?? null;
      if (!triggerWindow) continue;
      if (hasNotificationBeenSent(db, "meeting", meeting.id, triggerWindow)) continue;

      const cd =
        remainingMs <= 0 ? "starting now" : `in ${formatCountdown(meeting.scheduled_at, now).text}`;
      const tag = areaBadge(config, meeting.area_key);

      pending.push({
        target_type: "meeting",
        target_id: meeting.id,
        trigger_window: triggerWindow,
        urgency: "critical",
        summary: `[${tag}] Upcoming: ${meeting.title}`,
        body: `#${meeting.seq_id} · ${cd}`,
        area_key: meeting.area_key,
      });
    }
  }

  // 4. Unacknowledged conference changes for watched series with notify_on_change = 1.
  if (want("conf_change") && config.sync.notify_on_conf_change) {
    const changes = db
      .query<ConfChangeQueryRow, []>(
        `SELECT c.id, c.conf_key, c.change_type, c.summary
         FROM conference_changes c
         JOIN conference_watches w ON w.conf_key = c.conf_key
         WHERE c.acknowledged = 0
           AND w.notify_on_change = 1
         ORDER BY c.detected_at DESC`,
      )
      .all();

    for (const change of changes) {
      if (hasNotificationBeenSent(db, "conf_change", change.id, change.change_type)) continue;
      pending.push({
        target_type: "conf_change",
        target_id: change.id,
        trigger_window: change.change_type,
        urgency: "normal",
        summary: `[CONF] ${change.conf_key}: ${change.change_type}`,
        body: change.summary,
        area_key: null,
      });
    }
  }

  return pending;
}
