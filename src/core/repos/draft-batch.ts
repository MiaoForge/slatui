import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { markActivityUndone, recordActivity } from "./activity.ts";

const ids = z.array(z.string());
const nodeRowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
const depEdgeSchema = z.object({ node_id: z.string(), blocker_id: z.string() });
const Batch = z.object({
  nodes: ids,
  steps: ids,
  milestones: ids,
  logs: ids,
  deps: z.array(depEdgeSchema).optional(),
  draft: z.string().nullable(),
  before: nodeRowSchema.nullable(),
  befores: z.array(nodeRowSchema).optional(),
  digest: z.string(),
});
type BatchData = Omit<z.infer<typeof Batch>, "digest">;

function collectBeforeRows(
  b: Pick<BatchData, "before" | "befores">,
): Array<Record<string, string | number | null>> {
  if (b.befores && b.befores.length > 0) return b.befores;
  return b.before ? [b.before] : [];
}

// Include all cascade edges. A later child, dependency, submission or checklist
// edit must prevent deletion even if the node's updated_at did not change.
function fingerprint(db: Database, b: BatchData) {
  const beforeIds = collectBeforeRows(b).map((r) => r.id);
  const nodes = JSON.stringify([...b.nodes, ...beforeIds]);
  const members = "SELECT value FROM json_each(?1)";
  const hash = createHash("sha256");
  for (const query of [
    `SELECT * FROM nodes WHERE id IN (${members}) OR parent_id IN (${members})`,
    `SELECT * FROM checklists WHERE node_id IN (${members})`,
    `SELECT * FROM project_submissions WHERE project_id IN (${members})`,
    `SELECT * FROM node_dependencies WHERE node_id IN (${members}) OR blocker_id IN (${members})`,
  ]) {
    hash.update(JSON.stringify(db.query(`${query} ORDER BY rowid`).all(nodes)));
  }
  hash.update(
    JSON.stringify(
      db
        .query(
          `SELECT * FROM milestones WHERE project_id IN (${members}) OR id IN (SELECT value FROM json_each(?2)) ORDER BY id`,
        )
        .all(nodes, JSON.stringify(b.milestones)),
    ),
  );
  if (b.draft)
    hash.update(JSON.stringify(db.query("SELECT * FROM inbox_drafts WHERE id=?").get(b.draft)));
  return hash.digest("hex");
}

// Called inside the same SQLite transaction as the mutations. Rowids delimit
// inserts only within this transaction. Persist stable UUIDs for later undo.
export function beginDraftBatch(
  db: Database,
  draft: string | null = null,
  target?: string | string[],
) {
  const targetIds = Array.from(
    new Set(Array.isArray(target) ? target.filter(Boolean) : target ? [target] : []),
  );
  const beforeRows = targetIds
    .map((id) =>
      db
        .query<Record<string, string | number | null>, [string]>("SELECT * FROM nodes WHERE id=?")
        .get(id),
    )
    .filter((row): row is Record<string, string | number | null> => row !== null);
  const before = beforeRows.length === 1 ? (beforeRows[0] ?? null) : null;
  const befores = beforeRows.length > 1 ? beforeRows : undefined;
  function inserted(table: string) {
    const marker =
      db.query<{ last: number }, []>(`SELECT COALESCE(MAX(rowid),0) AS last FROM ${table}`).get()
        ?.last ?? 0;
    return () =>
      db
        .query<{ id: string }, [number]>(`SELECT id FROM ${table} WHERE rowid>?`)
        .all(marker)
        .map((row) => row.id);
  }
  const nodes = inserted("nodes"),
    steps = inserted("checklists"),
    milestones = inserted("milestones"),
    logs = inserted("activity_logs");
  const depsMarker =
    db
      .query<{ last: number }, []>("SELECT COALESCE(MAX(rowid),0) AS last FROM node_dependencies")
      .get()?.last ?? 0;
  return () => {
    const addedDeps = db
      .query<{ node_id: string; blocker_id: string }, [number]>(
        "SELECT node_id, blocker_id FROM node_dependencies WHERE rowid > ?1",
      )
      .all(depsMarker);
    const batch: BatchData = {
      nodes: nodes(),
      steps: steps(),
      milestones: milestones(),
      logs: logs(),
      ...(addedDeps.length > 0 ? { deps: addedDeps } : {}),
      draft,
      before,
      ...(befores ? { befores } : {}),
    };
    if (
      beforeRows.length === 0 &&
      !draft &&
      !batch.nodes.length &&
      !batch.milestones.length &&
      addedDeps.length === 0
    ) {
      return;
    }
    for (const id of batch.logs)
      db.query(
        "UPDATE activity_logs SET payload_json=json_set(payload_json,'$.draft_member',1) WHERE id=?",
      ).run(id);
    recordActivity(db, {
      action: "apply_draft",
      node_id: null,
      payload: { ...batch, digest: fingerprint(db, batch) },
    });
  };
}

export function undoDraftBatch(db: Database, payload: Record<string, unknown>) {
  const b = Batch.parse(payload);
  if (fingerprint(db, b) !== b.digest) return false;
  for (const dep of b.deps ?? []) {
    db.query("DELETE FROM node_dependencies WHERE node_id = ?1 AND blocker_id = ?2").run(
      dep.node_id,
      dep.blocker_id,
    );
  }
  for (const id of b.steps) db.query("DELETE FROM checklists WHERE id=?").run(id);
  for (const id of b.milestones) db.query("DELETE FROM milestones WHERE id=?").run(id);
  for (const id of b.nodes) db.query("DELETE FROM nodes WHERE id=?").run(id);
  const beforeRows = collectBeforeRows(b);
  if (beforeRows.length > 0) {
    const fields = [
      "title",
      "notes",
      "priority",
      "status",
      "blocker_note",
      "due_at",
      "defer_until",
      "scheduled_at",
      "waiting_since",
      "started_at",
      "completed_at",
      "updated_at",
    ];
    for (const row of beforeRows) {
      db.query(`UPDATE nodes SET ${fields.map((f) => `${f}=?`).join(",")} WHERE id=?`).run(
        ...fields.map((f) => row[f] ?? null),
        String(row.id),
      );
    }
  }
  if (b.draft)
    db.query("UPDATE inbox_drafts SET status='pending',resolved_at=NULL WHERE id=?").run(b.draft);
  for (const id of b.logs) markActivityUndone(db, id);
  return true;
}
