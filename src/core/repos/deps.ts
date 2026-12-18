import type { Database } from "bun:sqlite";
import type { NodeRecord } from "../types.ts";
import { mapNodeRow, type NodeRow } from "./node-mapper.ts";

export class DependencyCycleError extends Error {
  constructor(nodeId: string, blockerId: string) {
    super(`Adding dependency (${nodeId} blocked by ${blockerId}) would introduce a cycle.`);
    this.name = "DependencyCycleError";
  }
}

function wouldCreateCycle(db: Database, nodeId: string, blockerId: string): boolean {
  if (nodeId === blockerId) {
    return true;
  }

  const visited = new Set<string>();
  const stack: string[] = [blockerId];
  const findBlockers = db.prepare<{ blocker_id: string }, [string]>(
    "SELECT blocker_id FROM node_dependencies WHERE node_id = ?1",
  );

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current)) {
      continue;
    }
    if (current === nodeId) {
      return true;
    }
    visited.add(current);
    for (const row of findBlockers.all(current)) {
      if (!visited.has(row.blocker_id)) {
        stack.push(row.blocker_id);
      }
    }
  }

  return false;
}

export function addDependency(db: Database, nodeId: string, blockerId: string): void {
  const tx = db.transaction(() => {
    if (nodeId === blockerId) {
      throw new DependencyCycleError(nodeId, blockerId);
    }

    const nodeExists = db
      .query<{ id: string }, [string]>("SELECT id FROM nodes WHERE id = ?1")
      .get(nodeId);
    if (!nodeExists) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    const blockerExists = db
      .query<{ id: string }, [string]>("SELECT id FROM nodes WHERE id = ?1")
      .get(blockerId);
    if (!blockerExists) {
      throw new Error(`Blocker node not found: ${blockerId}`);
    }

    if (wouldCreateCycle(db, nodeId, blockerId)) {
      throw new DependencyCycleError(nodeId, blockerId);
    }

    db.prepare(
      `INSERT OR IGNORE INTO node_dependencies (node_id, blocker_id, created_at)
       VALUES (?1, ?2, ?3)`,
    ).run(nodeId, blockerId, new Date().toISOString());
  });

  tx();
}

export function removeDependency(db: Database, nodeId: string, blockerId: string): boolean {
  const result = db
    .prepare("DELETE FROM node_dependencies WHERE node_id = ?1 AND blocker_id = ?2")
    .run(nodeId, blockerId);
  return result.changes > 0;
}

export function listBlockers(db: Database, nodeId: string): NodeRecord[] {
  const rows = db
    .query<NodeRow, [string]>(
      `SELECT n.*
       FROM node_dependencies d
       JOIN nodes n ON n.id = d.blocker_id
       WHERE d.node_id = ?1
       ORDER BY n.seq_id ASC`,
    )
    .all(nodeId);
  return rows.map(mapNodeRow);
}

export function listDependents(db: Database, nodeId: string): NodeRecord[] {
  const rows = db
    .query<NodeRow, [string]>(
      `SELECT n.*
       FROM node_dependencies d
       JOIN nodes n ON n.id = d.node_id
       WHERE d.blocker_id = ?1
       ORDER BY n.seq_id ASC`,
    )
    .all(nodeId);
  return rows.map(mapNodeRow);
}

export function countUnresolvedBlockers(db: Database, nodeId: string): number {
  const row = db
    .query<{ count: number }, [string]>(
      `SELECT COUNT(*) AS count
       FROM node_dependencies d
       JOIN nodes n ON n.id = d.blocker_id
       WHERE d.node_id = ?1
         AND n.status != 'done'
         AND n.archived_at IS NULL`,
    )
    .get(nodeId);
  return row?.count ?? 0;
}
