import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { getAreaConfig, resolveAreaPrivacy, type SlatuiConfig } from "../../config/schema.ts";
import {
  type DecomposeDraft,
  DecomposeDraftSchema,
  normalizeDraftChecklistItem,
  UpdateTaskProposalSchema,
} from "../schemas/draft.ts";
import { formatLocalDateTime, parseConferenceDeadline, parseTimeInput } from "../services/time.ts";
import type { InboxParseState, MilestoneRecord, NodeRecord } from "../types.ts";
import { addChecklistItem } from "./checklists.ts";
import { beginDraftBatch } from "./draft-batch.ts";
import { addDependency, DependencyCycleError } from "./deps.ts";
import { createMilestone } from "./milestones.ts";
import {
  createNode,
  getNodeById,
  getNodeBySlug,
  listNodes,
  moveNodeStatus,
  resolveNodeRef,
  resolveProjectRef,
  updateNode,
} from "./nodes.ts";

export type InboxSource = "clipboard" | "pipe" | "manual";
export type InboxStatus = "pending" | "accepted" | "discarded";

export interface InboxDraftRecord {
  id: string;
  area_key: string | null;
  source: InboxSource;
  route_used: string;
  model_used: string;
  parse_state: InboxParseState;
  raw_text: string;
  parsed_payload: Record<string, unknown>;
  status: InboxStatus;
  created_at: string;
  resolved_at: string | null;
}

interface InboxDraftRow {
  id: string;
  area_key: string | null;
  source: InboxSource;
  route_used: string;
  model_used: string;
  parse_state: InboxParseState;
  raw_text: string;
  parsed_payload_json: string;
  status: InboxStatus;
  created_at: string;
  resolved_at: string | null;
}

export interface CreateInboxDraftInput {
  area_key?: string | null;
  source: InboxSource;
  route_used?: string;
  model_used?: string;
  parse_state?: InboxParseState;
  raw_text: string;
  parsed_payload?: Record<string, unknown>;
}

export interface UpdateInboxDraftPatch {
  area_key?: string | null;
  route_used?: string;
  model_used?: string;
  parse_state?: InboxParseState;
  parsed_payload?: Record<string, unknown>;
}

export interface ListInboxDraftsOptions {
  status?: InboxStatus;
  areaKey?: string;
  parseState?: InboxParseState;
  limit?: number;
}

export interface ApplyDecomposeDraftOptions {
  areaKeyOverride?: string;
  projectRefOverride?: string;
  expectedDraft?: InboxDraftRecord;
  actor?: string;
  now?: Date;
}

export interface ApplyDecomposeDraftResult {
  project: NodeRecord | null;
  tasks: NodeRecord[];
  milestones: MilestoneRecord[];
  checklistCount: number;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function mapDraftRow(row: InboxDraftRow): InboxDraftRecord {
  return {
    id: row.id,
    area_key: row.area_key,
    source: row.source,
    route_used: row.route_used,
    model_used: row.model_used,
    parse_state: row.parse_state,
    raw_text: row.raw_text,
    parsed_payload: parseJsonObject(row.parsed_payload_json),
    status: row.status,
    created_at: row.created_at,
    resolved_at: row.resolved_at,
  };
}

export function normalizeOptionalTime(raw: string | null | undefined, now: Date): string | null {
  if (!raw?.trim()) return null;
  try {
    return parseTimeInput(raw, now);
  } catch (error) {
    const parsed = parseConferenceDeadline(raw, "AoE");
    if (!parsed) throw error;
    return parsed;
  }
}

function dayOnly(raw: string | null | undefined): boolean {
  return /^(?:today|tomorrow|tmr|\d{4}-\d{2}-\d{2})$/i.test(raw?.trim() ?? "");
}

// A day alone is a valid deadline, but converting it into an appointment
// creates a fictitious 23:59:59 event and may trigger a late notification.
export function normalizeDraftTaskTimes(
  task: {
    due_at?: string | null;
    scheduled_at?: string | null;
    defer_until?: string | null;
    notes?: string;
  },
  now: Date,
) {
  let scheduled = normalizeOptionalTime(task.scheduled_at, now);
  let notes = task.notes ?? "";
  if (scheduled && dayOnly(task.scheduled_at)) {
    const day = formatLocalDateTime(scheduled).slice(0, 10);
    if (!notes.includes(day)) notes = [notes, day].filter(Boolean).join("\n");
    scheduled = null;
  }
  return {
    notes,
    scheduled_at: scheduled,
    due_at: normalizeOptionalTime(task.due_at, now),
    defer_until: normalizeOptionalTime(task.defer_until, now),
  };
}

export function normalizeScheduleUpdate(raw: string | null, now: Date): string | null {
  if (dayOnly(raw)) throw new Error("Specify a time before changing an existing appointment.");
  return normalizeOptionalTime(raw, now);
}

function normalizeAreaKey(config: SlatuiConfig, raw: string | null | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return config.general.default_area;
  return getAreaConfig(config, trimmed)?.key ?? trimmed;
}

export function createInboxDraft(db: Database, input: CreateInboxDraftInput): InboxDraftRecord {
  const id = randomUUID();
  const now = new Date().toISOString();
  const routeUsed = input.route_used ?? "private";
  const modelUsed = input.model_used ?? "";
  const parseState = input.parse_state ?? "parsed";
  const payload = input.parsed_payload ?? {};

  db.query(
    `INSERT INTO inbox_drafts (
      id, area_key, source, route_used, model_used, parse_state,
      raw_text, parsed_payload_json, status, created_at, resolved_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9, NULL)`,
  ).run(
    id,
    input.area_key ?? null,
    input.source,
    routeUsed,
    modelUsed,
    parseState,
    input.raw_text,
    JSON.stringify(payload),
    now,
  );

  const created = getInboxDraftById(db, id);
  if (!created) {
    throw new Error("Failed to read back created inbox draft.");
  }
  return created;
}

export function getInboxDraftById(db: Database, id: string): InboxDraftRecord | null {
  const row = db.query<InboxDraftRow, [string]>("SELECT * FROM inbox_drafts WHERE id = ?1").get(id);
  return row ? mapDraftRow(row) : null;
}

export function listInboxDrafts(
  db: Database,
  options: ListInboxDraftsOptions = {},
): InboxDraftRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.areaKey) {
    clauses.push("area_key = ?");
    params.push(options.areaKey);
  }
  if (options.parseState) {
    clauses.push("parse_state = ?");
    params.push(options.parseState);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = options.limit ?? 100;
  params.push(limit);

  const rows = db
    .query<InboxDraftRow, Array<string | number>>(
      `SELECT * FROM inbox_drafts ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...params);
  return rows.map(mapDraftRow);
}

export function updateInboxDraft(
  db: Database,
  id: string,
  patch: UpdateInboxDraftPatch,
): InboxDraftRecord {
  const existing = getInboxDraftById(db, id);
  if (!existing) {
    throw new Error(`Inbox draft not found: ${id}`);
  }

  const nextArea = patch.area_key !== undefined ? patch.area_key : existing.area_key;
  const nextRoute = patch.route_used ?? existing.route_used;
  const nextModel = patch.model_used ?? existing.model_used;
  const nextParseState = patch.parse_state ?? existing.parse_state;
  const nextPayload = patch.parsed_payload ?? existing.parsed_payload;

  db.query(
    `UPDATE inbox_drafts
     SET area_key = ?1, route_used = ?2, model_used = ?3, parse_state = ?4, parsed_payload_json = ?5
     WHERE id = ?6`,
  ).run(nextArea, nextRoute, nextModel, nextParseState, JSON.stringify(nextPayload), id);

  const updated = getInboxDraftById(db, id);
  if (!updated) {
    throw new Error("Failed to read back updated inbox draft.");
  }
  return updated;
}

export function discardInboxDraft(db: Database, id: string): InboxDraftRecord {
  const existing = getInboxDraftById(db, id);
  if (!existing) {
    throw new Error(`Inbox draft not found: ${id}`);
  }
  if (existing.status !== "pending") {
    throw new Error(`Inbox draft ${id} is already ${existing.status}.`);
  }

  const now = new Date().toISOString();
  db.query("UPDATE inbox_drafts SET status = 'discarded', resolved_at = ?1 WHERE id = ?2").run(
    now,
    id,
  );

  const updated = getInboxDraftById(db, id);
  if (!updated) {
    throw new Error("Failed to read back discarded inbox draft.");
  }
  return updated;
}

export function applyDecomposeDraft(
  db: Database,
  draftPayload: DecomposeDraft,
  config: SlatuiConfig,
  opts: ApplyDecomposeDraftOptions = {},
): ApplyDecomposeDraftResult {
  return db.transaction(() => {
    const finish = beginDraftBatch(db);
    const result = applyItems(db, draftPayload, config, opts);
    finish();
    return result;
  })();
}
function applyItems(
  db: Database,
  draftPayload: DecomposeDraft,
  config: SlatuiConfig,
  opts: ApplyDecomposeDraftOptions,
): ApplyDecomposeDraftResult {
  const draft = DecomposeDraftSchema.parse(draftPayload);
  const now = opts.now ?? new Date();

  const tx = db.transaction(() => {
    let createdOrReusedProject: NodeRecord | null = null;
    const overrideProject = opts.projectRefOverride
      ? resolveProjectRef(db, opts.projectRefOverride)
      : null;
    if (opts.projectRefOverride && !overrideProject) {
      throw new Error(`Project not found: ${opts.projectRefOverride}`);
    }

    if (draft.create_project && !overrideProject) {
      const slug = draft.create_project.slug.trim().toLowerCase();
      const existing = getNodeBySlug(db, slug);
      if (existing?.node_type === "project") {
        createdOrReusedProject = existing;
      } else {
        const projArea = normalizeAreaKey(
          config,
          opts.areaKeyOverride ?? draft.create_project.area_key,
        );
        createdOrReusedProject = createNode(db, {
          area_key: projArea,
          node_type: "project",
          slug,
          title: draft.create_project.title,
          privacy: resolveAreaPrivacy(config, projArea),
        });
      }
    }

    const stageCache = new Map<string, NodeRecord>();
    const tasks: NodeRecord[] = [];
    const createdByTitle = new Map<string, NodeRecord>();
    const pendingDeps: Array<{ task: NodeRecord; refs: string[] }> = [];
    const milestones: MilestoneRecord[] = [];
    let checklistCount = 0;

    for (const taskDraft of draft.tasks) {
      let targetProject: NodeRecord | null = overrideProject;
      if (!targetProject && taskDraft.target_project_ref) {
        const resolved = resolveProjectRef(db, taskDraft.target_project_ref);
        if (!resolved) throw new Error(`Project not found: ${taskDraft.target_project_ref}`);
        targetProject = resolved;
      }
      if (!targetProject && createdOrReusedProject) {
        targetProject = createdOrReusedProject;
      }

      const areaKey = targetProject
        ? targetProject.area_key
        : normalizeAreaKey(config, opts.areaKeyOverride ?? taskDraft.area_key);

      if (!targetProject && taskDraft.target_stage_title?.trim())
        throw new Error("A stage requires a project.");
      let parentId: string | null = targetProject?.id ?? null;

      if (targetProject && taskDraft.target_stage_title?.trim()) {
        const stageTitle = taskDraft.target_stage_title.trim();
        const cacheKey = `${targetProject.id}:${stageTitle.toLowerCase()}`;
        let stage = stageCache.get(cacheKey);
        if (!stage) {
          const existingStages = listNodes(db, {
            parentId: targetProject.id,
            nodeType: "stage",
          });
          stage = existingStages.find((s) => s.title.toLowerCase() === stageTitle.toLowerCase());
        }
        if (!stage) {
          stage = createNode(db, {
            area_key: targetProject.area_key,
            parent_id: targetProject.id,
            node_type: "stage",
            title: stageTitle,
            privacy: targetProject.privacy,
          });
        }
        stageCache.set(cacheKey, stage);
        parentId = stage.id;
      }

      const parentPrivacy = parentId ? getNodeById(db, parentId)?.privacy : undefined;
      const createdTask = createNode(db, {
        area_key: areaKey,
        parent_id: parentId,
        node_type: "task",
        title: taskDraft.title,
        ...normalizeDraftTaskTimes(taskDraft, now),
        kind: taskDraft.kind || "misc",
        status: taskDraft.status,
        priority: taskDraft.priority,
        privacy: parentPrivacy ?? resolveAreaPrivacy(config, areaKey),
        external_ref: taskDraft.external_ref,
        blocker_note: taskDraft.blocker_note,
        recurrence: taskDraft.recurrence,
      });

      for (const rawItem of taskDraft.checklist) {
        const item = normalizeDraftChecklistItem(rawItem);
        if (!item.title) continue;
        addChecklistItem(db, createdTask.id, item.title, item.done);
        checklistCount += 1;
      }

      const normTitle = createdTask.title.trim().toLowerCase();
      if (normTitle && !createdByTitle.has(normTitle)) {
        createdByTitle.set(normTitle, createdTask);
      }
      if (taskDraft.blocked_by_refs.length > 0) {
        pendingDeps.push({ task: createdTask, refs: taskDraft.blocked_by_refs });
      }

      tasks.push(createdTask);
    }

    for (const dep of pendingDeps) {
      for (const rawRef of dep.refs) {
        const trimmedRef = rawRef.trim();
        if (!trimmedRef) continue;
        const blocker =
          createdByTitle.get(trimmedRef.toLowerCase()) ?? resolveNodeRef(db, trimmedRef);
        if (!blocker || blocker.id === dep.task.id) continue;
        try {
          addDependency(db, dep.task.id, blocker.id);
        } catch (error) {
          if (!(error instanceof DependencyCycleError)) {
            throw error;
          }
        }
      }
    }

    for (const msDraft of draft.milestones) {
      let targetProject: NodeRecord | null = overrideProject;
      if (!targetProject && msDraft.target_project_ref) {
        const resolved = resolveProjectRef(db, msDraft.target_project_ref);
        if (!resolved) throw new Error(`Project not found: ${msDraft.target_project_ref}`);
        targetProject = resolved;
      }
      if (!targetProject && createdOrReusedProject) {
        targetProject = createdOrReusedProject;
      }

      const deadlineAt = normalizeOptionalTime(msDraft.deadline_at, now);
      if (!deadlineAt) continue;

      const areaKey = targetProject
        ? targetProject.area_key
        : normalizeAreaKey(config, opts.areaKeyOverride ?? msDraft.area_key);

      const createdMs = createMilestone(db, {
        area_key: areaKey,
        project_id: targetProject?.id ?? null,
        venue: msDraft.venue,
        phase: msDraft.phase,
        deadline_at: deadlineAt,
        timezone: msDraft.timezone || "local",
        source: "custom",
      });
      milestones.push(createdMs);
    }

    return {
      project: createdOrReusedProject,
      tasks,
      milestones,
      checklistCount,
    };
  });

  return tx();
}

export function acceptInboxDraft(
  db: Database,
  id: string,
  config: SlatuiConfig,
  opts: ApplyDecomposeDraftOptions = {},
): ApplyDecomposeDraftResult {
  const tx = db.transaction(() => {
    const draft = getInboxDraftById(db, id);
    if (!draft) {
      throw new Error(`Inbox draft not found: ${id}`);
    }
    if (opts.expectedDraft && JSON.stringify(draft) !== JSON.stringify(opts.expectedDraft))
      throw new Error("Draft changed elsewhere. Review again.");
    if (draft.status !== "pending") {
      throw new Error(`Inbox draft ${id} is already ${draft.status}.`);
    }
    if (draft.parse_state !== "parsed") {
      throw new Error(
        `Inbox draft ${id} is not parsed (parse_state: ${draft.parse_state}). Re-parse it before accepting.`,
      );
    }

    let result: ApplyDecomposeDraftResult;
    let finish: () => void;
    if (draft.parsed_payload.proposal_type === "update_task") {
      const proposal = UpdateTaskProposalSchema.parse(draft.parsed_payload);
      const target = resolveNodeRef(db, proposal.ref);
      if (target?.node_type !== "task") {
        throw new Error(`Task not found for inbox update proposal: ${proposal.ref}`);
      }
      const now = opts.now ?? new Date();
      finish = beginDraftBatch(db, id, target.id);
      const input = proposal.patch;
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

      if (input.status && input.status !== target.status) {
        moveNodeStatus(db, target.id, input.status, {
          blocker_note: input.blocker_note,
          now: now.toISOString(),
        });
      }

      let checklistCount = 0;
      for (const rawStep of input.add_checklist ?? []) {
        const item = normalizeDraftChecklistItem(rawStep);
        if (!item.title) continue;
        addChecklistItem(db, target.id, item.title, item.done);
        checklistCount += 1;
      }

      for (const rawRef of input.add_blocked_by_refs ?? []) {
        const trimmedRef = rawRef.trim();
        if (!trimmedRef) continue;
        const blocker = resolveNodeRef(db, trimmedRef);
        if (!blocker || blocker.id === target.id) continue;
        try {
          addDependency(db, target.id, blocker.id);
        } catch (error) {
          if (!(error instanceof DependencyCycleError)) {
            throw error;
          }
        }
      }

      const updatedNode = getNodeById(db, target.id) ?? target;
      result = {
        project: null,
        tasks: [updatedNode],
        milestones: [],
        checklistCount,
      };
    } else {
      const parsedPayload = DecomposeDraftSchema.parse(draft.parsed_payload);
      // Only force-override task/milestone areas when caller explicitly passes areaKeyOverride;
      // preserve per-item area_key inside multi-area drafts.
      finish = beginDraftBatch(db, id);
      result = applyItems(db, parsedPayload, config, opts);
    }

    const now = new Date().toISOString();
    db.query("UPDATE inbox_drafts SET status = 'accepted', resolved_at = ?1 WHERE id = ?2").run(
      now,
      id,
    );

    finish();
    return result;
  });

  return tx();
}
