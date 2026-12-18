import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type {
  ConferenceCatalogRecord,
  MilestonePhase,
  MilestoneRecord,
  MilestoneStatus,
  ProjectSubmissionRecord,
  SubmissionStatus,
} from "../types.ts";
import { recordActivity } from "./activity.ts";
import { getCatalogById, watchConference } from "./conferences.ts";
import { getNodeById } from "./nodes.ts";

interface MilestoneRow {
  id: string;
  area_key: string;
  project_id: string | null;
  submission_id: string | null;
  venue: string;
  phase: MilestonePhase;
  label: string;
  deadline_at: string;
  timezone: string;
  source: "conference" | "custom";
  locked: number;
  status: MilestoneStatus;
  created_at: string;
  updated_at: string;
}

interface SubmissionRow {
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

export interface CreateMilestoneInput {
  area_key: string;
  project_id?: string | null;
  submission_id?: string | null;
  venue?: string;
  phase?: MilestonePhase;
  label?: string;
  deadline_at: string;
  timezone?: string;
  source?: "conference" | "custom";
  locked?: boolean;
  status?: MilestoneStatus;
}

export interface UpdateMilestonePatch {
  area_key?: string;
  venue?: string;
  phase?: MilestonePhase;
  label?: string;
  deadline_at?: string;
  timezone?: string;
  status?: MilestoneStatus;
  locked?: boolean;
}

export interface ListMilestonesOptions {
  areaKey?: string;
  projectId?: string;
  status?: MilestoneStatus;
  upcomingOnly?: boolean;
  nowIso?: string;
}

export interface BindConferenceOptions {
  note?: string;
  nowIso?: string;
}

export interface RetargetConferenceOptions {
  previousStatus?: "withdrawn" | "rejected";
  note?: string;
  nowIso?: string;
}

export interface BindConferenceResult {
  submission: ProjectSubmissionRecord;
  milestones: MilestoneRecord[];
}

export interface RetargetConferenceResult {
  previousSubmission: ProjectSubmissionRecord | null;
  skippedMilestoneCount: number;
  submission: ProjectSubmissionRecord;
  milestones: MilestoneRecord[];
}

export interface SyncBoundMilestonesResult {
  updated: number;
  created: number;
  skippedLocked: number;
}

function mapMilestoneRow(row: MilestoneRow): MilestoneRecord {
  return {
    ...row,
    locked: row.locked === 1,
  };
}

function mapSubmissionRow(row: SubmissionRow): ProjectSubmissionRecord {
  return {
    ...row,
    is_active: row.is_active === 1,
  };
}

function formatVenueLabel(catalog: ConferenceCatalogRecord): string {
  const shortYear = String(catalog.year).slice(-2);
  const roundSuffix =
    catalog.round_key !== "main" && catalog.round_label
      ? ` (${catalog.round_label})`
      : catalog.round_key !== "main"
        ? ` (${catalog.round_key})`
        : "";
  return `${catalog.conf_key} '${shortYear}${roundSuffix}`;
}

interface DerivedPhaseSpec {
  phase: MilestonePhase;
  label: string;
  deadline_at: string;
}

function derivePhasesFromCatalog(catalog: ConferenceCatalogRecord): DerivedPhaseSpec[] {
  const specs: DerivedPhaseSpec[] = [];
  if (catalog.abstract_at) {
    specs.push({ phase: "abstract", label: "Abstract", deadline_at: catalog.abstract_at });
  }
  if (catalog.deadline_at) {
    specs.push({ phase: "full", label: "Full Paper", deadline_at: catalog.deadline_at });
  }
  if (catalog.rebuttal_at) {
    specs.push({ phase: "rebuttal", label: "Rebuttal", deadline_at: catalog.rebuttal_at });
  }
  if (catalog.decision_at) {
    specs.push({ phase: "decision", label: "Decision", deadline_at: catalog.decision_at });
  }
  return specs;
}

export function createMilestone(db: Database, input: CreateMilestoneInput): MilestoneRecord {
  const now = new Date().toISOString();
  const id = randomUUID();
  const source = input.source ?? "custom";
  const locked = input.locked ?? false;
  const status = input.status ?? "upcoming";
  const phase = input.phase ?? "deadline";
  const timezone = input.timezone?.trim() || "local";
  const venue = input.venue?.trim() ?? "";
  const label = input.label?.trim() ?? "";

  let areaKey = input.area_key.trim() || "research";
  const projectId = input.project_id ?? null;
  if (projectId) {
    const project = getNodeById(db, projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }
    areaKey = project.area_key;
  }

  db.prepare(
    `INSERT INTO milestones (
      id, area_key, project_id, submission_id, venue, phase, label,
      deadline_at, timezone, source, locked, status, created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)`,
  ).run(
    id,
    areaKey,
    projectId,
    input.submission_id ?? null,
    venue,
    phase,
    label,
    input.deadline_at,
    timezone,
    source,
    locked ? 1 : 0,
    status,
    now,
  );

  const row = db.query<MilestoneRow, [string]>("SELECT * FROM milestones WHERE id = ?1").get(id);
  if (!row) {
    throw new Error("Failed to read back created milestone.");
  }
  return mapMilestoneRow(row);
}

export function updateMilestone(
  db: Database,
  id: string,
  patch: UpdateMilestonePatch,
): MilestoneRecord {
  const existing = db
    .query<MilestoneRow, [string]>("SELECT * FROM milestones WHERE id = ?1")
    .get(id);
  if (!existing) {
    throw new Error(`Milestone not found: ${id}`);
  }

  const now = new Date().toISOString();
  const nextLocked = patch.locked !== undefined ? patch.locked : true;

  db.prepare(
    `UPDATE milestones SET
      area_key = ?1,
      venue = ?2,
      phase = ?3,
      label = ?4,
      deadline_at = ?5,
      timezone = ?6,
      status = ?7,
      locked = ?8,
      updated_at = ?9
    WHERE id = ?10`,
  ).run(
    patch.area_key ?? existing.area_key,
    patch.venue ?? existing.venue,
    patch.phase ?? existing.phase,
    patch.label ?? existing.label,
    patch.deadline_at ?? existing.deadline_at,
    patch.timezone ?? existing.timezone,
    patch.status ?? existing.status,
    nextLocked ? 1 : 0,
    now,
    id,
  );

  const updated = db
    .query<MilestoneRow, [string]>("SELECT * FROM milestones WHERE id = ?1")
    .get(id);
  if (!updated) {
    throw new Error("Failed to read back updated milestone.");
  }
  return mapMilestoneRow(updated);
}

export function deleteMilestone(db: Database, id: string): boolean {
  const result = db.prepare("DELETE FROM milestones WHERE id = ?1").run(id);
  return result.changes > 0;
}

export function listMilestones(
  db: Database,
  options: ListMilestonesOptions = {},
): MilestoneRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];

  if (options.areaKey) {
    clauses.push("area_key = ?");
    params.push(options.areaKey);
  }
  if (options.projectId) {
    clauses.push("project_id = ?");
    params.push(options.projectId);
  }
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  } else if (options.upcomingOnly) {
    clauses.push("status = 'upcoming'");
  }
  if (options.upcomingOnly && options.nowIso) {
    clauses.push("deadline_at >= ?");
    params.push(options.nowIso);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .query<MilestoneRow, string[]>(`SELECT * FROM milestones ${where} ORDER BY deadline_at ASC`)
    .all(...params);
  return rows.map(mapMilestoneRow);
}

export function listProjectSubmissions(db: Database, projectId: string): ProjectSubmissionRecord[] {
  const rows = db
    .query<SubmissionRow, [string]>(
      `SELECT * FROM project_submissions
       WHERE project_id = ?1
       ORDER BY is_active DESC, created_at DESC`,
    )
    .all(projectId);
  return rows.map(mapSubmissionRow);
}

export function bindProjectToConference(
  db: Database,
  projectId: string,
  catalogId: string,
  opts: BindConferenceOptions = {},
): BindConferenceResult {
  const tx = db.transaction(() => {
    const project = getNodeById(db, projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }
    if (project.node_type !== "project") {
      throw new Error(`Node #${project.seq_id} is a ${project.node_type}, not a project.`);
    }

    const active = db
      .query<SubmissionRow, [string]>(
        "SELECT * FROM project_submissions WHERE project_id = ?1 AND is_active = 1 LIMIT 1",
      )
      .get(projectId);
    if (active) {
      throw new Error(
        `Project already bound to "${active.venue_label}". Use retargetProjectConference to switch venues.`,
      );
    }

    const catalog = getCatalogById(db, catalogId);
    if (!catalog) {
      throw new Error(`Conference catalog entry not found: ${catalogId}`);
    }

    const now = opts.nowIso ?? new Date().toISOString();
    const submissionId = randomUUID();
    const venueLabel = formatVenueLabel(catalog);

    db.prepare(
      `INSERT INTO project_submissions (
        id, project_id, catalog_id, venue_label, status, is_active, note, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, 'target', 1, ?5, ?6, ?6)`,
    ).run(submissionId, project.id, catalog.id, venueLabel, opts.note ?? "", now);

    const milestones: MilestoneRecord[] = [];
    for (const phaseSpec of derivePhasesFromCatalog(catalog)) {
      const msId = randomUUID();
      db.prepare(
        `INSERT INTO milestones (
          id, area_key, project_id, submission_id, venue, phase, label,
          deadline_at, timezone, source, locked, status, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'conference', 0, 'upcoming', ?10, ?10)`,
      ).run(
        msId,
        project.area_key,
        project.id,
        submissionId,
        venueLabel,
        phaseSpec.phase,
        phaseSpec.label,
        phaseSpec.deadline_at,
        catalog.timezone,
        now,
      );
      const row = db
        .query<MilestoneRow, [string]>("SELECT * FROM milestones WHERE id = ?1")
        .get(msId);
      if (row) milestones.push(mapMilestoneRow(row));
    }

    watchConference(db, catalog.conf_key);

    recordActivity(db, {
      node_id: project.id,
      area_key: project.area_key,
      action: "bind",
      payload: {
        submission_id: submissionId,
        catalog_id: catalog.id,
        venue_label: venueLabel,
        milestone_count: milestones.length,
      },
      created_at: now,
    });

    const subRow = db
      .query<SubmissionRow, [string]>("SELECT * FROM project_submissions WHERE id = ?1")
      .get(submissionId);
    if (!subRow) {
      throw new Error("Failed to read back created submission.");
    }

    return {
      submission: mapSubmissionRow(subRow),
      milestones,
    };
  });

  return tx();
}

export function retargetProjectConference(
  db: Database,
  projectId: string,
  newCatalogId: string,
  opts: RetargetConferenceOptions = {},
): RetargetConferenceResult {
  const tx = db.transaction(() => {
    const project = getNodeById(db, projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }
    if (project.node_type !== "project") {
      throw new Error(`Node #${project.seq_id} is a ${project.node_type}, not a project.`);
    }

    const newCatalog = getCatalogById(db, newCatalogId);
    if (!newCatalog) {
      throw new Error(`Conference catalog entry not found: ${newCatalogId}`);
    }

    const now = opts.nowIso ?? new Date().toISOString();
    const prevRow = db
      .query<SubmissionRow, [string]>(
        "SELECT * FROM project_submissions WHERE project_id = ?1 AND is_active = 1 LIMIT 1",
      )
      .get(projectId);

    let skippedMilestoneCount = 0;
    let previousSubmission: ProjectSubmissionRecord | null = null;

    if (prevRow) {
      const prevStatus: SubmissionStatus = opts.previousStatus ?? "withdrawn";
      db.prepare(
        `UPDATE project_submissions
         SET is_active = 0, status = ?1, updated_at = ?2
         WHERE id = ?3`,
      ).run(prevStatus, now, prevRow.id);

      const skipRes = db
        .prepare(
          `UPDATE milestones
           SET status = 'skipped', updated_at = ?1
           WHERE submission_id = ?2
             AND source = 'conference'
             AND status = 'upcoming'`,
        )
        .run(now, prevRow.id);
      skippedMilestoneCount = skipRes.changes;

      const updatedPrev = db
        .query<SubmissionRow, [string]>("SELECT * FROM project_submissions WHERE id = ?1")
        .get(prevRow.id);
      previousSubmission = updatedPrev ? mapSubmissionRow(updatedPrev) : null;
    }

    const submissionId = randomUUID();
    const venueLabel = formatVenueLabel(newCatalog);

    db.prepare(
      `INSERT INTO project_submissions (
        id, project_id, catalog_id, venue_label, status, is_active, note, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, 'target', 1, ?5, ?6, ?6)`,
    ).run(submissionId, project.id, newCatalog.id, venueLabel, opts.note ?? "", now);

    const milestones: MilestoneRecord[] = [];
    for (const phaseSpec of derivePhasesFromCatalog(newCatalog)) {
      const msId = randomUUID();
      db.prepare(
        `INSERT INTO milestones (
          id, area_key, project_id, submission_id, venue, phase, label,
          deadline_at, timezone, source, locked, status, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'conference', 0, 'upcoming', ?10, ?10)`,
      ).run(
        msId,
        project.area_key,
        project.id,
        submissionId,
        venueLabel,
        phaseSpec.phase,
        phaseSpec.label,
        phaseSpec.deadline_at,
        newCatalog.timezone,
        now,
      );
      const row = db
        .query<MilestoneRow, [string]>("SELECT * FROM milestones WHERE id = ?1")
        .get(msId);
      if (row) milestones.push(mapMilestoneRow(row));
    }

    watchConference(db, newCatalog.conf_key);

    recordActivity(db, {
      node_id: project.id,
      area_key: project.area_key,
      action: "retarget",
      payload: {
        previous_submission_id: previousSubmission?.id ?? null,
        previous_venue: previousSubmission?.venue_label ?? null,
        new_submission_id: submissionId,
        new_venue: venueLabel,
        skipped_milestones: skippedMilestoneCount,
      },
      created_at: now,
    });

    const newSubRow = db
      .query<SubmissionRow, [string]>("SELECT * FROM project_submissions WHERE id = ?1")
      .get(submissionId);
    if (!newSubRow) {
      throw new Error("Failed to read back retargeted submission.");
    }

    return {
      previousSubmission,
      skippedMilestoneCount,
      submission: mapSubmissionRow(newSubRow),
      milestones,
    };
  });

  return tx();
}

export function syncBoundMilestonesForCatalog(
  db: Database,
  catalogRow: ConferenceCatalogRecord,
  nowIso: string = new Date().toISOString(),
): SyncBoundMilestonesResult {
  const submissions = db
    .query<{ id: string; project_id: string; area_key: string }, [string]>(
      `SELECT ps.id, ps.project_id, n.area_key
       FROM project_submissions ps
       JOIN nodes n ON n.id = ps.project_id
       WHERE ps.is_active = 1 AND ps.catalog_id = ?1`,
    )
    .all(catalogRow.id);

  if (submissions.length === 0) {
    return { updated: 0, created: 0, skippedLocked: 0 };
  }

  const venueLabel = formatVenueLabel(catalogRow);
  const phases = derivePhasesFromCatalog(catalogRow);
  let updated = 0;
  let created = 0;
  let skippedLocked = 0;

  for (const sub of submissions) {
    const existingRows = db
      .query<MilestoneRow, [string]>(
        "SELECT * FROM milestones WHERE submission_id = ?1 AND source = 'conference'",
      )
      .all(sub.id);
    const byPhase = new Map(existingRows.map((row) => [row.phase, row]));

    for (const spec of phases) {
      const existing = byPhase.get(spec.phase);
      if (!existing) {
        db.prepare(
          `INSERT INTO milestones (
            id, area_key, project_id, submission_id, venue, phase, label,
            deadline_at, timezone, source, locked, status, created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'conference', 0, 'upcoming', ?10, ?10)`,
        ).run(
          randomUUID(),
          sub.area_key,
          sub.project_id,
          sub.id,
          venueLabel,
          spec.phase,
          spec.label,
          spec.deadline_at,
          catalogRow.timezone,
          nowIso,
        );
        created += 1;
        continue;
      }

      if (existing.locked === 1) {
        skippedLocked += 1;
        continue;
      }

      if (
        existing.deadline_at !== spec.deadline_at ||
        existing.timezone !== catalogRow.timezone ||
        existing.venue !== venueLabel
      ) {
        db.prepare(
          `UPDATE milestones
           SET deadline_at = ?1, timezone = ?2, venue = ?3, updated_at = ?4
           WHERE id = ?5 AND locked = 0`,
        ).run(spec.deadline_at, catalogRow.timezone, venueLabel, nowIso, existing.id);
        updated += 1;
      }
    }
  }

  return { updated, created, skippedLocked };
}
