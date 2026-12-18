import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ActivityLogRecord } from "../types.ts";

interface ActivityLogRow {
  id: string;
  node_id: string | null;
  area_key: string | null;
  action: string;
  payload_json: string;
  created_at: string;
}

export interface RecordActivityInput {
  node_id: string | null;
  area_key?: string | null;
  action: string;
  payload?: Record<string, unknown>;
  created_at?: string;
}

export interface ListActivityOptions {
  limit?: number;
  areaKey?: string;
  sinceIso?: string;
}

function parsePayload(raw: string): Record<string, unknown> {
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

function mapActivityRow(row: ActivityLogRow): ActivityLogRecord {
  return {
    id: row.id,
    node_id: row.node_id,
    area_key: row.area_key,
    action: row.action,
    payload: parsePayload(row.payload_json),
    created_at: row.created_at,
  };
}

export function recordActivity(db: Database, input: RecordActivityInput): ActivityLogRecord {
  const id = randomUUID();
  const createdAt = input.created_at ?? new Date().toISOString();
  const payload = input.payload ?? {};
  const payloadJson = JSON.stringify(payload);
  const areaKey = input.area_key ?? null;

  db.prepare(
    `INSERT INTO activity_logs (id, node_id, area_key, action, payload_json, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
  ).run(id, input.node_id, areaKey, input.action, payloadJson, createdAt);

  return {
    id,
    node_id: input.node_id,
    area_key: areaKey,
    action: input.action,
    payload,
    created_at: createdAt,
  };
}

export function listRecentActivity(
  db: Database,
  options: ListActivityOptions = {},
): ActivityLogRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (options.areaKey) {
    clauses.push("area_key = ?");
    params.push(options.areaKey);
  }
  if (options.sinceIso) {
    clauses.push("created_at >= ?");
    params.push(options.sinceIso);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = options.limit ?? 50;
  params.push(limit);

  const rows = db
    .query<ActivityLogRow, Array<string | number>>(
      `SELECT id, node_id, area_key, action, payload_json, created_at
       FROM activity_logs
       ${where}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(...params);

  return rows.map(mapActivityRow);
}

export function markActivityUndone(db: Database, id: string): boolean {
  const row = db
    .query<{ payload_json: string }, [string]>(
      "SELECT payload_json FROM activity_logs WHERE id = ?1",
    )
    .get(id);
  if (!row) {
    return false;
  }

  const nextPayload = {
    ...parsePayload(row.payload_json),
    undone: true,
    undone_at: new Date().toISOString(),
  };

  const result = db
    .prepare("UPDATE activity_logs SET payload_json = ?1 WHERE id = ?2")
    .run(JSON.stringify(nextPayload), id);
  return result.changes > 0;
}
