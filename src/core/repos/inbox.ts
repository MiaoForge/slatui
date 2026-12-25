import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { SlatuiConfig } from "../../config/schema.ts";
import {
  type DecomposeDraft,
  DecomposeDraftSchema,
  type ExpectedRefIds,
  UpdateTaskProposalSchema,
  WritePlanDraftSchema,
} from "../schemas/draft.ts";
import type { InboxParseState, MilestoneRecord, NodeRecord } from "../types.ts";
import {
  decomposeDraftToWritePlan,
  executeWritePlan,
  mergeExpectedRefs,
  normalizeDraftTaskTimes,
  normalizeOptionalPlanTime,
  normalizeScheduleUpdate,
  PlanConflictError,
  unifiedDraftToWritePlan,
  updateProposalToWritePlan,
} from "../write-plan.ts";

export {
  normalizeDraftTaskTimes,
  normalizeOptionalPlanTime as normalizeOptionalTime,
  normalizeScheduleUpdate,
  PlanConflictError,
};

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
  /** Local preview baseline revisions (`target_id -> sha256`) for legacy updates lacking stored revision. */
  expectedTargetRevisions?: Record<string, string>;
  /** Local preview baseline DB IDs for project/blocker references in legacy drafts. */
  expectedRefs?: ExpectedRefIds;
  /** Explicitly refreshed revisions after user reviewed a conflict in UI. */
  reviewedTargetRevisions?: Record<string, string>;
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
  const draft = DecomposeDraftSchema.parse(draftPayload);
  const now = opts.now ?? new Date();
  const plan = decomposeDraftToWritePlan(draft, now);
  const res = executeWritePlan(db, config, plan, {
    now,
    areaKeyOverride: opts.areaKeyOverride,
    projectRefOverride: opts.projectRefOverride,
    recordBatch: true,
  });
  return {
    project: res.project,
    tasks: res.tasks,
    milestones: res.milestones,
    checklistCount: res.checklistCount,
  };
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
    if (opts.expectedDraft && JSON.stringify(draft) !== JSON.stringify(opts.expectedDraft)) {
      throw new Error("Draft changed elsewhere. Review again.");
    }
    if (draft.status !== "pending") {
      throw new Error(`Inbox draft ${id} is already ${draft.status}.`);
    }
    if (draft.parse_state !== "parsed") {
      throw new Error(
        `Inbox draft ${id} is not parsed (parse_state: ${draft.parse_state}). Re-parse it before accepting.`,
      );
    }

    const now = opts.now ?? new Date();
    const rawPlan =
      draft.parsed_payload.proposal_type === "write_plan"
        ? unifiedDraftToWritePlan(WritePlanDraftSchema.parse(draft.parsed_payload), now)
        : draft.parsed_payload.proposal_type === "update_task"
          ? updateProposalToWritePlan(db, UpdateTaskProposalSchema.parse(draft.parsed_payload), now)
          : decomposeDraftToWritePlan(DecomposeDraftSchema.parse(draft.parsed_payload), now);

    const mergedRefs = mergeExpectedRefs(rawPlan.expected_refs, opts.expectedRefs);
    // Apply local preview baseline for legacy updates, or explicitly re-reviewed baseline after conflict.
    const plan = {
      ...rawPlan,
      ...(mergedRefs ? { expected_refs: mergedRefs } : {}),
      ...(opts.expectedTargetRevisions || opts.reviewedTargetRevisions
        ? {
            update_tasks: rawPlan.update_tasks.map((u) => {
              const reviewedRev = opts.reviewedTargetRevisions?.[u.target_id];
              if (reviewedRev) {
                return { ...u, expected_revision: reviewedRev };
              }
              if (!u.expected_revision) {
                const previewRev = opts.expectedTargetRevisions?.[u.target_id];
                if (previewRev) {
                  return { ...u, expected_revision: previewRev };
                }
              }
              return u;
            }),
          }
        : {}),
    };

    const res = executeWritePlan(db, config, plan, {
      now,
      areaKeyOverride: opts.areaKeyOverride,
      projectRefOverride: opts.projectRefOverride,
      recordBatch: true,
      draftId: id,
      expectedTargetRevisions: opts.expectedTargetRevisions,
    });

    return {
      project: res.project,
      tasks: res.tasks,
      milestones: res.milestones,
      checklistCount: res.checklistCount,
    };
  });

  return tx.immediate();
}
