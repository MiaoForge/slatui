import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ChecklistItem, ChecklistProgress } from "../types.ts";

interface ChecklistRow {
  id: string;
  node_id: string;
  title: string;
  done: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface UpdateChecklistPatch {
  title?: string;
  done?: boolean;
  sort_order?: number;
}

function mapChecklistRow(row: ChecklistRow): ChecklistItem {
  return {
    id: row.id,
    node_id: row.node_id,
    title: row.title,
    done: row.done === 1,
    sort_order: row.sort_order,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listChecklists(db: Database, nodeId: string): ChecklistItem[] {
  const rows = db
    .query<ChecklistRow, [string]>(
      `SELECT id, node_id, title, done, sort_order, created_at, updated_at
       FROM checklists
       WHERE node_id = ?1
       ORDER BY sort_order ASC, created_at ASC`,
    )
    .all(nodeId);
  return rows.map(mapChecklistRow);
}

export function addChecklistItem(
  db: Database,
  nodeId: string,
  title: string,
  done = false,
): ChecklistItem {
  const trimmed = title.trim();
  if (!trimmed) {
    throw new Error("Checklist item title cannot be empty.");
  }

  const maxRow = db
    .query<{ max_order: number | null }, [string]>(
      "SELECT MAX(sort_order) AS max_order FROM checklists WHERE node_id = ?1",
    )
    .get(nodeId);
  const sortOrder = (maxRow?.max_order ?? 0) + 100;
  const now = new Date().toISOString();
  const id = randomUUID();
  const doneInt = done ? 1 : 0;

  db.prepare(
    `INSERT INTO checklists (id, node_id, title, done, sort_order, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
  ).run(id, nodeId, trimmed, doneInt, sortOrder, now);

  return {
    id,
    node_id: nodeId,
    title: trimmed,
    done,
    sort_order: sortOrder,
    created_at: now,
    updated_at: now,
  };
}

export function toggleChecklistItem(db: Database, id: string): ChecklistItem {
  const existing = db
    .query<ChecklistRow, [string]>(
      `SELECT id, node_id, title, done, sort_order, created_at, updated_at
       FROM checklists
       WHERE id = ?1`,
    )
    .get(id);
  if (!existing) {
    throw new Error(`Checklist item not found: ${id}`);
  }

  const nextDone = existing.done === 1 ? 0 : 1;
  const now = new Date().toISOString();

  db.prepare("UPDATE checklists SET done = ?1, updated_at = ?2 WHERE id = ?3").run(
    nextDone,
    now,
    id,
  );

  return {
    ...mapChecklistRow(existing),
    done: nextDone === 1,
    updated_at: now,
  };
}

export function updateChecklistItem(
  db: Database,
  id: string,
  patch: UpdateChecklistPatch,
): ChecklistItem {
  const existing = db
    .query<ChecklistRow, [string]>(
      `SELECT id, node_id, title, done, sort_order, created_at, updated_at
       FROM checklists
       WHERE id = ?1`,
    )
    .get(id);
  if (!existing) {
    throw new Error(`Checklist item not found: ${id}`);
  }

  const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
  if (!nextTitle) {
    throw new Error("Checklist item title cannot be empty.");
  }
  const nextDone = patch.done !== undefined ? (patch.done ? 1 : 0) : existing.done;
  const nextSort = patch.sort_order ?? existing.sort_order;
  const now = new Date().toISOString();

  db.prepare(
    "UPDATE checklists SET title = ?1, done = ?2, sort_order = ?3, updated_at = ?4 WHERE id = ?5",
  ).run(nextTitle, nextDone, nextSort, now, id);

  return {
    id: existing.id,
    node_id: existing.node_id,
    title: nextTitle,
    done: nextDone === 1,
    sort_order: nextSort,
    created_at: existing.created_at,
    updated_at: now,
  };
}

export function deleteChecklistItem(db: Database, id: string): boolean {
  const result = db.prepare("DELETE FROM checklists WHERE id = ?1").run(id);
  return result.changes > 0;
}

export function getChecklistProgress(db: Database, nodeId: string): ChecklistProgress {
  const row = db
    .query<{ total: number; done: number | null }, [string]>(
      "SELECT COUNT(*) AS total, SUM(done) AS done FROM checklists WHERE node_id = ?1",
    )
    .get(nodeId);
  return {
    done: row?.done ?? 0,
    total: row?.total ?? 0,
  };
}
