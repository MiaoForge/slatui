import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { addChecklistItem, deleteChecklistItem, updateChecklistItem } from "./repos/checklists.ts";
import {
  getNodeById,
  getNodeDetail,
  moveNodeStatus,
  resolveNodeRef,
  type UpdateNodePatch,
  updateNode,
} from "./repos/nodes.ts";
import { parseTimeInput } from "./services/time.ts";
import type { ChecklistItem, NodeDetail, NodeLink, NodeRecord } from "./types.ts";

export const CARD_YAML_SCHEMA_VERSION = 1;

const CardYamlLinkSchema = z
  .object({
    label: z.string().trim().min(1),
    kind: z.enum(["url", "path", "repo", "pr", "issue", "doc", "wandb", "pdf"]),
    target: z.string().trim().min(1),
  })
  .strict();

const CardYamlChecklistItemSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1),
    done: z.boolean(),
  })
  .strict();

const CardYamlReadonlySchema = z
  .object({
    area_key: z.string().min(1),
    project: z.string().nullable(),
    stage: z.string().nullable(),
    privacy: z.enum(["private", "public"]),
    blocked_by: z.array(z.string()),
    blocking: z.array(z.string()),
    archived_at: z.string().nullable(),
  })
  .strict();

export const CardYamlSchema = z
  .object({
    schema_version: z.literal(CARD_YAML_SCHEMA_VERSION),
    revision: z.string().regex(/^[0-9a-f]{64}$/, "must be a 64-character SHA-256 hex digest"),
    node_id: z.string().min(1),
    seq_id: z.number().int().positive(),
    node_type: z.enum(["task", "project", "stage"]),
    readonly: CardYamlReadonlySchema,
    title: z.string().trim().min(1),
    kind: z.string().trim().min(1),
    priority: z.enum(["low", "med", "high", "urgent"]),
    status: z.enum(["backlog", "in_progress", "waiting", "done"]),
    scheduled_at: z.string().nullable(),
    due_at: z.string().nullable(),
    defer_until: z.string().nullable(),
    blocker_note: z.string().nullable(),
    external_ref: z.string().nullable(),
    recurrence: z.enum(["daily", "weekly", "monthly", "yearly"]).nullable(),
    tags: z.array(z.string()),
    links: z.array(CardYamlLinkSchema),
    checklist: z.array(CardYamlChecklistItemSchema),
    notes: z.string(),
  })
  .strict();

export type CardYamlDocument = z.infer<typeof CardYamlSchema>;

export class CardConflictError extends Error {
  constructor(seqId: number) {
    super(
      `Card #${seqId} changed since this file was exported. Export the latest version to a different path (\`slt card export '#${seqId}' -o <other.yaml>\`), merge manually, and re-apply. Neither SQLite nor your YAML file was modified.`,
    );
    this.name = "CardConflictError";
  }
}

export interface CardCheckResult {
  node: NodeRecord;
  isNoOp: boolean;
  changedFields: string[];
  statusChanged: boolean;
  checklistAdded: number;
  checklistUpdated: number;
  checklistDeleted: number;
  checklistReordered: boolean;
  normalizedTimes: {
    scheduled_at: string | null;
    due_at: string | null;
    defer_until: string | null;
  };
  patch: UpdateNodePatch;
}

export interface CardApplyResult extends CardCheckResult {
  applied: boolean;
  spawnedSeqId: number | null;
}

function buildReadonlySnapshot(detail: NodeDetail): CardYamlDocument["readonly"] {
  const project = detail.ancestors.find((a) => a.node_type === "project") ?? null;
  const stage = detail.ancestors.find((a) => a.node_type === "stage") ?? null;
  const fmtRefs = (nodes: NodeRecord[]) =>
    nodes
      .map((n) => ({ seq: n.seq_id, text: `#${n.seq_id} ${n.title}` }))
      .sort((a, b) => a.seq - b.seq)
      .map((entry) => entry.text);

  return {
    area_key: detail.node.area_key,
    project: project
      ? `${project.slug ? `@${project.slug}` : `#${project.seq_id}`} ${project.title}`
      : null,
    stage: stage ? stage.title : null,
    privacy: detail.node.privacy,
    blocked_by: fmtRefs(detail.blockers),
    blocking: fmtRefs(detail.dependents),
    archived_at: detail.node.archived_at,
  };
}

function buildEditablePayload(detail: NodeDetail) {
  const node = detail.node;
  return {
    title: node.title,
    kind: node.kind,
    priority: node.priority,
    status: node.status,
    scheduled_at: node.scheduled_at,
    due_at: node.due_at,
    defer_until: node.defer_until,
    blocker_note: node.blocker_note,
    external_ref: node.external_ref,
    recurrence: node.recurrence,
    tags: [...node.tags],
    links: node.links.map((link) => ({ ...link })),
    checklist: detail.checklists.map((item) => ({
      id: item.id,
      title: item.title,
      done: item.done,
    })),
    notes: node.notes,
  };
}

export function computeCardRevision(detail: NodeDetail): string {
  const node = detail.node;
  const canonical = {
    schema_version: CARD_YAML_SCHEMA_VERSION,
    node_id: node.id,
    seq_id: node.seq_id,
    node_type: node.node_type,
    readonly: buildReadonlySnapshot(detail),
    ...buildEditablePayload(detail),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function normalizeEditableString(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const ABSOLUTE_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ABSOLUTE_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)$/;

function normalizeCardTime(
  raw: string | null,
  currentIso: string | null,
  field: "scheduled_at" | "due_at" | "defer_until",
): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${field}: empty string is not allowed (use null to clear).`);
  }
  if (currentIso !== null && trimmed === currentIso) {
    return currentIso;
  }
  if (ABSOLUTE_DATE_ONLY_RE.test(trimmed)) {
    if (field === "scheduled_at") {
      throw new Error(
        `Invalid scheduled_at "${raw}": include an explicit clock time (e.g. "2027-01-15 17:00" or ISO8601 with timezone).`,
      );
    }
    return parseTimeInput(trimmed);
  }
  if (!ABSOLUTE_DATETIME_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${field} "${raw}": use an absolute date/time (e.g. "2027-01-15 17:00" or ISO8601 with timezone)${field === "scheduled_at" ? "" : ' or "YYYY-MM-DD"'}.`,
    );
  }
  return parseTimeInput(trimmed);
}

function equalJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function buildCardYamlDocument(detail: NodeDetail): CardYamlDocument {
  const node = detail.node;
  return {
    schema_version: CARD_YAML_SCHEMA_VERSION,
    revision: computeCardRevision(detail),
    node_id: node.id,
    seq_id: node.seq_id,
    node_type: node.node_type,
    readonly: buildReadonlySnapshot(detail),
    ...buildEditablePayload(detail),
  };
}

export function exportCardYaml(
  db: Database,
  ref: string,
): { doc: CardYamlDocument; yaml: string; node: NodeRecord } {
  return db.transaction(() => {
    const found = resolveNodeRef(db, ref);
    if (!found) {
      throw new Error(`Card not found: ${ref}`);
    }
    const detail = getNodeDetail(db, found.id);
    if (!detail) {
      throw new Error(`Card detail unavailable: ${ref}`);
    }
    const doc = buildCardYamlDocument(detail);
    const header = [
      `# slatui card YAML v${CARD_YAML_SCHEMA_VERSION} (#${doc.seq_id})`,
      "# SQLite is the single source of truth. Apply edits with: slt card apply <file>",
      "# Do NOT edit schema_version, revision, node_id, seq_id, node_type, or readonly fields.",
      "# Keep checklist item `id` values for existing items; omit `id` when adding a new item.",
      "# Times: use ISO8601 with timezone or YYYY-MM-DD HH:mm; scheduled_at requires a clock time.",
      "# If another writer modifies this card before apply, both SQLite and this file stay intact.",
      "",
    ].join("\n");
    return {
      doc,
      yaml: header + stringify(doc, { lineWidth: 100 }),
      node: detail.node,
    };
  })();
}

export function parseCardYaml(raw: string): CardYamlDocument {
  let parsed: unknown;
  try {
    parsed = parse(raw, { uniqueKeys: true });
  } catch (error) {
    throw new Error(
      `Failed to parse card YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const result = CardYamlSchema.safeParse(parsed);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid card YAML: ${details}`);
  }
  return result.data;
}

function checkCardYamlInternal(db: Database, doc: CardYamlDocument): CardCheckResult {
  const node = getNodeById(db, doc.node_id);
  if (!node) {
    throw new Error(
      `Card node_id "${doc.node_id}" (#${doc.seq_id}) not found in the current database.`,
    );
  }
  if (node.seq_id !== doc.seq_id || node.node_type !== doc.node_type) {
    throw new Error(
      `Card identity mismatch: file says #${doc.seq_id} (${doc.node_type}), database has #${node.seq_id} (${node.node_type}) for node_id "${doc.node_id}".`,
    );
  }
  const detail = getNodeDetail(db, node.id);
  if (!detail) {
    throw new Error(`Card detail unavailable for #${node.seq_id}.`);
  }

  // Check revision before readonly fields so concurrent placement/privacy changes report a conflict
  // rather than accusing the user of editing a read-only field.
  const currentRevision = computeCardRevision(detail);
  if (doc.revision !== currentRevision) {
    throw new CardConflictError(node.seq_id);
  }

  const expectedReadonly = buildReadonlySnapshot(detail);
  const changedReadonlyKeys = (
    Object.keys(expectedReadonly) as Array<keyof CardYamlDocument["readonly"]>
  ).filter((key) => !equalJson(doc.readonly[key], expectedReadonly[key]));
  if (changedReadonlyKeys.length > 0) {
    throw new Error(
      `Read-only fields cannot be edited via card YAML: ${changedReadonlyKeys.join(", ")}. Use CLI or TUI commands to change placement, privacy, archive state, or dependencies.`,
    );
  }

  const existingById = new Map<string, ChecklistItem>(
    detail.checklists.map((item) => [item.id, item]),
  );
  const seenIds = new Set<string>();
  for (const item of doc.checklist) {
    if (!item.id) continue;
    if (seenIds.has(item.id)) {
      throw new Error(`Duplicate checklist item id "${item.id}" in card #${node.seq_id}.`);
    }
    if (!existingById.has(item.id)) {
      throw new Error(
        `Checklist item id "${item.id}" does not belong to card #${node.seq_id}. Omit id for new items.`,
      );
    }
    seenIds.add(item.id);
  }

  const normalizedTimes = {
    scheduled_at: normalizeCardTime(doc.scheduled_at, node.scheduled_at, "scheduled_at"),
    due_at: normalizeCardTime(doc.due_at, node.due_at, "due_at"),
    defer_until: normalizeCardTime(doc.defer_until, node.defer_until, "defer_until"),
  };

  const blockerNote = normalizeEditableString(doc.blocker_note);
  const externalRef = normalizeEditableString(doc.external_ref);
  const links: NodeLink[] = doc.links.map((link) => ({ ...link }));

  // Preserve pre-existing blank tags on round-trip, but reject newly added empty/whitespace tags.
  const existingBlankCounts = new Map<string, number>();
  for (const tag of node.tags) {
    if (tag.trim().length === 0) {
      existingBlankCounts.set(tag, (existingBlankCounts.get(tag) ?? 0) + 1);
    }
  }
  const seenBlankCounts = new Map<string, number>();
  for (const tag of doc.tags) {
    if (tag.trim().length === 0) {
      const count = (seenBlankCounts.get(tag) ?? 0) + 1;
      if (count > (existingBlankCounts.get(tag) ?? 0)) {
        throw new Error("Cannot add empty or whitespace-only tags in card YAML.");
      }
      seenBlankCounts.set(tag, count);
    }
  }

  const patch: UpdateNodePatch = {};
  const changedFields: string[] = [];

  if (doc.title !== node.title) {
    patch.title = doc.title;
    changedFields.push("title");
  }
  if (doc.kind !== node.kind) {
    patch.kind = doc.kind;
    changedFields.push("kind");
  }
  if (doc.priority !== node.priority) {
    patch.priority = doc.priority;
    changedFields.push("priority");
  }
  if (normalizedTimes.scheduled_at !== node.scheduled_at) {
    patch.scheduled_at = normalizedTimes.scheduled_at;
    changedFields.push("scheduled_at");
  }
  if (normalizedTimes.due_at !== node.due_at) {
    patch.due_at = normalizedTimes.due_at;
    changedFields.push("due_at");
  }
  if (normalizedTimes.defer_until !== node.defer_until) {
    patch.defer_until = normalizedTimes.defer_until;
    changedFields.push("defer_until");
  }
  if (blockerNote !== node.blocker_note) {
    patch.blocker_note = blockerNote;
    changedFields.push("blocker_note");
  }
  if (externalRef !== node.external_ref) {
    patch.external_ref = externalRef;
    changedFields.push("external_ref");
  }
  if (doc.recurrence !== node.recurrence) {
    patch.recurrence = doc.recurrence;
    changedFields.push("recurrence");
  }
  if (!equalJson(doc.tags, node.tags)) {
    patch.tags = [...doc.tags];
    changedFields.push("tags");
  }
  if (!equalJson(links, node.links)) {
    patch.links = links;
    changedFields.push("links");
  }
  if (doc.notes !== node.notes) {
    patch.notes = doc.notes;
    changedFields.push("notes");
  }

  const statusChanged = doc.status !== node.status;
  if (statusChanged) {
    changedFields.push("status");
  }

  const existingIdsOrdered = detail.checklists.map((item) => item.id);
  const keptExistingIdsOrdered = doc.checklist
    .map((item) => item.id)
    .filter((id): id is string => Boolean(id));
  const checklistDeleted = existingIdsOrdered.filter((id) => !seenIds.has(id)).length;
  const checklistAdded = doc.checklist.filter((item) => !item.id).length;
  let checklistUpdated = 0;
  for (const item of doc.checklist) {
    if (!item.id) continue;
    const prev = existingById.get(item.id);
    if (prev && (prev.title !== item.title || prev.done !== item.done)) {
      checklistUpdated += 1;
    }
  }
  const survivingExisting = existingIdsOrdered.filter((id) => seenIds.has(id));
  const checklistReordered = !equalJson(survivingExisting, keptExistingIdsOrdered);
  const isNoOp =
    changedFields.length === 0 &&
    checklistAdded === 0 &&
    checklistUpdated === 0 &&
    checklistDeleted === 0 &&
    !checklistReordered;

  return {
    node,
    isNoOp,
    changedFields,
    statusChanged,
    checklistAdded,
    checklistUpdated,
    checklistDeleted,
    checklistReordered,
    normalizedTimes,
    patch,
  };
}

export function checkCardYaml(db: Database, doc: CardYamlDocument): CardCheckResult {
  return db.transaction(() => checkCardYamlInternal(db, doc))();
}

export function applyCardYaml(db: Database, doc: CardYamlDocument): CardApplyResult {
  return db
    .transaction(() => {
      const check = checkCardYamlInternal(db, doc);
      if (check.isNoOp) {
        return { ...check, applied: false, spawnedSeqId: null };
      }

      if (Object.keys(check.patch).length > 0) {
        updateNode(db, check.node.id, check.patch);
      }

      // Apply checklist edits before moveNodeStatus so recurring tasks clone the updated checklist.
      const detail = getNodeDetail(db, check.node.id);
      if (!detail) {
        throw new Error(`Card detail unavailable during apply for #${check.node.seq_id}.`);
      }
      const existingById = new Map<string, ChecklistItem>(
        detail.checklists.map((item) => [item.id, item]),
      );
      const keepIds = new Set(doc.checklist.map((item) => item.id).filter(Boolean));
      for (const prev of detail.checklists) {
        if (!keepIds.has(prev.id)) {
          deleteChecklistItem(db, prev.id);
        }
      }

      for (let idx = 0; idx < doc.checklist.length; idx += 1) {
        const item = doc.checklist[idx];
        if (!item) continue;
        const targetSort = (idx + 1) * 100;
        if (item.id) {
          const prev = existingById.get(item.id);
          if (
            prev &&
            (prev.title !== item.title || prev.done !== item.done || prev.sort_order !== targetSort)
          ) {
            updateChecklistItem(db, item.id, {
              title: item.title,
              done: item.done,
              sort_order: targetSort,
            });
          }
        } else {
          const created = addChecklistItem(db, check.node.id, item.title, item.done);
          if (created.sort_order !== targetSort) {
            updateChecklistItem(db, created.id, { sort_order: targetSort });
          }
        }
      }

      let spawnedSeqId: number | null = null;
      if (check.statusChanged) {
        const moved = moveNodeStatus(db, check.node.id, doc.status, {
          blocker_note: normalizeEditableString(doc.blocker_note),
          clear_blocker_note: normalizeEditableString(doc.blocker_note) === null,
        });
        spawnedSeqId = moved.spawnedNode?.seq_id ?? null;
      }

      const refreshed = getNodeById(db, check.node.id) ?? check.node;
      return { ...check, node: refreshed, applied: true, spawnedSeqId };
    })
    .immediate();
}
