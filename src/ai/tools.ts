import type { Database } from "bun:sqlite";
import { type ToolSet, tool } from "ai";
import { z } from "zod";
import {
  type CliWriteMode,
  getAreaConfig,
  resolveAreaPrivacy,
  type SlatuiConfig,
} from "../config/schema.ts";
import { listRecentActivity } from "../core/repos/activity.ts";
import { addChecklistItem } from "../core/repos/checklists.ts";
import { listCatalog, listWatchedConferences } from "../core/repos/conferences.ts";
import { beginDraftBatch } from "../core/repos/draft-batch.ts";
import {
  createInboxDraft,
  normalizeDraftTaskTimes,
  normalizeOptionalTime,
  normalizeScheduleUpdate,
} from "../core/repos/inbox.ts";
import { createMilestone, listMilestones } from "../core/repos/milestones.ts";
import {
  createNode,
  getNodeById,
  getNodeBySlug,
  getNodeDetail,
  listBoardTasks,
  listNodes,
  listProjects,
  moveNodeStatus,
  resolveNodeRef,
  resolveProjectRef,
  updateNode,
} from "../core/repos/nodes.ts";
import { buildReport } from "../core/services/report.ts";
import { formatCountdown } from "../core/services/time.ts";
import type { MilestonePhase, NodePriority, NodeStatus, RecurrenceRule } from "../core/types.ts";

import { type WorkspaceScope, workspaceScope } from "./scope.ts";
export type WriteConfirmationDecision = "yes" | "no" | "inbox";
export type WriteActionMode = "commit" | "confirm" | "inbox";

export interface WriteInterceptorOptions {
  scope?: WorkspaceScope;
  writeMode: CliWriteMode;
  isTTY: boolean;
  confirmWrite?: (summary: string) => Promise<WriteConfirmationDecision>;
  routeUsed: string;
  modelUsed: string;
  rawInput?: string;
  now?: Date;
  onWriteEffect?: (summary: string) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function shouldRequireConfirm(
  writeMode: CliWriteMode,
  isTTY: boolean,
  isLargeOrProject: boolean,
): WriteActionMode {
  if (writeMode === "inbox" || !isTTY) {
    return "inbox";
  }
  if (writeMode === "confirm") {
    return "confirm";
  }
  return isLargeOrProject ? "confirm" : "commit";
}

function normalizeAreaKey(config: SlatuiConfig, raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return config.general.default_area;
  return getAreaConfig(config, trimmed)?.key ?? trimmed;
}

function page<T>(rows: T[], input: { offset?: number; limit?: number }) {
  const start = input.offset ?? 0;
  const end = start + (input.limit ?? 25);
  return {
    total: rows.length,
    next_offset: end < rows.length ? end : null,
    items: rows.slice(start, end),
  };
}

const pageOptions = {
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(50).optional(),
};

const priorityRank = { urgent: 0, high: 1, med: 2, low: 3 };

async function decideWriteExecution(
  interceptor: WriteInterceptorOptions,
  isLargeOrProject: boolean,
  summary: string,
): Promise<"commit" | "inbox" | "cancel"> {
  const mode = shouldRequireConfirm(interceptor.writeMode, interceptor.isTTY, isLargeOrProject);
  if (mode === "commit") return "commit";
  if (mode === "inbox") return "inbox";
  if (!interceptor.confirmWrite) return "inbox";
  const decision = await interceptor.confirmWrite(summary);
  if (decision === "yes") return "commit";
  if (decision === "inbox") return "inbox";
  return "cancel";
}

export function buildReadTools(
  db: Database,
  config: SlatuiConfig,
  now: Date = new Date(),
  scope = workspaceScope(db, config),
): ToolSet {
  const nowIso = now.toISOString();

  return {
    get_workspace_overview: tool({
      description:
        "Get exact total task counts by area, project, status and priority including deferred tasks. No project containers are counted as tasks.",
      inputSchema: z.object({}),
      execute: async () => {
        const projects = listProjects(db).filter(scope.node);
        const tasks = listBoardTasks(db, { includeDeferred: true, nowIso }).filter(scope.node);
        const statusCounts: Record<NodeStatus, number> = {
          backlog: 0,
          in_progress: 0,
          waiting: 0,
          done: 0,
        };
        const areaCounts: Record<string, number> = {};
        const projectCounts = new Map<string, number>();
        const unassigned: Record<string, number> = {};
        const priorityCounts = { urgent: 0, high: 0, med: 0, low: 0 };
        for (const t of tasks) {
          statusCounts[t.status] += 1;
          priorityCounts[t.priority] += 1;
          areaCounts[t.area_key] = (areaCounts[t.area_key] ?? 0) + 1;
          if (t.project_id)
            projectCounts.set(t.project_id, (projectCounts.get(t.project_id) ?? 0) + 1);
          else unassigned[t.area_key] = (unassigned[t.area_key] ?? 0) + 1;
        }
        return {
          areas: config.areas
            .filter((a) => scope.area(a.key))
            .map((a) => ({
              key: a.key,
              label: a.label,
              default_privacy: a.default_privacy,
            })),
          total: tasks.length,
          area_counts: areaCounts,
          priority_counts: priorityCounts,
          unassigned_by_area: unassigned,
          project_count: projects.length,
          projects: projects.slice(0, 30).map((p) => ({
            seq_id: p.seq_id,
            slug: p.slug,
            title: p.title,
            area_key: p.area_key,
            privacy: p.privacy,
            task_count: projectCounts.get(p.id) ?? 0,
          })),
          status_counts: statusCounts,
        };
      },
    }),

    query_tasks: tool({
      description:
        "Find tasks by filters or a short literal keyword in titles, notes, checklists and references. Results include schedules, recurrence, blockers and checklist progress. Limit applies after filtering and sorting. Use next_offset if present.",
      inputSchema: z.object({
        area_key: z.string().optional(),
        project_ref: z.string().optional(),
        status: z.enum(["backlog", "in_progress", "waiting", "done"]).optional(),
        kind: z.string().optional(),
        include_deferred: z.boolean().optional(),
        search: z.string().optional(),
        priority: z
          .enum(["urgent", "high", "med", "low"])
          .optional()
          .describe("Exact tier. High (高优先级) excludes urgent (紧急)."),
        recurrence: z.enum(["daily", "weekly", "monthly", "yearly"]).optional(),
        has_checklist: z.boolean().optional(),
        unassigned: z.boolean().optional(),
        unfinished_only: z.boolean().optional(),
        sort: z
          .enum(["priority", "priority_due", "due", "scheduled", "newest"])
          .optional()
          .describe("Ascending time or highest priority first. Ties break by card number."),
        ...pageOptions,
      }),
      execute: async (input) => {
        let scopeNodeId: string | undefined;
        if (input.project_ref?.trim()) {
          const proj = resolveProjectRef(db, input.project_ref.trim());
          if (!proj || !scope.node(proj)) {
            return { error: `Project not found: ${input.project_ref}`, tasks: [] };
          }
          scopeNodeId = proj.id;
        }
        const areaKey = input.area_key?.trim()
          ? (getAreaConfig(config, input.area_key.trim())?.key ?? input.area_key.trim())
          : undefined;
        const rows = listBoardTasks(db, {
          areaKey,
          scopeNodeId,
          status: input.status,
          kind: input.kind,
          includeDeferred: input.include_deferred ?? false,
          nowIso,
          search: input.search,
          searchChecklist: true,
        })
          .filter(scope.node)
          .filter(
            (t) =>
              (!input.priority || input.priority === t.priority) &&
              (!input.recurrence || t.recurrence === input.recurrence) &&
              (input.has_checklist === undefined ||
                input.has_checklist === t.checklist_total > 0) &&
              (input.unassigned === undefined || input.unassigned === !t.project_id) &&
              (!input.unfinished_only || t.status !== "done"),
          );
        const sort = input.sort;
        if (sort)
          rows.sort((a, b) => {
            if (sort === "newest") return b.seq_id - a.seq_id;
            if (sort === "priority" || sort === "priority_due") {
              const diff = priorityRank[a.priority] - priorityRank[b.priority];
              if (diff) return diff;
            }
            if (sort !== "priority") {
              const field = sort === "scheduled" ? "scheduled_at" : "due_at";
              const at = a[field],
                bt = b[field];
              if ((at === null) !== (bt === null)) return at ? -1 : 1;
              if (at && bt && Date.parse(at) !== Date.parse(bt))
                return Date.parse(at) - Date.parse(bt);
            }
            return a.seq_id - b.seq_id;
          });
        const { items, ...counts } = page(rows, input);
        return {
          ...counts,
          tasks: items.map((item) => ({
            seq_id: item.seq_id,
            title: item.title,
            area_key: item.area_key,
            project: item.project_slug ? `@${item.project_slug}` : (item.project_title ?? null),
            stage: item.stage_title ?? null,
            status: item.status,
            priority: item.priority,
            kind: item.kind,
            due_at: item.due_at,
            scheduled_at: item.scheduled_at,
            recurrence: item.recurrence,
            defer_until: item.defer_until,
            external_ref: item.external_ref,
            blocker_note: item.blocker_note,
            checklist: `${item.checklist_done}/${item.checklist_total}`,
            unresolved_blockers: scope.restricted ? undefined : item.blocker_count,
          })),
        };
      },
    }),

    get_task_detail: tool({
      description:
        "Inspect full details for a single node by #seq_id, numeric id, slug, or UUID (includes checklists, blockers, links, and notes).",
      inputSchema: z.object({
        ref: z.string().min(1),
      }),
      execute: async ({ ref }) => {
        const found = resolveNodeRef(db, ref);
        if (!found || !scope.node(found)) {
          return { error: `Node not found: ${ref}` };
        }
        const detail = getNodeDetail(db, found.id);
        if (!detail) {
          return { error: `Node detail unavailable: ${ref}` };
        }
        return {
          seq_id: detail.node.seq_id,
          node_type: detail.node.node_type,
          title: detail.node.title,
          area_key: detail.node.area_key,
          slug: detail.node.slug,
          status: detail.node.status,
          priority: detail.node.priority,
          kind: detail.node.kind,
          privacy: detail.node.privacy,
          external_ref: detail.node.external_ref,
          due_at: detail.node.due_at,
          scheduled_at: detail.node.scheduled_at,
          recurrence: detail.node.recurrence,
          defer_until: detail.node.defer_until,
          blocker_note: detail.node.blocker_note,
          notes: detail.node.notes,
          tags: detail.node.tags,
          links: detail.node.links,
          ancestors: detail.ancestors.filter(scope.node).map((a) => ({
            seq_id: a.seq_id,
            type: a.node_type,
            title: a.title,
          })),
          checklists: detail.checklists.map((c) => ({
            title: c.title,
            done: c.done,
          })),
          blockers: detail.blockers.filter(scope.node).map((b) => ({
            seq_id: b.seq_id,
            title: b.title,
            status: b.status,
          })),
          dependents: detail.dependents.filter(scope.node).map((d) => ({
            seq_id: d.seq_id,
            title: d.title,
            status: d.status,
          })),
        };
      },
    }),

    query_deadlines: tool({
      description:
        "Query upcoming and overdue hard milestones and task due dates within an optional day window.",
      inputSchema: z.object({
        area_key: z.string().optional(),
        within_days: z.number().int().min(1).max(365).optional(),
        ...pageOptions,
      }),
      execute: async (input) => {
        const areaKey = input.area_key?.trim()
          ? (getAreaConfig(config, input.area_key.trim())?.key ?? input.area_key.trim())
          : undefined;
        const maxMs =
          input.within_days !== undefined ? now.getTime() + input.within_days * DAY_MS : null;
        const activeIds = new Set(listNodes(db).map((n) => n.id));

        const milestones = listMilestones(db, { areaKey, upcomingOnly: true })
          .filter(scope.milestone)
          .filter((ms) => ms.project_id === null || activeIds.has(ms.project_id))
          .filter((ms) => (maxMs === null ? true : new Date(ms.deadline_at).getTime() <= maxMs))
          .map((ms) => ({
            area_key: ms.area_key,
            venue: ms.venue || ms.phase,
            phase: ms.phase,
            deadline_at: ms.deadline_at,
            countdown: formatCountdown(ms.deadline_at, now).text,
            locked: ms.locked,
          }));

        const dueTasks = listBoardTasks(db, { areaKey, includeDeferred: true, nowIso })
          .filter(scope.node)
          .filter((t) => t.status !== "done" && t.due_at !== null)
          .filter((t) => (maxMs === null ? true : new Date(t.due_at as string).getTime() <= maxMs))
          .sort(
            (a, b) =>
              new Date(a.due_at as string).getTime() - new Date(b.due_at as string).getTime(),
          )
          .map((t) => ({
            seq_id: t.seq_id,
            title: t.title,
            area_key: t.area_key,
            status: t.status,
            priority: t.priority,
            due_at: t.due_at,
            countdown: formatCountdown(t.due_at, now).text,
          }));

        const deadlines = page(dueTasks, input);
        const events = page(milestones, input);
        return {
          milestones: events.items,
          milestone_count: events.total,
          due_tasks: deadlines.items,
          due_count: deadlines.total,
          next_offset: deadlines.next_offset ?? events.next_offset,
        };
      },
    }),

    query_conferences: tool({
      description:
        "Query watched conferences or search the synced conference catalog (ccf-ddl + custom).",
      inputSchema: z.object({
        watched_only: z.boolean().optional(),
        query: z.string().optional(),
        sub: z.string().optional(),
        rank_ccf: z.string().optional(),
      }),
      execute: async (input) => {
        if (scope.restricted) return { conferences: [] };
        if (input.watched_only) {
          const watched = listWatchedConferences(db, nowIso);
          return {
            conferences: watched.map((w) => ({
              conf_key: w.watch.conf_key,
              year: w.catalog?.year ?? null,
              round: w.catalog?.round_key ?? null,
              rank_ccf: w.catalog?.rank_ccf ?? null,
              deadline_at: w.catalog?.deadline_at ?? null,
              countdown: w.catalog?.deadline_at
                ? formatCountdown(w.catalog.deadline_at, now).text
                : "TBD",
              bound_projects: w.bound_project_slugs,
              unread_changes: w.unacknowledged_changes,
            })),
          };
        }
        const entries = listCatalog(db, {
          query: input.query,
          sub: input.sub,
          rankCcf: input.rank_ccf,
          upcomingOnly: true,
          nowIso,
          limit: 20,
        });
        return {
          conferences: entries.map((c) => ({
            id: c.id,
            conf_key: c.conf_key,
            title: c.title,
            year: c.year,
            round: c.round_key,
            sub: c.sub,
            rank_ccf: c.rank_ccf,
            deadline_at: c.deadline_at,
            countdown: c.deadline_at ? formatCountdown(c.deadline_at, now).text : "TBD",
            place: c.place,
          })),
        };
      },
    }),

    query_agenda: tool({
      description:
        "Query scheduled meetings, upcoming due tasks, and deferred tasks surfacing within the next N days.",
      inputSchema: z.object({
        days: z.number().int().min(1).max(60).optional(),
        event_type: z.enum(["scheduled", "due", "defer"]).optional(),
        ...pageOptions,
        area_key: z.string().optional(),
      }),
      execute: async (input) => {
        const days = input.days ?? 7;
        const horizonMs = now.getTime() + days * DAY_MS;
        const areaKey = input.area_key?.trim()
          ? (getAreaConfig(config, input.area_key.trim())?.key ?? input.area_key.trim())
          : undefined;
        const tasks = listBoardTasks(db, { areaKey, includeDeferred: true, nowIso })
          .filter(scope.node)
          .filter((t) => t.status !== "done");

        const items: Array<{
          seq_id: number;
          title: string;
          area_key: string;
          kind: string;
          event_type: "scheduled" | "due" | "defer";
          at: string;
          countdown: string;
        }> = [];

        for (const n of tasks) {
          for (const [event_type, at] of [
            ["scheduled", n.scheduled_at],
            ["due", n.due_at],
            ["defer", n.defer_until],
          ] as const) {
            if (!at || (input.event_type && input.event_type !== event_type)) continue;
            const when = Date.parse(at);
            if (when > horizonMs || (event_type === "defer" && when <= now.getTime())) continue;
            items.push({
              seq_id: n.seq_id,
              title: n.title,
              area_key: n.area_key,
              kind: n.kind,
              event_type,
              at,
              countdown: formatCountdown(at, now).text,
            });
          }
        }

        items.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
        return { days, ...page(items, input) };
      },
    }),

    query_activity: tool({
      description: "Query recent activity and progress summary over the last N days.",
      inputSchema: z.object({
        since_days: z.number().int().min(1).max(365),
        area_key: z.string().optional(),
        project_ref: z.string().optional(),
      }),
      execute: async (input) => {
        const sinceExpr = `${input.since_days}d`;
        if (input.project_ref && !scope.node(resolveProjectRef(db, input.project_ref)))
          return { error: "Project unavailable" };
        const report = scope.report(
          buildReport(db, config, {
            since: sinceExpr,
            areaKey: input.area_key,
            projectRef: input.project_ref,
            nowIso,
          }),
        );
        const recent = scope.restricted
          ? []
          : listRecentActivity(db, {
              areaKey: report.area_filter ?? undefined,
              sinceIso: report.since_iso,
              limit: 20,
            }).filter((entry) => entry.payload.undone !== true);

        return {
          since_iso: report.since_iso,
          completed_count: report.completed.length,
          completed: report.completed.slice(0, 15).map((t) => ({
            seq_id: t.seq_id,
            title: t.title,
            area_key: t.area_key,
            project: t.project_label,
            completed_at: t.completed_at,
          })),
          in_progress_count: report.in_progress.length,
          waiting_count: report.waiting.length,
          recent_actions: recent.slice(0, 15).map((r) => ({
            action: r.action,
            area_key: r.area_key,
            created_at: r.created_at,
          })),
        };
      },
    }),
  };
}

export function buildWriteTools(
  db: Database,
  config: SlatuiConfig,
  interceptor: WriteInterceptorOptions,
): ToolSet {
  const now = interceptor.now ?? new Date();
  let cumulativeWrites = 0;
  const scope =
    interceptor.scope ?? workspaceScope(db, config, undefined, interceptor.routeUsed === "cloud");
  const denied = { status: "error", error: "Target unavailable in the requested scope." };
  function validTarget(input: { area_key?: string; target_project_ref?: string | null }) {
    if (input.area_key && !scope.area(normalizeAreaKey(config, input.area_key))) return false;
    return input.target_project_ref
      ? scope.node(resolveProjectRef(db, input.target_project_ref))
      : scope.area(normalizeAreaKey(config, input.area_key || scope.areaKey));
  }

  return {
    propose_create_tasks: tool({
      description:
        "Create all new tasks in a single call. Only include user-provided facts. scheduled_at is an appointment, due_at a deadline. No external reminders or actions are sent.",
      inputSchema: z.object({
        tasks: z
          .array(
            z.object({
              title: z.string().min(1),
              area_key: z.string().optional(),
              target_project_ref: z.string().nullable().optional(),
              kind: z.string().optional(),
              priority: z.enum(["low", "med", "high", "urgent"]).optional(),
              status: z.enum(["backlog", "in_progress", "waiting"]).optional(),
              due_at: z.string().nullable().optional(),
              defer_until: z.string().nullable().optional(),
              scheduled_at: z.string().nullable().optional(),
              external_ref: z.string().nullable().optional(),
              blocker_note: z.string().nullable().optional(),
              recurrence: z.enum(["daily", "weekly", "monthly", "yearly"]).nullable().optional(),
              notes: z.string().optional(),
              checklist: z.array(z.string()).optional(),
            }),
          )
          .min(1)
          .max(20),
      }),
      execute: async ({ tasks }) => {
        if (!tasks.every(validTarget)) return denied;
        // Freeze relative times at the request, not the eventual Inbox acceptance.
        const normalized = tasks.map((t) => ({
          ...t,
          ...normalizeDraftTaskTimes(t, now),
        }));
        const isLarge = tasks.length >= 3 || cumulativeWrites + tasks.length >= 3;
        const summary = `Create ${tasks.length} task(s): ${tasks.map((t) => `"${t.title}"`).join(", ")}`;
        const action = await decideWriteExecution(interceptor, isLarge, summary);

        if (action === "cancel") {
          return { status: "cancelled", message: "User cancelled task creation." };
        }

        if (action === "inbox") {
          const suggestedArea = normalizeAreaKey(config, tasks[0]?.area_key || scope.areaKey);
          const payload = {
            summary,
            suggested_area: suggestedArea,
            create_project: null,
            tasks: normalized.map((t) => ({
              title: t.title,
              area_key: normalizeAreaKey(config, t.area_key || scope.areaKey),
              target_project_ref: t.target_project_ref ?? null,
              target_stage_title: null,
              kind: t.kind ?? "misc",
              priority: t.priority ?? "med",
              status: t.status ?? "backlog",
              external_ref: t.external_ref ?? null,
              due_at: t.due_at,
              scheduled_at: t.scheduled_at,
              defer_until: t.defer_until,
              recurrence: t.recurrence ?? null,
              blocker_note: t.blocker_note ?? null,
              checklist: t.checklist ?? [],
              notes: t.notes ?? "",
            })),
            milestones: [],
          };
          const draft = createInboxDraft(db, {
            area_key: suggestedArea,
            source: "manual",
            route_used: interceptor.routeUsed,
            model_used: interceptor.modelUsed,
            parse_state: "parsed",
            raw_text: interceptor.rawInput ?? summary,
            parsed_payload: payload,
          });
          interceptor.onWriteEffect?.(`Saved draft to Inbox (${draft.id.slice(0, 8)})`);
          return {
            status: "saved_to_inbox",
            draft_id: draft.id,
            task_count: tasks.length,
          };
        }

        const created = db.transaction(() => {
          const finish = tasks.length > 1 ? beginDraftBatch(db) : undefined;
          const results: Array<{
            seq_id: number;
            title: string;
            area_key: string;
            scheduled_at: string | null;
            warning?: string;
          }> = [];
          for (const t of normalized) {
            if (!validTarget(t)) throw new Error(denied.error);
            const targetProject = t.target_project_ref
              ? resolveProjectRef(db, t.target_project_ref)
              : null;
            const areaKey = targetProject
              ? targetProject.area_key
              : normalizeAreaKey(config, t.area_key || scope.areaKey);
            const parentPrivacy = targetProject
              ? getNodeById(db, targetProject.id)?.privacy
              : undefined;
            const node = createNode(db, {
              area_key: areaKey,
              parent_id: targetProject?.id ?? null,
              node_type: "task",
              title: t.title.trim(),
              notes: t.notes ?? "",
              kind: t.kind ?? "misc",
              priority: (t.priority ?? "med") as NodePriority,
              status: (t.status ?? "backlog") as NodeStatus,
              privacy: parentPrivacy ?? resolveAreaPrivacy(config, areaKey),
              external_ref: t.external_ref ?? null,
              blocker_note: t.blocker_note ?? null,
              due_at: t.due_at,
              defer_until: t.defer_until,
              scheduled_at: t.scheduled_at,
              recurrence: (t.recurrence ?? null) as RecurrenceRule | null,
            });
            for (const step of t.checklist ?? []) {
              const trimmed = step.trim();
              if (trimmed) addChecklistItem(db, node.id, trimmed);
            }
            results.push({
              seq_id: node.seq_id,
              title: node.title,
              area_key: node.area_key,
              scheduled_at: node.scheduled_at,
              warning:
                node.recurrence && !node.scheduled_at && !node.due_at
                  ? "Repeats on completion only, no scheduled reminder"
                  : undefined,
            });
          }
          finish?.();
          return results;
        })();

        cumulativeWrites += created.length;
        const effect = `Created ${created.map((c) => `#${c.seq_id} ${c.title}${c.warning ? ` (${c.warning})` : ""}`).join(", ")}`;
        interceptor.onWriteEffect?.(effect);
        return { status: "created", tasks: created };
      },
    }),

    propose_update_task: tool({
      description:
        "Only for explicit edits to an identified existing task. Never use for a new task similar to an existing one. If ambiguous, ask before proposing any edit.",
      inputSchema: z.object({
        ref: z.string().min(1),
        title: z.string().optional(),
        status: z.enum(["backlog", "in_progress", "waiting", "done"]).optional(),
        priority: z.enum(["low", "med", "high", "urgent"]).optional(),
        blocker_note: z.string().nullable().optional(),
        due_at: z.string().nullable().optional(),
        defer_until: z.string().nullable().optional(),
        scheduled_at: z.string().nullable().optional(),
        notes: z.string().optional(),
        add_checklist: z.array(z.string()).optional(),
      }),
      execute: async (input) => {
        const target = resolveNodeRef(db, input.ref);
        if (target?.node_type !== "task" || !scope.node(target)) {
          return { status: "error", error: `Task not found: ${input.ref}` };
        }
        const changes: string[] = [];
        if (input.scheduled_at !== undefined)
          changes.push(`schedule→${input.scheduled_at ?? "none"}`);
        if (input.notes !== undefined) changes.push("notes replaced");
        if (input.status) changes.push(`status→${input.status}`);
        if (input.priority) changes.push(`priority→${input.priority}`);
        if (input.due_at !== undefined) changes.push(`due→${input.due_at ?? "none"}`);
        if (input.defer_until !== undefined) changes.push(`defer→${input.defer_until ?? "none"}`);
        if (input.blocker_note !== undefined) changes.push("blocker updated");
        if (input.title) changes.push(`title→"${input.title}"`);
        if (input.add_checklist?.length) changes.push(`+${input.add_checklist.length} checklist`);

        const summary = `Update #${target.seq_id} "${target.title}": ${changes.join(", ") || "no changes"}`;
        // A model-supplied reference can be a guess. Only a card number in the
        // user's instruction authorizes an automatic overwrite in smart mode.
        const named = interceptor.rawInput?.match(/#\d+\b/g)?.includes(`#${target.seq_id}`);
        const action = await decideWriteExecution(
          interceptor,
          !named || cumulativeWrites + 1 >= 3,
          summary,
        );

        if (action === "cancel") {
          return { status: "cancelled", message: "User cancelled task update." };
        }

        if (action === "inbox") {
          const draft = createInboxDraft(db, {
            area_key: target.area_key,
            source: "manual",
            route_used: interceptor.routeUsed,
            model_used: interceptor.modelUsed,
            parse_state: "parsed",
            raw_text: summary,
            parsed_payload: {
              proposal_type: "update_task",
              ref: `#${target.seq_id}`,
              patch: {
                ...input,
                due_at:
                  input.due_at === undefined ? undefined : normalizeOptionalTime(input.due_at, now),
                defer_until:
                  input.defer_until === undefined
                    ? undefined
                    : normalizeOptionalTime(input.defer_until, now),
                scheduled_at:
                  input.scheduled_at === undefined
                    ? undefined
                    : normalizeScheduleUpdate(input.scheduled_at, now),
              },
            },
          });
          interceptor.onWriteEffect?.(`Saved update proposal to Inbox (${draft.id.slice(0, 8)})`);
          return { status: "saved_to_inbox", draft_id: draft.id };
        }

        const updated = db.transaction(() => {
          if (!scope.node(getNodeById(db, target.id))) throw new Error(denied.error);
          const finish = beginDraftBatch(db, null, target.id);
          const hasFieldPatch =
            input.title !== undefined ||
            input.priority !== undefined ||
            input.blocker_note !== undefined ||
            input.due_at !== undefined ||
            input.defer_until !== undefined ||
            input.scheduled_at !== undefined ||
            input.notes !== undefined;

          if (hasFieldPatch) {
            updateNode(db, target.id, {
              ...(input.title !== undefined ? { title: input.title.trim() } : {}),
              ...(input.priority !== undefined ? { priority: input.priority } : {}),
              ...(input.blocker_note !== undefined ? { blocker_note: input.blocker_note } : {}),
              ...(input.due_at !== undefined
                ? { due_at: normalizeOptionalTime(input.due_at, now) }
                : {}),
              ...(input.defer_until !== undefined
                ? { defer_until: normalizeOptionalTime(input.defer_until, now) }
                : {}),
              ...(input.scheduled_at !== undefined
                ? { scheduled_at: normalizeScheduleUpdate(input.scheduled_at, now) }
                : {}),
              ...(input.notes !== undefined ? { notes: input.notes } : {}),
            });
          }

          let spawnedSeqId: number | null = null;
          if (input.status && input.status !== target.status) {
            const moved = moveNodeStatus(db, target.id, input.status, {
              blocker_note: input.blocker_note,
              now: now.toISOString(),
            });
            spawnedSeqId = moved.spawnedNode?.seq_id ?? null;
          }

          for (const step of input.add_checklist ?? []) {
            const trimmed = step.trim();
            if (trimmed) addChecklistItem(db, target.id, trimmed);
          }

          finish();
          return {
            node: getNodeById(db, target.id) ?? target,
            spawnedSeqId,
          };
        })();

        cumulativeWrites += 1;
        interceptor.onWriteEffect?.(
          `Updated #${updated.node.seq_id} (${changes.join(", ") || "ok"})`,
        );
        return {
          status: "updated",
          seq_id: updated.node.seq_id,
          node_status: updated.node.status,
          spawned_seq_id: updated.spawnedSeqId,
        };
      },
    }),

    propose_create_milestone: tool({
      description: "Create a hard deadline or milestone (attached to a project or an area).",
      inputSchema: z.object({
        area_key: z.string().optional(),
        target_project_ref: z.string().nullable().optional(),
        venue: z.string().min(1),
        phase: z
          .enum([
            "abstract",
            "full",
            "rebuttal",
            "decision",
            "camera_ready",
            "release",
            "deadline",
            "custom",
          ])
          .default("deadline"),
        deadline_at: z.string().min(1),
        timezone: z.string().optional(),
      }),
      execute: async (input) => {
        if (!validTarget(input)) return denied;
        const deadlineIso = normalizeOptionalTime(input.deadline_at, now);
        if (!deadlineIso) {
          return { status: "error", error: `Invalid deadline_at: ${input.deadline_at}` };
        }
        const targetProject = input.target_project_ref
          ? resolveProjectRef(db, input.target_project_ref)
          : null;
        const areaKey = targetProject
          ? targetProject.area_key
          : normalizeAreaKey(config, input.area_key || scope.areaKey);

        const summary = `Create milestone "${input.venue}" (${input.phase}) due ${deadlineIso} [${areaKey}]`;
        const isLarge = cumulativeWrites + 1 >= 3;
        const action = await decideWriteExecution(interceptor, isLarge, summary);

        if (action === "cancel") {
          return { status: "cancelled", message: "User cancelled milestone creation." };
        }

        if (action === "inbox") {
          const payload = {
            summary,
            suggested_area: areaKey,
            create_project: null,
            tasks: [],
            milestones: [
              {
                venue: input.venue,
                area_key: areaKey,
                target_project_ref: input.target_project_ref ?? null,
                phase: input.phase,
                deadline_at: deadlineIso,
                timezone: input.timezone ?? "local",
              },
            ],
          };
          const draft = createInboxDraft(db, {
            area_key: areaKey,
            source: "manual",
            route_used: interceptor.routeUsed,
            model_used: interceptor.modelUsed,
            parse_state: "parsed",
            raw_text: interceptor.rawInput ?? summary,
            parsed_payload: payload,
          });
          interceptor.onWriteEffect?.(`Saved milestone draft to Inbox (${draft.id.slice(0, 8)})`);
          return { status: "saved_to_inbox", draft_id: draft.id };
        }

        if (!validTarget(input)) return denied;
        const ms = createMilestone(db, {
          area_key: areaKey,
          project_id: targetProject?.id ?? null,
          venue: input.venue.trim(),
          phase: input.phase as MilestonePhase,
          deadline_at: deadlineIso,
          timezone: input.timezone ?? "local",
          source: "custom",
        });
        cumulativeWrites += 1;
        interceptor.onWriteEffect?.(`Created milestone "${ms.venue}" (${ms.area_key})`);
        return { status: "created", milestone_id: ms.id, deadline_at: ms.deadline_at };
      },
    }),

    propose_create_project: tool({
      description:
        "Create a new project container under an area. Always requires confirmation (or saves to Inbox in non-TTY/inbox mode).",
      inputSchema: z.object({
        slug: z.string().min(1),
        title: z.string().min(1),
        area_key: z.string().optional(),
        notes: z.string().optional(),
      }),
      execute: async (input) => {
        const slug = input.slug.trim().toLowerCase();
        const areaKey = normalizeAreaKey(config, input.area_key || scope.areaKey);
        const existing = getNodeBySlug(db, slug);
        if (!scope.area(areaKey) || (existing && !scope.node(existing))) return denied;
        if (existing?.node_type === "project") {
          return {
            status: "already_exists",
            seq_id: existing.seq_id,
            slug: existing.slug,
            title: existing.title,
          };
        }

        const summary = `Create project @${slug} "${input.title}" [${areaKey}]`;
        const action = await decideWriteExecution(interceptor, true, summary);

        if (action === "cancel") {
          return { status: "cancelled", message: "User cancelled project creation." };
        }

        if (action === "inbox") {
          const payload = {
            summary,
            suggested_area: areaKey,
            create_project: {
              slug,
              title: input.title.trim(),
              area_key: areaKey,
            },
            tasks: [],
            milestones: [],
          };
          const draft = createInboxDraft(db, {
            area_key: areaKey,
            source: "manual",
            route_used: interceptor.routeUsed,
            model_used: interceptor.modelUsed,
            parse_state: "parsed",
            raw_text: interceptor.rawInput ?? summary,
            parsed_payload: payload,
          });
          interceptor.onWriteEffect?.(`Saved project draft to Inbox (${draft.id.slice(0, 8)})`);
          return { status: "saved_to_inbox", draft_id: draft.id };
        }

        const project = db.transaction(() =>
          createNode(db, {
            area_key: areaKey,
            node_type: "project",
            slug,
            title: input.title.trim(),
            notes: input.notes ?? "",
            privacy: resolveAreaPrivacy(config, areaKey),
          }),
        )();

        cumulativeWrites += 1;
        interceptor.onWriteEffect?.(`Created project @${project.slug} (#${project.seq_id})`);
        return { status: "created", seq_id: project.seq_id, slug: project.slug };
      },
    }),
  };
}
