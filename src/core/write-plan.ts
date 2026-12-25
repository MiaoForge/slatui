import type { Database } from "bun:sqlite";
import { getAreaConfig, resolveAreaPrivacy, type SlatuiConfig } from "../config/schema.ts";
import { computeCardRevision } from "./card-yaml.ts";
import { addChecklistItem } from "./repos/checklists.ts";
import { addDependency, DependencyCycleError } from "./repos/deps.ts";
import { beginDraftBatch } from "./repos/draft-batch.ts";
import { createMilestone } from "./repos/milestones.ts";
import {
  createNode,
  getNodeById,
  getNodeBySlug,
  getNodeDetail,
  listNodes,
  moveNodeStatus,
  resolveNodeRef,
  resolveProjectRef,
  updateNode,
} from "./repos/nodes.ts";
import {
  type DecomposeDraft,
  type ExpectedRefIds,
  normalizeDraftChecklistItem,
  type UpdateTaskProposal,
  WRITE_PLAN_SCHEMA_VERSION,
  type WritePlanDraft,
} from "./schemas/draft.ts";
import { formatLocalDateTime, parseConferenceDeadline, parseTimeInput } from "./services/time.ts";
import type {
  MilestonePhase,
  MilestoneRecord,
  NodePriority,
  NodeRecord,
  NodeStatus,
  RecurrenceRule,
} from "./types.ts";

export interface WritePlanScope {
  area(key: string): boolean;
  node(node: NodeRecord | null): boolean;
}

export interface StagedProject {
  slug: string;
  title: string;
  area_key: string;
  notes: string;
  existing_seq_id: number | null;
  /** Exact project ID expected at commit time (`null` = expected new project; `undefined` = legacy draft). */
  expected_project_id?: string | null;
}

export interface StagedTask {
  client_id?: string;
  title: string;
  area_key: string;
  target_project_ref: string | null;
  target_stage_title: string | null;
  kind: string;
  priority: NodePriority;
  status: Exclude<NodeStatus, "done">;
  due_at: string | null;
  scheduled_at: string | null;
  defer_until: string | null;
  external_ref: string | null;
  blocker_note: string | null;
  recurrence: RecurrenceRule | null;
  notes: string;
  checklist: Array<{ title: string; done: boolean }>;
  blocked_by_refs: string[];
}

export interface StagedUpdate {
  ref: string;
  target_id: string;
  target_seq_id: number;
  target_title: string;
  target_area_key: string;
  current_status: NodeStatus;
  expected_revision?: string;
  title?: string;
  status?: NodeStatus;
  priority?: NodePriority;
  blocker_note?: string | null;
  due_at?: string | null;
  defer_until?: string | null;
  scheduled_at?: string | null;
  notes?: string;
  add_checklist: Array<{ title: string; done: boolean }>;
  add_blocked_by_refs: string[];
}

export interface StagedMilestone {
  area_key: string;
  target_project_ref: string | null;
  venue: string;
  phase: MilestonePhase;
  deadline_at: string;
  timezone: string;
}

export interface StagedWritePlan {
  note: string | null;
  create_project: StagedProject | null;
  create_tasks: StagedTask[];
  update_tasks: StagedUpdate[];
  create_milestones: StagedMilestone[];
  /** Internal DB-identity bindings for referenced projects/blockers (never model-provided). */
  expected_refs?: ExpectedRefIds;
}

export interface WritePlanExecutionResult {
  project: NodeRecord | null;
  reusedProject: boolean;
  createdStages: string[];
  tasks: NodeRecord[];
  createdTasks: NodeRecord[];
  updatedTasks: NodeRecord[];
  milestones: MilestoneRecord[];
  checklistCount: number;
  linkedDeps: Array<{ nodeSeqId: number; blockerSeqId: number }>;
  spawnedRecurrenceSeqIds: number[];
  undoableCount: number;
}

export interface ExecuteWritePlanOptions {
  now?: Date;
  scope?: WritePlanScope;
  areaKeyOverride?: string;
  projectRefOverride?: string;
  recordBatch?: boolean;
  draftId?: string | null;
  expectedTargetRevisions?: Record<string, string>;
}

export const SCOPE_DENIED_MSG = "Target unavailable in the requested scope.";

export class PlanConflictError extends Error {
  readonly kind: "card" | "project";
  readonly targetId: string;
  readonly targetSeqId: number;
  readonly currentRevision: string;
  readonly expectedRevision: string;
  readonly currentTitle: string;
  readonly currentStatus: NodeStatus;
  readonly currentAreaKey: string;
  readonly proposedTitle?: string;
  readonly proposedStatus?: NodeStatus;

  constructor(info: {
    kind?: "card" | "project";
    targetId: string;
    targetSeqId: number;
    currentRevision: string;
    expectedRevision: string;
    currentTitle: string;
    currentStatus: NodeStatus;
    currentAreaKey: string;
    proposedTitle?: string;
    proposedStatus?: NodeStatus;
  }) {
    const proposedHint =
      info.proposedTitle !== undefined ? ` (proposed title: "${info.proposedTitle}")` : "";
    super(
      `Conflict on #${info.targetSeqId}: card changed externally to "${info.currentTitle}" [${info.currentStatus}]${proposedHint}. Review again before applying; neither the card nor the pending draft was overwritten.`,
    );
    this.name = "PlanConflictError";
    this.kind = info.kind ?? "card";
    this.targetId = info.targetId;
    this.targetSeqId = info.targetSeqId;
    this.currentRevision = info.currentRevision;
    this.expectedRevision = info.expectedRevision;
    this.currentTitle = info.currentTitle;
    this.currentStatus = info.currentStatus;
    this.currentAreaKey = info.currentAreaKey;
    this.proposedTitle = info.proposedTitle;
    this.proposedStatus = info.proposedStatus;
  }
}

export function normalizePlanAreaKey(config: SlatuiConfig, raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return config.general.default_area;
  return getAreaConfig(config, trimmed)?.key ?? trimmed;
}

export function normalizeOptionalPlanTime(
  raw: string | null | undefined,
  now: Date,
): string | null {
  if (!raw?.trim()) return null;
  try {
    return parseTimeInput(raw, now);
  } catch (error) {
    const parsed = parseConferenceDeadline(raw, "AoE");
    if (!parsed) throw error;
    return parsed;
  }
}

function isDayOnly(raw: string | null | undefined): boolean {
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
  let scheduled = normalizeOptionalPlanTime(task.scheduled_at, now);
  let notes = task.notes ?? "";
  if (scheduled && isDayOnly(task.scheduled_at)) {
    const day = formatLocalDateTime(scheduled).slice(0, 10);
    if (!notes.includes(day)) notes = [notes, day].filter(Boolean).join("\n");
    scheduled = null;
  }
  return {
    notes,
    scheduled_at: scheduled,
    due_at: normalizeOptionalPlanTime(task.due_at, now),
    defer_until: normalizeOptionalPlanTime(task.defer_until, now),
  };
}

export function normalizeScheduleUpdate(raw: string | null, now: Date): string | null {
  if (isDayOnly(raw)) throw new Error("Specify a time before changing an existing appointment.");
  return normalizeOptionalPlanTime(raw, now);
}

export function hasStagedMutations(plan: StagedWritePlan | null): boolean {
  if (!plan) return false;
  return Boolean(
    plan.create_project ||
      plan.create_tasks.length > 0 ||
      plan.update_tasks.length > 0 ||
      plan.create_milestones.length > 0,
  );
}

export function mergeExpectedRefs(
  stored?: ExpectedRefIds,
  fallback?: ExpectedRefIds,
): ExpectedRefIds | undefined {
  const projects = { ...fallback?.projects, ...stored?.projects };
  const blockers = { ...fallback?.blockers, ...stored?.blockers };
  const hasProjects = Object.keys(projects).length > 0;
  const hasBlockers = Object.keys(blockers).length > 0;
  if (!hasProjects && !hasBlockers) return undefined;
  return {
    ...(hasProjects ? { projects } : {}),
    ...(hasBlockers ? { blockers } : {}),
  };
}

export function capturePlanExpectedRefs(db: Database, plan: StagedWritePlan): ExpectedRefIds {
  const projects: Record<string, string> = { ...plan.expected_refs?.projects };
  const blockers: Record<string, string> = { ...plan.expected_refs?.blockers };
  const stagedSlug = plan.create_project?.slug.trim().toLowerCase() ?? null;
  const { byClientId, byTitle } = buildBatchIndex(plan.create_tasks);

  const recordProject = (rawRef: string | null | undefined) => {
    const trimmed = rawRef?.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    const bare = key.replace(/^@/, "");
    if (stagedSlug && bare === stagedSlug) return;
    if (projects[key] !== undefined) return;
    const found = resolveProjectRef(db, trimmed);
    projects[key] = found ? found.id : "__missing__";
  };

  const recordBlocker = (rawRef: string) => {
    const trimmed = rawRef.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (byClientId.has(trimmed) || byTitle.has(key)) return;
    if (blockers[key] !== undefined) return;
    const found = resolveNodeRef(db, trimmed);
    blockers[key] = found ? found.id : "__missing__";
  };

  for (const t of plan.create_tasks) {
    recordProject(t.target_project_ref);
    for (const ref of t.blocked_by_refs) recordBlocker(ref);
  }
  for (const u of plan.update_tasks) {
    for (const ref of u.add_blocked_by_refs) recordBlocker(ref);
  }
  for (const ms of plan.create_milestones) {
    recordProject(ms.target_project_ref);
  }

  return {
    ...(Object.keys(projects).length > 0 ? { projects } : {}),
    ...(Object.keys(blockers).length > 0 ? { blockers } : {}),
  };
}

export function mergeStagedPlans(
  base: StagedWritePlan | null,
  incoming: StagedWritePlan,
): StagedWritePlan {
  if (!base) return incoming;
  if (base.create_project && incoming.create_project) {
    throw new Error(
      `Cannot merge multiple project creations ("@${base.create_project.slug}" and "@${incoming.create_project.slug}"). Submit one complete plan.`,
    );
  }
  const hasUntargeted = (p: StagedWritePlan) =>
    p.create_tasks.some((t) => !t.target_project_ref?.trim()) ||
    p.create_milestones.some((ms) => !ms.target_project_ref?.trim());
  if (
    (base.create_project && hasUntargeted(incoming)) ||
    (incoming.create_project && hasUntargeted(base))
  ) {
    throw new Error(
      "Cannot merge create_project with untargeted items from another call because project assignment would change. Submit one complete plan.",
    );
  }
  const baseUpdateIds = new Set(
    base.update_tasks.map((u) => u.target_id || u.ref.trim().toLowerCase()),
  );
  for (const u of incoming.update_tasks) {
    const key = u.target_id || u.ref.trim().toLowerCase();
    if (baseUpdateIds.has(key)) {
      throw new Error(
        `Cannot merge multiple updates targeting the same task (#${u.target_seq_id || u.ref}). Combine all changes into one entry.`,
      );
    }
  }
  const noteParts = [base.note?.trim(), incoming.note?.trim()].filter(Boolean) as string[];
  const mergedNote = noteParts.length > 0 ? Array.from(new Set(noteParts)).join(" ") : null;
  const expectedRefs = mergeExpectedRefs(base.expected_refs, incoming.expected_refs);
  return {
    note: mergedNote,
    create_project: incoming.create_project ?? base.create_project,
    create_tasks: [...base.create_tasks, ...incoming.create_tasks],
    update_tasks: [...base.update_tasks, ...incoming.update_tasks],
    create_milestones: [...base.create_milestones, ...incoming.create_milestones],
    ...(expectedRefs ? { expected_refs: expectedRefs } : {}),
  };
}

export function snapshotCardRevision(db: Database, nodeId: string): string | undefined {
  const detail = getNodeDetail(db, nodeId);
  return detail ? computeCardRevision(detail) : undefined;
}

type BlockerResolution =
  | { kind: "batch"; index: number; virtualId: string }
  | { kind: "db"; node: NodeRecord; virtualId: string };

interface ValidatedWritePlan {
  overrideProject: NodeRecord | null;
  existingStagedProject: NodeRecord | null;
  stagedProjectSlug: string | null;
  updateTargets: NodeRecord[];
  createdDepEdges: Array<{ ownerIdx: number; blocker: BlockerResolution; rawRef: string }>;
  updateDepEdges: Array<{ ownerIdx: number; blocker: BlockerResolution; rawRef: string }>;
}

function buildBatchIndex(tasks: StagedTask[]): {
  byClientId: Map<string, number>;
  byTitle: Map<string, number[]>;
} {
  const byClientId = new Map<string, number>();
  const byTitle = new Map<string, number[]>();
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    if (!task) continue;
    const clientId = task.client_id?.trim();
    if (clientId) {
      if (byClientId.has(clientId)) {
        throw new Error(`Duplicate client_id "${clientId}" in write plan.`);
      }
      byClientId.set(clientId, i);
    }
    const normTitle = task.title.trim().toLowerCase();
    if (normTitle) {
      const list = byTitle.get(normTitle) ?? [];
      list.push(i);
      byTitle.set(normTitle, list);
    }
  }
  return { byClientId, byTitle };
}

function wouldCreateBatchCycle(
  db: Database,
  ownerId: string,
  blockerId: string,
  extraBlockers: Map<string, string[]>,
): boolean {
  if (ownerId === blockerId) return true;
  const visited = new Set<string>();
  const stack: string[] = [blockerId];
  const findDbBlockers = db.prepare<{ blocker_id: string }, [string]>(
    "SELECT blocker_id FROM node_dependencies WHERE node_id = ?1",
  );

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current)) continue;
    if (current === ownerId) return true;
    visited.add(current);

    for (const next of extraBlockers.get(current) ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
    if (!current.startsWith("batch:")) {
      for (const row of findDbBlockers.all(current)) {
        if (!visited.has(row.blocker_id)) stack.push(row.blocker_id);
      }
    }
  }
  return false;
}

export function validateWritePlan(
  db: Database,
  config: SlatuiConfig,
  plan: StagedWritePlan,
  scope?: WritePlanScope,
  opts: {
    areaKeyOverride?: string;
    projectRefOverride?: string;
    skipRevisionCheck?: boolean;
    expectedTargetRevisions?: Record<string, string>;
  } = {},
): ValidatedWritePlan {
  let overrideProject: NodeRecord | null = null;
  if (opts.projectRefOverride?.trim()) {
    const resolved = resolveProjectRef(db, opts.projectRefOverride.trim());
    if (!resolved) {
      throw new Error(`Project not found: ${opts.projectRefOverride}`);
    }
    if (scope && !scope.node(resolved)) {
      throw new Error(SCOPE_DENIED_MSG);
    }
    overrideProject = resolved;
  }

  const stagedProjectSlug = plan.create_project?.slug.trim().toLowerCase() ?? null;
  let existingStagedProject: NodeRecord | null = null;
  if (plan.create_project && stagedProjectSlug && !overrideProject) {
    const existing = getNodeBySlug(db, stagedProjectSlug);
    const expectedProjectId = plan.create_project.expected_project_id;
    if (existing) {
      if (scope && !scope.node(existing)) {
        throw new Error(SCOPE_DENIED_MSG);
      }
      if (existing.node_type !== "project") {
        throw new Error(
          `create_project.slug "${stagedProjectSlug}" collides with existing ${existing.node_type} #${existing.seq_id}.`,
        );
      }
      if (
        !opts.skipRevisionCheck &&
        expectedProjectId !== undefined &&
        expectedProjectId !== existing.id
      ) {
        throw new PlanConflictError({
          kind: "project",
          targetId: existing.id,
          targetSeqId: existing.seq_id,
          currentRevision: snapshotCardRevision(db, existing.id) ?? "",
          expectedRevision: expectedProjectId ?? "new",
          currentTitle: existing.title,
          currentStatus: existing.status,
          currentAreaKey: existing.area_key,
          proposedTitle: plan.create_project.title,
        });
      }
      existingStagedProject = existing;
    } else {
      if (
        !opts.skipRevisionCheck &&
        expectedProjectId !== undefined &&
        expectedProjectId !== null
      ) {
        throw new PlanConflictError({
          kind: "project",
          targetId: expectedProjectId,
          targetSeqId: plan.create_project.existing_seq_id ?? 0,
          currentRevision: "missing",
          expectedRevision: expectedProjectId,
          currentTitle: "(deleted or renamed)",
          currentStatus: "backlog",
          currentAreaKey: plan.create_project.area_key,
          proposedTitle: plan.create_project.title,
        });
      }
      const projArea = normalizePlanAreaKey(
        config,
        opts.areaKeyOverride ?? plan.create_project.area_key,
      );
      if (scope && !scope.area(projArea)) {
        throw new Error(SCOPE_DENIED_MSG);
      }
    }
  }

  const assertProjectRef = (rawRef: string | null | undefined): NodeRecord | null => {
    if (overrideProject) return overrideProject;
    const trimmed = rawRef?.trim();
    if (!trimmed) {
      return existingStagedProject;
    }
    const bare = trimmed.replace(/^@/, "").toLowerCase();
    if (stagedProjectSlug && bare === stagedProjectSlug) {
      return existingStagedProject;
    }
    const resolved = resolveProjectRef(db, trimmed);
    if (!resolved) {
      throw new Error(`Project not found: "${trimmed}".`);
    }
    if (scope && !scope.node(resolved)) {
      throw new Error(SCOPE_DENIED_MSG);
    }
    const expectedProjId = plan.expected_refs?.projects?.[trimmed.toLowerCase()];
    if (!opts.skipRevisionCheck && expectedProjId !== undefined && expectedProjId !== resolved.id) {
      throw new PlanConflictError({
        kind: "project",
        targetId: expectedProjId,
        targetSeqId: resolved.seq_id,
        currentRevision: resolved.id,
        expectedRevision: expectedProjId,
        currentTitle: resolved.title,
        currentStatus: resolved.status,
        currentAreaKey: resolved.area_key,
      });
    }
    return resolved;
  };

  for (const t of plan.create_tasks) {
    if (!t.title.trim()) {
      throw new Error("Every task needs a concrete title.");
    }
    const targetProject = assertProjectRef(t.target_project_ref);
    if (!targetProject && !t.target_project_ref?.trim() && !plan.create_project) {
      const taskArea = normalizePlanAreaKey(config, opts.areaKeyOverride ?? t.area_key);
      if (scope && !scope.area(taskArea)) {
        throw new Error(SCOPE_DENIED_MSG);
      }
    }
    if (!targetProject && !plan.create_project && t.target_stage_title?.trim()) {
      throw new Error("A stage requires a project.");
    }
    if (targetProject && t.target_stage_title?.trim() && scope) {
      const stageTitle = t.target_stage_title.trim().toLowerCase();
      const stage = listNodes(db, { parentId: targetProject.id, nodeType: "stage" }).find(
        (s) => s.title.toLowerCase() === stageTitle,
      );
      if (stage && !scope.node(stage)) {
        throw new Error(SCOPE_DENIED_MSG);
      }
    }
  }

  const updateTargets: NodeRecord[] = [];
  const seenUpdateTargetIds = new Set<string>();
  for (const u of plan.update_tasks) {
    const target = u.target_id?.trim()
      ? getNodeById(db, u.target_id.trim())
      : resolveNodeRef(db, u.ref);
    if (!target) {
      throw new Error(`Task not found during commit: ${u.ref}`);
    }
    if (target.node_type !== "task") {
      throw new Error(`Update target #${target.seq_id} is not a task.`);
    }
    if (seenUpdateTargetIds.has(target.id)) {
      throw new Error(
        `Duplicate update targeting #${target.seq_id}. Combine all edits for that task into one entry.`,
      );
    }
    seenUpdateTargetIds.add(target.id);
    if (scope && !scope.node(target)) {
      throw new Error(SCOPE_DENIED_MSG);
    }
    if (
      !opts.skipRevisionCheck &&
      !u.expected_revision &&
      opts.expectedTargetRevisions &&
      !(target.id in opts.expectedTargetRevisions)
    ) {
      throw new PlanConflictError({
        kind: "project",
        targetId: target.id,
        targetSeqId: target.seq_id,
        currentRevision: target.id,
        expectedRevision: "replaced",
        currentTitle: target.title,
        currentStatus: target.status,
        currentAreaKey: target.area_key,
        proposedTitle: u.title,
      });
    }
    if (u.expected_revision && !opts.skipRevisionCheck) {
      const detail = getNodeDetail(db, target.id);
      const currentRevision = detail ? computeCardRevision(detail) : "";
      if (currentRevision !== u.expected_revision) {
        throw new PlanConflictError({
          targetId: target.id,
          targetSeqId: target.seq_id,
          currentRevision,
          expectedRevision: u.expected_revision,
          currentTitle: target.title,
          currentStatus: target.status,
          currentAreaKey: target.area_key,
          proposedTitle: u.title,
          proposedStatus: u.status,
        });
      }
    }
    updateTargets.push(target);
  }

  for (const ms of plan.create_milestones) {
    const targetProject = assertProjectRef(ms.target_project_ref);
    if (!targetProject && !ms.target_project_ref?.trim() && !plan.create_project) {
      const msArea = normalizePlanAreaKey(config, opts.areaKeyOverride ?? ms.area_key);
      if (scope && !scope.area(msArea)) {
        throw new Error(SCOPE_DENIED_MSG);
      }
    }
  }

  const { byClientId, byTitle } = buildBatchIndex(plan.create_tasks);
  const resolveBlocker = (rawRef: string): BlockerResolution => {
    const trimmed = rawRef.trim();
    if (!trimmed) {
      throw new Error("Dependency reference cannot be empty.");
    }
    const clientMatch = byClientId.get(trimmed);
    if (clientMatch !== undefined) {
      return { kind: "batch", index: clientMatch, virtualId: `batch:${clientMatch}` };
    }
    const titleMatches = byTitle.get(trimmed.toLowerCase());
    if (titleMatches && titleMatches.length > 0) {
      if (titleMatches.length > 1) {
        throw new Error(
          `Ambiguous dependency reference "${trimmed}": matches ${titleMatches.length} tasks in this plan.`,
        );
      }
      const idx = titleMatches[0] as number;
      return { kind: "batch", index: idx, virtualId: `batch:${idx}` };
    }
    const node = resolveNodeRef(db, trimmed);
    if (!node) {
      throw new Error(`Dependency not found: "${trimmed}".`);
    }
    if (scope && !scope.node(node)) {
      throw new Error(SCOPE_DENIED_MSG);
    }
    const expectedBlockerId = plan.expected_refs?.blockers?.[trimmed.toLowerCase()];
    if (
      !opts.skipRevisionCheck &&
      expectedBlockerId !== undefined &&
      expectedBlockerId !== node.id
    ) {
      throw new PlanConflictError({
        kind: "project",
        targetId: expectedBlockerId,
        targetSeqId: node.seq_id,
        currentRevision: node.id,
        expectedRevision: expectedBlockerId,
        currentTitle: node.title,
        currentStatus: node.status,
        currentAreaKey: node.area_key,
      });
    }
    return { kind: "db", node, virtualId: node.id };
  };

  const createdDepEdges: ValidatedWritePlan["createdDepEdges"] = [];
  const updateDepEdges: ValidatedWritePlan["updateDepEdges"] = [];
  const extraBlockers = new Map<string, string[]>();
  const addVirtualEdge = (ownerVirtualId: string, blockerVirtualId: string, rawRef: string) => {
    if (ownerVirtualId === blockerVirtualId) {
      throw new Error(`Self-dependency is not allowed: "${rawRef.trim()}".`);
    }
    if (wouldCreateBatchCycle(db, ownerVirtualId, blockerVirtualId, extraBlockers)) {
      throw new DependencyCycleError(ownerVirtualId, blockerVirtualId);
    }
    const list = extraBlockers.get(ownerVirtualId) ?? [];
    list.push(blockerVirtualId);
    extraBlockers.set(ownerVirtualId, list);
  };

  for (let i = 0; i < plan.create_tasks.length; i += 1) {
    const t = plan.create_tasks[i];
    if (!t) continue;
    const ownerVirtualId = `batch:${i}`;
    for (const rawRef of t.blocked_by_refs) {
      const blocker = resolveBlocker(rawRef);
      addVirtualEdge(ownerVirtualId, blocker.virtualId, rawRef);
      createdDepEdges.push({ ownerIdx: i, blocker, rawRef: rawRef.trim() });
    }
  }

  for (let i = 0; i < plan.update_tasks.length; i += 1) {
    const u = plan.update_tasks[i];
    const target = updateTargets[i];
    if (!u || !target) continue;
    for (const rawRef of u.add_blocked_by_refs) {
      const blocker = resolveBlocker(rawRef);
      addVirtualEdge(target.id, blocker.virtualId, rawRef);
      updateDepEdges.push({ ownerIdx: i, blocker, rawRef: rawRef.trim() });
    }
  }

  return {
    overrideProject,
    existingStagedProject,
    stagedProjectSlug,
    updateTargets,
    createdDepEdges,
    updateDepEdges,
  };
}

export function executeWritePlan(
  db: Database,
  config: SlatuiConfig,
  plan: StagedWritePlan,
  opts: ExecuteWritePlanOptions = {},
): WritePlanExecutionResult {
  const now = opts.now ?? new Date();
  const tx = db.transaction(() => {
    const validated = validateWritePlan(db, config, plan, opts.scope, {
      areaKeyOverride: opts.areaKeyOverride,
      projectRefOverride: opts.projectRefOverride,
      expectedTargetRevisions: opts.expectedTargetRevisions,
    });

    const finishBatch = opts.recordBatch
      ? beginDraftBatch(
          db,
          opts.draftId ?? null,
          validated.updateTargets.map((t) => t.id),
        )
      : null;

    let undoableCount = 0;
    let projectNode: NodeRecord | null = validated.overrideProject;
    let reusedProject = false;
    const createdStages: string[] = [];
    const createdTasks: NodeRecord[] = [];
    const updatedTasks: NodeRecord[] = [];
    const milestones: MilestoneRecord[] = [];
    const linkedDeps: Array<{ nodeSeqId: number; blockerSeqId: number }> = [];
    const spawnedRecurrenceSeqIds: number[] = [];
    let checklistCount = 0;

    if (plan.create_project && !validated.overrideProject) {
      const slug = plan.create_project.slug.trim().toLowerCase();
      const existing = getNodeBySlug(db, slug);
      if (existing?.node_type === "project") {
        projectNode = existing;
        reusedProject = true;
      } else {
        const areaKey = normalizePlanAreaKey(
          config,
          opts.areaKeyOverride ?? plan.create_project.area_key,
        );
        projectNode = createNode(db, {
          area_key: areaKey,
          node_type: "project",
          slug,
          title: plan.create_project.title.trim(),
          notes: plan.create_project.notes,
          privacy: resolveAreaPrivacy(config, areaKey),
        });
        undoableCount += 1;
      }
    }

    const stageCache = new Map<string, NodeRecord>();

    for (const t of plan.create_tasks) {
      let targetProject: NodeRecord | null = validated.overrideProject;
      if (!targetProject && t.target_project_ref?.trim()) {
        const normalizedRef = t.target_project_ref.trim().replace(/^@/, "").toLowerCase();
        if (projectNode?.slug?.toLowerCase() === normalizedRef) {
          targetProject = projectNode;
        } else {
          targetProject = resolveProjectRef(db, t.target_project_ref.trim());
        }
      } else if (!targetProject && projectNode) {
        targetProject = projectNode;
      }

      const areaKey = targetProject
        ? targetProject.area_key
        : normalizePlanAreaKey(config, opts.areaKeyOverride ?? t.area_key);
      let parentId: string | null = targetProject?.id ?? null;

      if (targetProject && t.target_stage_title?.trim()) {
        const stageTitle = t.target_stage_title.trim();
        const cacheKey = `${targetProject.id}:${stageTitle.toLowerCase()}`;
        let stage = stageCache.get(cacheKey);
        if (!stage) {
          stage = listNodes(db, {
            parentId: targetProject.id,
            nodeType: "stage",
          }).find((s) => s.title.toLowerCase() === stageTitle.toLowerCase());
        }
        if (!stage) {
          stage = createNode(db, {
            area_key: targetProject.area_key,
            parent_id: targetProject.id,
            node_type: "stage",
            title: stageTitle,
            privacy: targetProject.privacy,
          });
          undoableCount += 1;
          createdStages.push(stage.title);
        }
        stageCache.set(cacheKey, stage);
        parentId = stage.id;
      }

      const parentPrivacy = parentId ? getNodeById(db, parentId)?.privacy : undefined;
      const created = createNode(db, {
        area_key: areaKey,
        parent_id: parentId,
        node_type: "task",
        title: t.title.trim(),
        notes: t.notes,
        kind: t.kind || "misc",
        priority: t.priority,
        status: t.status,
        privacy: parentPrivacy ?? resolveAreaPrivacy(config, areaKey),
        external_ref: t.external_ref,
        blocker_note: t.blocker_note,
        due_at: t.due_at,
        scheduled_at: t.scheduled_at,
        defer_until: t.defer_until,
        recurrence: t.recurrence,
      });
      undoableCount += 1;

      for (const rawStep of t.checklist) {
        const step = normalizeDraftChecklistItem(rawStep);
        if (!step.title) continue;
        addChecklistItem(db, created.id, step.title, step.done);
        checklistCount += 1;
      }
      createdTasks.push(created);
    }

    for (let i = 0; i < plan.update_tasks.length; i += 1) {
      const u = plan.update_tasks[i];
      const target = validated.updateTargets[i];
      if (!u || !target) continue;

      const hasFieldPatch =
        u.title !== undefined ||
        u.priority !== undefined ||
        u.blocker_note !== undefined ||
        u.due_at !== undefined ||
        u.defer_until !== undefined ||
        u.scheduled_at !== undefined ||
        u.notes !== undefined;

      if (hasFieldPatch) {
        updateNode(db, target.id, {
          ...(u.title !== undefined ? { title: u.title.trim() } : {}),
          ...(u.priority !== undefined ? { priority: u.priority } : {}),
          ...(u.blocker_note !== undefined ? { blocker_note: u.blocker_note } : {}),
          ...(u.due_at !== undefined ? { due_at: u.due_at } : {}),
          ...(u.defer_until !== undefined ? { defer_until: u.defer_until } : {}),
          ...(u.scheduled_at !== undefined ? { scheduled_at: u.scheduled_at } : {}),
          ...(u.notes !== undefined ? { notes: u.notes } : {}),
        });
        undoableCount += 1;
      }

      if (u.status && u.status !== target.status) {
        const moved = moveNodeStatus(db, target.id, u.status, {
          blocker_note: u.blocker_note,
          now: now.toISOString(),
        });
        undoableCount += 1;
        if (moved.spawnedNode) {
          spawnedRecurrenceSeqIds.push(moved.spawnedNode.seq_id);
        }
      }

      for (const rawStep of u.add_checklist) {
        const step = normalizeDraftChecklistItem(rawStep);
        if (!step.title) continue;
        addChecklistItem(db, target.id, step.title, step.done);
        checklistCount += 1;
      }
      updatedTasks.push(getNodeById(db, target.id) ?? target);
    }

    for (const ms of plan.create_milestones) {
      let targetProject: NodeRecord | null = validated.overrideProject;
      if (!targetProject && ms.target_project_ref?.trim()) {
        const normalizedRef = ms.target_project_ref.trim().replace(/^@/, "").toLowerCase();
        if (projectNode?.slug?.toLowerCase() === normalizedRef) {
          targetProject = projectNode;
        } else {
          targetProject = resolveProjectRef(db, ms.target_project_ref.trim());
        }
      } else if (!targetProject && projectNode) {
        targetProject = projectNode;
      }

      const areaKey = targetProject
        ? targetProject.area_key
        : normalizePlanAreaKey(config, opts.areaKeyOverride ?? ms.area_key);
      const createdMs = createMilestone(db, {
        area_key: areaKey,
        project_id: targetProject?.id ?? null,
        venue: ms.venue.trim(),
        phase: ms.phase,
        deadline_at: ms.deadline_at,
        timezone: ms.timezone || "local",
        source: "custom",
      });
      milestones.push(createdMs);
    }

    const resolveCreatedBlocker = (blocker: BlockerResolution): NodeRecord => {
      if (blocker.kind === "batch") {
        const node = createdTasks[blocker.index];
        if (!node) {
          throw new Error(`Batch dependency target index ${blocker.index} missing.`);
        }
        return node;
      }
      return blocker.node;
    };

    for (const edge of validated.createdDepEdges) {
      const owner = createdTasks[edge.ownerIdx];
      if (!owner) continue;
      const blocker = resolveCreatedBlocker(edge.blocker);
      addDependency(db, owner.id, blocker.id);
      linkedDeps.push({ nodeSeqId: owner.seq_id, blockerSeqId: blocker.seq_id });
    }

    for (const edge of validated.updateDepEdges) {
      const owner = validated.updateTargets[edge.ownerIdx];
      if (!owner) continue;
      const blocker = resolveCreatedBlocker(edge.blocker);
      addDependency(db, owner.id, blocker.id);
      linkedDeps.push({ nodeSeqId: owner.seq_id, blockerSeqId: blocker.seq_id });
    }

    if (opts.draftId) {
      db.query("UPDATE inbox_drafts SET status = 'accepted', resolved_at = ?1 WHERE id = ?2").run(
        new Date().toISOString(),
        opts.draftId,
      );
    }

    finishBatch?.();

    return {
      project: projectNode,
      reusedProject,
      createdStages,
      tasks: [...createdTasks, ...updatedTasks],
      createdTasks,
      updatedTasks,
      milestones,
      checklistCount,
      linkedDeps,
      spawnedRecurrenceSeqIds,
      undoableCount,
    };
  });

  return tx.immediate();
}

export function decomposeDraftToWritePlan(draft: DecomposeDraft, now: Date): StagedWritePlan {
  const createTasks: StagedTask[] = draft.tasks.map((taskDraft) => {
    const times = normalizeDraftTaskTimes(taskDraft, now);
    return {
      ...(taskDraft.client_id ? { client_id: taskDraft.client_id } : {}),
      title: taskDraft.title,
      area_key: taskDraft.area_key,
      target_project_ref: taskDraft.target_project_ref,
      target_stage_title: taskDraft.target_stage_title,
      kind: taskDraft.kind || "misc",
      priority: taskDraft.priority,
      status: taskDraft.status,
      due_at: times.due_at,
      scheduled_at: times.scheduled_at,
      defer_until: times.defer_until,
      external_ref: taskDraft.external_ref,
      blocker_note: taskDraft.blocker_note,
      recurrence: taskDraft.recurrence,
      notes: times.notes,
      checklist: taskDraft.checklist
        .map(normalizeDraftChecklistItem)
        .filter((item) => item.title.length > 0),
      blocked_by_refs: taskDraft.blocked_by_refs,
    };
  });

  const createMilestones: StagedMilestone[] = [];
  for (const msDraft of draft.milestones) {
    const deadlineAt = normalizeOptionalPlanTime(msDraft.deadline_at, now);
    if (!deadlineAt) {
      throw new Error(`Invalid milestone deadline "${msDraft.deadline_at}".`);
    }
    createMilestones.push({
      area_key: msDraft.area_key,
      target_project_ref: msDraft.target_project_ref,
      venue: msDraft.venue,
      phase: msDraft.phase,
      deadline_at: deadlineAt,
      timezone: msDraft.timezone || "local",
    });
  }

  return {
    note: draft.summary || null,
    create_project: draft.create_project
      ? {
          slug: draft.create_project.slug,
          title: draft.create_project.title,
          area_key: draft.create_project.area_key,
          notes: draft.create_project.notes ?? "",
          existing_seq_id: null,
          ...(draft.create_project.expected_project_id !== undefined
            ? { expected_project_id: draft.create_project.expected_project_id }
            : {}),
        }
      : null,
    create_tasks: createTasks,
    update_tasks: [],
    create_milestones: createMilestones,
    ...(draft.expected_refs ? { expected_refs: draft.expected_refs } : {}),
  };
}

export function updateProposalToWritePlan(
  db: Database,
  proposal: UpdateTaskProposal,
  now: Date,
): StagedWritePlan {
  const target = proposal.target_id?.trim()
    ? getNodeById(db, proposal.target_id.trim())
    : resolveNodeRef(db, proposal.ref);
  if (target?.node_type !== "task") {
    throw new Error(`Task not found for inbox update proposal: ${proposal.ref}`);
  }
  const input = proposal.patch;
  return {
    note: null,
    create_project: null,
    create_tasks: [],
    update_tasks: [
      {
        ref: proposal.ref,
        target_id: proposal.target_id?.trim() || target.id,
        target_seq_id: target.seq_id,
        target_title: target.title,
        target_area_key: target.area_key,
        current_status: target.status,
        ...(proposal.expected_revision ? { expected_revision: proposal.expected_revision } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.blocker_note !== undefined ? { blocker_note: input.blocker_note } : {}),
        ...(input.due_at !== undefined
          ? { due_at: normalizeOptionalPlanTime(input.due_at, now) }
          : {}),
        ...(input.defer_until !== undefined
          ? { defer_until: normalizeOptionalPlanTime(input.defer_until, now) }
          : {}),
        ...(input.scheduled_at !== undefined
          ? { scheduled_at: normalizeScheduleUpdate(input.scheduled_at, now) }
          : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        add_checklist: (input.add_checklist ?? [])
          .map(normalizeDraftChecklistItem)
          .filter((item) => item.title.length > 0),
        add_blocked_by_refs: input.add_blocked_by_refs ?? [],
      },
    ],
    create_milestones: [],
    ...(proposal.expected_refs ? { expected_refs: proposal.expected_refs } : {}),
  };
}

export function unifiedDraftToWritePlan(draft: WritePlanDraft, now: Date): StagedWritePlan {
  const decompose = decomposeDraftToWritePlan(
    {
      summary: draft.summary,
      suggested_area: draft.suggested_area,
      create_project: draft.create_project,
      tasks: draft.create_tasks,
      milestones: draft.create_milestones,
    },
    now,
  );
  const updateTasks: StagedUpdate[] = draft.update_tasks.map((u) => ({
    ref: u.ref,
    target_id: u.target_id ?? "",
    target_seq_id: u.target_seq_id ?? 0,
    target_title: u.target_title ?? u.ref,
    target_area_key: u.target_area_key ?? draft.suggested_area,
    current_status: u.current_status ?? "backlog",
    ...(u.expected_revision ? { expected_revision: u.expected_revision } : {}),
    ...(u.title !== undefined ? { title: u.title } : {}),
    ...(u.status !== undefined ? { status: u.status } : {}),
    ...(u.priority !== undefined ? { priority: u.priority } : {}),
    ...(u.blocker_note !== undefined ? { blocker_note: u.blocker_note } : {}),
    ...(u.due_at !== undefined ? { due_at: normalizeOptionalPlanTime(u.due_at, now) } : {}),
    ...(u.defer_until !== undefined
      ? { defer_until: normalizeOptionalPlanTime(u.defer_until, now) }
      : {}),
    ...(u.scheduled_at !== undefined
      ? { scheduled_at: normalizeScheduleUpdate(u.scheduled_at, now) }
      : {}),
    ...(u.notes !== undefined ? { notes: u.notes } : {}),
    add_checklist: u.add_checklist
      .map(normalizeDraftChecklistItem)
      .filter((item) => item.title.length > 0),
    add_blocked_by_refs: u.add_blocked_by_refs,
  }));

  return {
    note: draft.note ?? draft.summary,
    create_project: draft.create_project
      ? {
          slug: draft.create_project.slug,
          title: draft.create_project.title,
          area_key: draft.create_project.area_key,
          notes: draft.create_project.notes,
          existing_seq_id: draft.create_project.existing_seq_id,
          ...(draft.create_project.expected_project_id !== undefined
            ? { expected_project_id: draft.create_project.expected_project_id }
            : {}),
        }
      : null,
    create_tasks: decompose.create_tasks,
    update_tasks: updateTasks,
    create_milestones: decompose.create_milestones,
    ...(draft.expected_refs ? { expected_refs: draft.expected_refs } : {}),
  };
}

export function writePlanToInboxPayload(
  plan: StagedWritePlan,
  config: SlatuiConfig,
): {
  areaKey: string;
  summary: string;
  payload: Record<string, unknown>;
} {
  const suggestedArea = normalizePlanAreaKey(
    config,
    plan.create_project?.area_key ??
      plan.create_tasks[0]?.area_key ??
      plan.update_tasks[0]?.target_area_key ??
      plan.create_milestones[0]?.area_key,
  );
  const summary =
    plan.note?.trim() ||
    plan.create_project?.title ||
    plan.create_tasks[0]?.title ||
    (plan.update_tasks[0] ? `Update #${plan.update_tasks[0].target_seq_id}` : null) ||
    plan.create_milestones[0]?.venue ||
    "Staged changes";

  const hasCreates = Boolean(
    plan.create_project || plan.create_tasks.length > 0 || plan.create_milestones.length > 0,
  );

  // Single pure update keeps full compatibility with existing update_task drafts & UI.
  if (!hasCreates && plan.update_tasks.length === 1 && plan.update_tasks[0]) {
    const u = plan.update_tasks[0];
    return {
      areaKey: u.target_area_key,
      summary: `Update #${u.target_seq_id} "${u.target_title}"`,
      payload: {
        proposal_type: "update_task",
        ref: `#${u.target_seq_id}`,
        target_id: u.target_id,
        ...(u.expected_revision ? { expected_revision: u.expected_revision } : {}),
        ...(plan.expected_refs ? { expected_refs: plan.expected_refs } : {}),
        patch: {
          ...(u.title !== undefined ? { title: u.title } : {}),
          ...(u.status !== undefined ? { status: u.status } : {}),
          ...(u.priority !== undefined ? { priority: u.priority } : {}),
          ...(u.blocker_note !== undefined ? { blocker_note: u.blocker_note } : {}),
          ...(u.due_at !== undefined ? { due_at: u.due_at } : {}),
          ...(u.defer_until !== undefined ? { defer_until: u.defer_until } : {}),
          ...(u.scheduled_at !== undefined ? { scheduled_at: u.scheduled_at } : {}),
          ...(u.notes !== undefined ? { notes: u.notes } : {}),
          ...(u.add_checklist.length > 0 ? { add_checklist: u.add_checklist } : {}),
          ...(u.add_blocked_by_refs.length > 0
            ? { add_blocked_by_refs: u.add_blocked_by_refs }
            : {}),
        },
      },
    };
  }

  // Pure create/decompose plan keeps legacy DecomposeDraft shape (now preserving project notes).
  if (plan.update_tasks.length === 0) {
    return {
      areaKey: suggestedArea,
      summary,
      payload: {
        summary,
        suggested_area: suggestedArea,
        create_project: plan.create_project
          ? {
              area_key: plan.create_project.area_key,
              slug: plan.create_project.slug,
              title: plan.create_project.title,
              ...(plan.create_project.notes ? { notes: plan.create_project.notes } : {}),
              ...(plan.create_project.expected_project_id !== undefined
                ? { expected_project_id: plan.create_project.expected_project_id }
                : {}),
            }
          : null,
        tasks: plan.create_tasks.map((t) => ({
          ...(t.client_id ? { client_id: t.client_id } : {}),
          title: t.title,
          area_key: t.area_key,
          target_project_ref: t.target_project_ref,
          target_stage_title: t.target_stage_title,
          kind: t.kind,
          priority: t.priority,
          status: t.status,
          due_at: t.due_at,
          scheduled_at: t.scheduled_at,
          defer_until: t.defer_until,
          external_ref: t.external_ref,
          recurrence: t.recurrence,
          blocker_note: t.blocker_note,
          notes: t.notes,
          checklist: t.checklist,
          blocked_by_refs: t.blocked_by_refs,
        })),
        milestones: plan.create_milestones.map((ms) => ({
          area_key: ms.area_key,
          target_project_ref: ms.target_project_ref,
          venue: ms.venue,
          phase: ms.phase,
          deadline_at: ms.deadline_at,
          timezone: ms.timezone,
        })),
        ...(plan.expected_refs ? { expected_refs: plan.expected_refs } : {}),
      },
    };
  }

  // Mixed create+update or multi-update plans stay in ONE atomic Inbox draft row.
  return {
    areaKey: suggestedArea,
    summary,
    payload: {
      schema_version: WRITE_PLAN_SCHEMA_VERSION,
      proposal_type: "write_plan",
      summary,
      suggested_area: suggestedArea,
      note: plan.note,
      create_project: plan.create_project
        ? {
            area_key: plan.create_project.area_key,
            slug: plan.create_project.slug,
            title: plan.create_project.title,
            notes: plan.create_project.notes,
            existing_seq_id: plan.create_project.existing_seq_id,
            ...(plan.create_project.expected_project_id !== undefined
              ? { expected_project_id: plan.create_project.expected_project_id }
              : {}),
          }
        : null,
      create_tasks: plan.create_tasks.map((t) => ({
        ...(t.client_id ? { client_id: t.client_id } : {}),
        title: t.title,
        area_key: t.area_key,
        target_project_ref: t.target_project_ref,
        target_stage_title: t.target_stage_title,
        kind: t.kind,
        priority: t.priority,
        status: t.status,
        due_at: t.due_at,
        scheduled_at: t.scheduled_at,
        defer_until: t.defer_until,
        external_ref: t.external_ref,
        recurrence: t.recurrence,
        blocker_note: t.blocker_note,
        notes: t.notes,
        checklist: t.checklist,
        blocked_by_refs: t.blocked_by_refs,
      })),
      update_tasks: plan.update_tasks.map((u) => ({
        ref: `#${u.target_seq_id}`,
        target_id: u.target_id,
        target_seq_id: u.target_seq_id,
        target_title: u.target_title,
        target_area_key: u.target_area_key,
        current_status: u.current_status,
        ...(u.expected_revision ? { expected_revision: u.expected_revision } : {}),
        ...(u.title !== undefined ? { title: u.title } : {}),
        ...(u.status !== undefined ? { status: u.status } : {}),
        ...(u.priority !== undefined ? { priority: u.priority } : {}),
        ...(u.blocker_note !== undefined ? { blocker_note: u.blocker_note } : {}),
        ...(u.due_at !== undefined ? { due_at: u.due_at } : {}),
        ...(u.defer_until !== undefined ? { defer_until: u.defer_until } : {}),
        ...(u.scheduled_at !== undefined ? { scheduled_at: u.scheduled_at } : {}),
        ...(u.notes !== undefined ? { notes: u.notes } : {}),
        add_checklist: u.add_checklist,
        add_blocked_by_refs: u.add_blocked_by_refs,
      })),
      create_milestones: plan.create_milestones.map((ms) => ({
        area_key: ms.area_key,
        target_project_ref: ms.target_project_ref,
        venue: ms.venue,
        phase: ms.phase,
        deadline_at: ms.deadline_at,
        timezone: ms.timezone,
      })),
      ...(plan.expected_refs ? { expected_refs: plan.expected_refs } : {}),
    },
  };
}
