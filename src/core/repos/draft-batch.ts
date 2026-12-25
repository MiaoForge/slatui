import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { markActivityUndone, recordActivity } from "./activity.ts";

const ids = z.array(z.string());
const Batch = z.object({
  nodes: ids,
  steps: ids,
  milestones: ids,
  logs: ids,
  draft: z.string().nullable(),
  before: z.record(z.string(), z.union([z.string(), z.number(), z.null()])).nullable(),
  digest: z.string(),
});
type BatchData = Omit<z.infer<typeof Batch>, "digest">;

// Include all cascade edges. A later child, dependency, submission or checklist
// edit must prevent deletion even if the node's updated_at did not change.
function fingerprint(db: Database, b: BatchData) {
  const nodes = JSON.stringify([...b.nodes, ...(b.before ? [b.before.id] : [])]);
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
export function beginDraftBatch(db: Database, draft: string | null = null, target?: string) {
  const before = target
    ? db
        .query<Record<string, string | number | null>, [string]>("SELECT * FROM nodes WHERE id=?")
        .get(target)
    : null;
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
  return () => {
    const batch = {
      nodes: nodes(),
      steps: steps(),
      milestones: milestones(),
      logs: logs(),
      draft,
      before,
    };
    if (!before && !draft && !batch.nodes.length && !batch.milestones.length) return;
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
  for (const id of b.steps) db.query("DELETE FROM checklists WHERE id=?").run(id);
  for (const id of b.milestones) db.query("DELETE FROM milestones WHERE id=?").run(id);
  for (const id of b.nodes) db.query("DELETE FROM nodes WHERE id=?").run(id);
  if (b.before) {
    const row = b.before;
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
    db.query(`UPDATE nodes SET ${fields.map((f) => `${f}=?`).join(",")} WHERE id=?`).run(
      ...fields.map((f) => row[f] ?? null),
      String(row.id),
    );
  }
  if (b.draft)
    db.query("UPDATE inbox_drafts SET status='pending',resolved_at=NULL WHERE id=?").run(b.draft);
  for (const id of b.logs) markActivityUndone(db, id);
  return true;
}
