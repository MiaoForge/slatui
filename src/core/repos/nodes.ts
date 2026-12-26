import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { advanceByRecurrence } from "../services/time.ts";
import type {
  BoardTaskItem,
  NodeDetail,
  NodeLink,
  NodePriority,
  NodeRecord,
  NodeStatus,
  NodeType,
  PrivacyLevel,
  RecurrenceRule,
  UpcomingDeadlineSummary,
} from "../types.ts";
import { listRecentActivity, markActivityUndone, recordActivity } from "./activity.ts";
import { listChecklists } from "./checklists.ts";
import { countUnresolvedBlockers, listBlockers, listDependents } from "./deps.ts";
import { undoDraftBatch } from "./draft-batch.ts";
import { mapNodeRow, type NodeRow } from "./node-mapper.ts";

export interface CreateNodeInput {
  area_key?: string;
  parent_id?: string | null;
  node_type: NodeType;
  slug?: string | null;
  title: string;
  notes?: string;
  kind?: string;
  status?: NodeStatus;
  priority?: NodePriority;
  privacy?: PrivacyLevel;
  external_ref?: string | null;
  blocker_note?: string | null;
  defer_until?: string | null;
  due_at?: string | null;
  scheduled_at?: string | null;
  recurrence?: RecurrenceRule | null;
  tags?: string[];
  links?: NodeLink[];
  sort_order?: number;
  record_activity?: boolean;
}

export interface UpdateNodePatch {
  area_key?: string;
  parent_id?: string | null;
  node_type?: NodeType;
  slug?: string | null;
  title?: string;
  notes?: string;
  kind?: string;
  priority?: NodePriority;
  privacy?: PrivacyLevel;
  external_ref?: string | null;
  blocker_note?: string | null;
  defer_until?: string | null;
  due_at?: string | null;
  scheduled_at?: string | null;
  recurrence?: RecurrenceRule | null;
  tags?: string[];
  links?: NodeLink[];
  sort_order?: number;
}

export interface MoveNodeStatusOptions {
  blocker_note?: string | null;
  clear_blocker_note?: boolean;
  now?: string;
}

export interface MoveNodeStatusResult {
  node: NodeRecord;
  spawnedNode: NodeRecord | null;
}

export interface ListProjectsOptions {
  areaKey?: string;
  includeArchived?: boolean;
}

export interface ListNodesOptions {
  areaKey?: string;
  parentId?: string | null;
  scopeNodeId?: string;
  nodeType?: NodeType;
  status?: NodeStatus;
  kind?: string;
  includeArchived?: boolean;
}

export interface ListBoardTasksOptions {
  searchChecklist?: boolean;
  /** Escapes SQLite LIKE wildcards (`%`, `_`, `\`) and only strips `#` for numeric `#seq_id` lookups. */
  literalSearch?: boolean;
  areaKey?: string;
  scopeNodeId?: string;
  status?: NodeStatus;
  kind?: string;
  includeArchived?: boolean;
  includeDeferred?: boolean;
  nowIso?: string;
  search?: string;
}

export interface CountDeferredTasksOptions {
  areaKey?: string;
  scopeNodeId?: string;
  nowIso?: string;
}

export interface ArchiveDoneTasksOptions {
  areaKey?: string;
  scopeNodeId?: string;
  olderThanIso?: string;
}

export interface ArchiveDoneTasksResult {
  archivedCount: number;
  archivedIds: string[];
}

export interface UndoResult {
  action: string;
  node_id: string | null;
  message: string;
}

function getRowById(db: Database, id: string): NodeRow | null {
  return db.query<NodeRow, [string]>("SELECT * FROM nodes WHERE id = ?1").get(id);
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateParentAndArea(
  db: Database,
  nodeType: NodeType,
  parentId: string | null,
  requestedAreaKey: string | undefined,
  selfId?: string,
): { areaKey: string; parent: NodeRow | null } {
  if (nodeType === "project" && parentId !== null) {
    throw new Error("A project node cannot have a parent_id.");
  }

  if (parentId === null) {
    const areaKey = requestedAreaKey?.trim() || "research";
    return { areaKey, parent: null };
  }

  if (selfId && parentId === selfId) {
    throw new Error("A node cannot be its own parent.");
  }

  const parent = getRowById(db, parentId);
  if (!parent) {
    throw new Error(`Parent node not found: ${parentId}`);
  }

  if (parent.node_type === "task") {
    throw new Error("A task node cannot be used as a parent node.");
  }

  if (selfId) {
    const descendants = getDescendantIds(db, selfId);
    if (descendants.includes(parentId)) {
      throw new Error("Cannot move a node under one of its own descendants.");
    }
  }

  return { areaKey: parent.area_key, parent };
}

function snapshotNodeForUndo(node: NodeRecord): Record<string, unknown> {
  return {
    area_key: node.area_key,
    parent_id: node.parent_id,
    node_type: node.node_type,
    slug: node.slug,
    title: node.title,
    notes: node.notes,
    kind: node.kind,
    status: node.status,
    priority: node.priority,
    privacy: node.privacy,
    external_ref: node.external_ref,
    blocker_note: node.blocker_note,
    waiting_since: node.waiting_since,
    defer_until: node.defer_until,
    due_at: node.due_at,
    scheduled_at: node.scheduled_at,
    recurrence: node.recurrence,
    tags: node.tags,
    links: node.links,
    sort_order: node.sort_order,
    started_at: node.started_at,
    completed_at: node.completed_at,
    archived_at: node.archived_at,
  };
}

export function getNodeById(db: Database, id: string): NodeRecord | null {
  const row = getRowById(db, id);
  return row ? mapNodeRow(row) : null;
}

export function getNodeBySeqId(db: Database, seqId: number): NodeRecord | null {
  const row = db.query<NodeRow, [number]>("SELECT * FROM nodes WHERE seq_id = ?1").get(seqId);
  return row ? mapNodeRow(row) : null;
}

export function getNodeBySlug(db: Database, slug: string): NodeRecord | null {
  const row = db.query<NodeRow, [string]>("SELECT * FROM nodes WHERE slug = ?1").get(slug);
  return row ? mapNodeRow(row) : null;
}

export function resolveNodeRef(db: Database, ref: string): NodeRecord | null {
  const trimmed = ref.trim();
  if (!trimmed) {
    return null;
  }

  const seqMatch = /^#?(\d+)$/.exec(trimmed);
  if (seqMatch) {
    return getNodeBySeqId(db, Number(seqMatch[1]));
  }

  const slugCandidate = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
  if (slugCandidate) {
    const bySlug = getNodeBySlug(db, slugCandidate);
    if (bySlug) {
      return bySlug;
    }
  }

  return getNodeById(db, trimmed);
}

export function resolveProjectRef(db: Database, ref: string): NodeRecord | null {
  const node = resolveNodeRef(db, ref.trim().replace(/^@/, ""));
  if (node?.node_type !== "project") {
    return null;
  }
  return node;
}

export function createNode(db: Database, input: CreateNodeInput): NodeRecord {
  const title = input.title.trim();
  if (!title) {
    throw new Error("Node title cannot be empty.");
  }

  const tx = db.transaction(() => {
    const parentId = normalizeOptionalText(input.parent_id);
    const { areaKey } = validateParentAndArea(db, input.node_type, parentId, input.area_key);

    const maxSeqRow = db
      .query<{ max_seq: number | null }, []>("SELECT MAX(seq_id) AS max_seq FROM nodes")
      .get();
    const seqId = (maxSeqRow?.max_seq ?? 0) + 1;

    const maxSortRow = db
      .query<{ max_sort: number | null }, []>("SELECT MAX(sort_order) AS max_sort FROM nodes")
      .get();
    const sortOrder = input.sort_order ?? (maxSortRow?.max_sort ?? 0) + 100;

    const id = randomUUID();
    const now = new Date().toISOString();
    const status: NodeStatus = input.status ?? "backlog";
    const kind = input.kind?.trim() || "misc";
    const slug = normalizeOptionalText(input.slug);
    const externalRef = normalizeOptionalText(input.external_ref);
    const blockerNote = normalizeOptionalText(input.blocker_note);
    const startedAt = status === "in_progress" ? now : null;
    const waitingSince = status === "waiting" ? now : null;
    const completedAt = status === "done" ? now : null;
    const tags = input.tags ?? [];
    const links = input.links ?? [];

    db.prepare(
      `INSERT INTO nodes (
        id, seq_id, area_key, parent_id, node_type, slug, title, notes, kind, status,
        priority, privacy, external_ref, blocker_note, waiting_since, defer_until,
        due_at, scheduled_at, recurrence, tags_json, links_json, sort_order,
        started_at, completed_at, archived_at, created_at, updated_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
        ?11, ?12, ?13, ?14, ?15, ?16,
        ?17, ?18, ?19, ?20, ?21, ?22,
        ?23, ?24, NULL, ?25, ?25
      )`,
    ).run(
      id,
      seqId,
      areaKey,
      parentId,
      input.node_type,
      slug,
      title,
      input.notes ?? "",
      kind,
      status,
      input.priority ?? "med",
      input.privacy ?? "private",
      externalRef,
      blockerNote,
      waitingSince,
      input.defer_until ?? null,
      input.due_at ?? null,
      input.scheduled_at ?? null,
      input.recurrence ?? null,
      JSON.stringify(tags),
      JSON.stringify(links),
      sortOrder,
      startedAt,
      completedAt,
      now,
    );

    const created = getNodeById(db, id);
    if (!created) {
      throw new Error("Failed to read back created node.");
    }

    if (input.record_activity !== false) {
      recordActivity(db, {
        node_id: created.id,
        area_key: created.area_key,
        action: "create",
        payload: {
          seq_id: created.seq_id,
          node_type: created.node_type,
          title: created.title,
        },
        created_at: now,
      });
    }

    return created;
  });

  return tx();
}

export function updateNode(db: Database, id: string, patch: UpdateNodePatch): NodeRecord {
  const tx = db.transaction(() => {
    const existingRow = getRowById(db, id);
    if (!existingRow) {
      throw new Error(`Node not found: ${id}`);
    }
    const before = mapNodeRow(existingRow);

    const nextType = patch.node_type ?? before.node_type;
    const nextParentId =
      patch.parent_id !== undefined ? normalizeOptionalText(patch.parent_id) : before.parent_id;

    if (nextType === "task") {
      const childRow = db
        .query<{ id: string }, [string]>("SELECT id FROM nodes WHERE parent_id = ?1 LIMIT 1")
        .get(id);
      if (childRow) {
        throw new Error("Cannot change node_type to 'task' while child nodes exist.");
      }
    }

    const { areaKey } = validateParentAndArea(
      db,
      nextType,
      nextParentId,
      patch.area_key ?? before.area_key,
      id,
    );

    const nextTitle = patch.title !== undefined ? patch.title.trim() : before.title;
    if (!nextTitle) {
      throw new Error("Node title cannot be empty.");
    }

    const nextSlug = patch.slug !== undefined ? normalizeOptionalText(patch.slug) : before.slug;
    const nextNotes = patch.notes ?? before.notes;
    const nextKind = patch.kind !== undefined ? patch.kind.trim() || "misc" : before.kind;
    const nextPriority = patch.priority ?? before.priority;
    const nextPrivacy = patch.privacy ?? before.privacy;
    const nextExternalRef =
      patch.external_ref !== undefined
        ? normalizeOptionalText(patch.external_ref)
        : before.external_ref;
    const nextBlockerNote =
      patch.blocker_note !== undefined
        ? normalizeOptionalText(patch.blocker_note)
        : before.blocker_note;
    const nextDeferUntil = patch.defer_until !== undefined ? patch.defer_until : before.defer_until;
    const nextDueAt = patch.due_at !== undefined ? patch.due_at : before.due_at;
    const nextScheduledAt =
      patch.scheduled_at !== undefined ? patch.scheduled_at : before.scheduled_at;
    const nextRecurrence = patch.recurrence !== undefined ? patch.recurrence : before.recurrence;
    const nextTags = patch.tags ?? before.tags;
    const nextLinks = patch.links ?? before.links;
    const nextSortOrder = patch.sort_order ?? before.sort_order;
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE nodes SET
        area_key = ?1,
        parent_id = ?2,
        node_type = ?3,
        slug = ?4,
        title = ?5,
        notes = ?6,
        kind = ?7,
        priority = ?8,
        privacy = ?9,
        external_ref = ?10,
        blocker_note = ?11,
        defer_until = ?12,
        due_at = ?13,
        scheduled_at = ?14,
        recurrence = ?15,
        tags_json = ?16,
        links_json = ?17,
        sort_order = ?18,
        updated_at = ?19
      WHERE id = ?20`,
    ).run(
      areaKey,
      nextParentId,
      nextType,
      nextSlug,
      nextTitle,
      nextNotes,
      nextKind,
      nextPriority,
      nextPrivacy,
      nextExternalRef,
      nextBlockerNote,
      nextDeferUntil,
      nextDueAt,
      nextScheduledAt,
      nextRecurrence,
      JSON.stringify(nextTags),
      JSON.stringify(nextLinks),
      nextSortOrder,
      now,
      id,
    );

    // Keep child nodes aligned when a project/stage changes area_key.
    if (areaKey !== before.area_key && nextType !== "task") {
      const descendants = getDescendantIds(db, id);
      const updateChildArea = db.prepare(
        "UPDATE nodes SET area_key = ?1, updated_at = ?2 WHERE id = ?3",
      );
      for (const descId of descendants) {
        updateChildArea.run(areaKey, now, descId);
      }
    }

    const updated = getNodeById(db, id);
    if (!updated) {
      throw new Error("Failed to read back updated node.");
    }

    recordActivity(db, {
      node_id: updated.id,
      area_key: updated.area_key,
      action: "update",
      payload: {
        seq_id: updated.seq_id,
        title: updated.title,
        before: snapshotNodeForUndo(before),
      },
      created_at: now,
    });

    return updated;
  });

  return tx();
}

export function deleteNode(db: Database, id: string): boolean {
  const tx = db.transaction(() => {
    const result = db.prepare("DELETE FROM nodes WHERE id = ?1").run(id);
    return result.changes > 0;
  });
  return tx();
}

export function moveNodeStatus(
  db: Database,
  id: string,
  nextStatus: NodeStatus,
  options: MoveNodeStatusOptions = {},
): MoveNodeStatusResult {
  const tx = db.transaction(() => {
    const existingRow = getRowById(db, id);
    if (!existingRow) {
      throw new Error(`Node not found: ${id}`);
    }
    const before = mapNodeRow(existingRow);
    const now = options.now ?? new Date().toISOString();

    let nextStartedAt = before.started_at;
    let nextWaitingSince = before.waiting_since;
    let nextCompletedAt = before.completed_at;
    let nextBlockerNote = before.blocker_note;

    if (options.clear_blocker_note) {
      nextBlockerNote = null;
    } else if (options.blocker_note !== undefined) {
      nextBlockerNote = normalizeOptionalText(options.blocker_note);
    }

    if (nextStatus === "in_progress") {
      if (!nextStartedAt) {
        nextStartedAt = now;
      }
      nextWaitingSince = null;
      nextCompletedAt = null;
    } else if (nextStatus === "waiting") {
      if (before.status !== "waiting" || !nextWaitingSince) {
        nextWaitingSince = now;
      }
      nextCompletedAt = null;
    } else if (nextStatus === "done") {
      nextWaitingSince = null;
      nextCompletedAt = now;
    } else {
      nextWaitingSince = null;
      nextCompletedAt = null;
    }

    db.prepare(
      `UPDATE nodes SET
        status = ?1,
        blocker_note = ?2,
        waiting_since = ?3,
        started_at = ?4,
        completed_at = ?5,
        updated_at = ?6
      WHERE id = ?7`,
    ).run(nextStatus, nextBlockerNote, nextWaitingSince, nextStartedAt, nextCompletedAt, now, id);

    let spawnedNode: NodeRecord | null = null;
    if (
      nextStatus === "done" &&
      before.status !== "done" &&
      before.node_type === "task" &&
      before.recurrence !== null
    ) {
      const rule = before.recurrence;
      const nextDueAt = before.due_at ? advanceByRecurrence(before.due_at, rule) : null;
      const nextScheduledAt = before.scheduled_at
        ? advanceByRecurrence(before.scheduled_at, rule)
        : null;
      const nextDeferUntil = before.defer_until
        ? advanceByRecurrence(before.defer_until, rule)
        : null;

      spawnedNode = createNode(db, {
        area_key: before.area_key,
        parent_id: before.parent_id,
        node_type: "task",
        title: before.title,
        notes: before.notes,
        kind: before.kind,
        status: "backlog",
        priority: before.priority,
        privacy: before.privacy,
        external_ref: before.external_ref,
        defer_until: nextDeferUntil,
        due_at: nextDueAt,
        scheduled_at: nextScheduledAt,
        recurrence: rule,
        tags: before.tags,
        links: before.links,
        record_activity: false,
      });

      const items = listChecklists(db, before.id);
      const insertChecklist = db.prepare(
        `INSERT INTO checklists (id, node_id, title, done, sort_order, created_at, updated_at)
         VALUES (?1, ?2, ?3, 0, ?4, ?5, ?5)`,
      );
      for (const item of items) {
        insertChecklist.run(randomUUID(), spawnedNode.id, item.title, item.sort_order, now);
      }
    }

    const updated = getNodeById(db, id);
    if (!updated) {
      throw new Error("Failed to read back moved node.");
    }

    const action = nextStatus === "done" ? "done" : "move";
    recordActivity(db, {
      node_id: updated.id,
      area_key: updated.area_key,
      action,
      payload: {
        seq_id: updated.seq_id,
        title: updated.title,
        from: before.status,
        to: nextStatus,
        before: {
          status: before.status,
          blocker_note: before.blocker_note,
          waiting_since: before.waiting_since,
          started_at: before.started_at,
          completed_at: before.completed_at,
        },
        spawned_node_id: spawnedNode?.id ?? null,
      },
      created_at: now,
    });

    return { node: updated, spawnedNode };
  });

  return tx();
}

export function archiveNode(db: Database, id: string): NodeRecord {
  const tx = db.transaction(() => {
    const existingRow = getRowById(db, id);
    if (!existingRow) {
      throw new Error(`Node not found: ${id}`);
    }
    const before = mapNodeRow(existingRow);
    const now = new Date().toISOString();

    const descendantIds = getDescendantIds(db, id);
    const archivedDescendantIds: string[] = [];
    if (descendantIds.length > 0) {
      const placeholders = descendantIds.map(() => "?").join(", ");
      const activeDescRows = db
        .query<{ id: string }, string[]>(
          `SELECT id FROM nodes WHERE id IN (${placeholders}) AND archived_at IS NULL`,
        )
        .all(...descendantIds);
      for (const row of activeDescRows) {
        archivedDescendantIds.push(row.id);
      }
    }

    const updateStmt = db.prepare(
      "UPDATE nodes SET archived_at = ?1, updated_at = ?1 WHERE id = ?2",
    );
    updateStmt.run(now, id);
    for (const descId of archivedDescendantIds) {
      updateStmt.run(now, descId);
    }

    const updated = getNodeById(db, id);
    if (!updated) {
      throw new Error("Failed to read back archived node.");
    }

    recordActivity(db, {
      node_id: updated.id,
      area_key: updated.area_key,
      action: "archive",
      payload: {
        seq_id: updated.seq_id,
        title: updated.title,
        before_archived_at: before.archived_at,
        archived_descendant_ids: archivedDescendantIds,
      },
      created_at: now,
    });

    return updated;
  });

  return tx();
}

export function unarchiveNode(db: Database, id: string): NodeRecord {
  const tx = db.transaction(() => {
    const existingRow = getRowById(db, id);
    if (!existingRow) {
      throw new Error(`Node not found: ${id}`);
    }
    const before = mapNodeRow(existingRow);
    const now = new Date().toISOString();

    db.prepare("UPDATE nodes SET archived_at = NULL, updated_at = ?1 WHERE id = ?2").run(now, id);

    const updated = getNodeById(db, id);
    if (!updated) {
      throw new Error("Failed to read back unarchived node.");
    }

    recordActivity(db, {
      node_id: updated.id,
      area_key: updated.area_key,
      action: "unarchive",
      payload: {
        seq_id: updated.seq_id,
        title: updated.title,
        before_archived_at: before.archived_at,
      },
      created_at: now,
    });

    return updated;
  });

  return tx();
}

export function archiveDoneTasks(
  db: Database,
  options: ArchiveDoneTasksOptions = {},
): ArchiveDoneTasksResult {
  const tx = db.transaction(() => {
    const clauses: string[] = ["node_type = 'task'", "status = 'done'", "archived_at IS NULL"];
    const params: string[] = [];

    if (options.areaKey) {
      clauses.push("area_key = ?");
      params.push(options.areaKey);
    }
    if (options.scopeNodeId) {
      const scopeIds = [options.scopeNodeId, ...getDescendantIds(db, options.scopeNodeId)];
      clauses.push(`id IN (${scopeIds.map(() => "?").join(", ")})`);
      params.push(...scopeIds);
    }
    if (options.olderThanIso) {
      clauses.push("completed_at IS NOT NULL AND completed_at <= ?");
      params.push(options.olderThanIso);
    }

    const targets = db
      .query<{ id: string }, string[]>(`SELECT id FROM nodes WHERE ${clauses.join(" AND ")}`)
      .all(...params);

    if (targets.length === 0) {
      return { archivedCount: 0, archivedIds: [] };
    }

    const now = new Date().toISOString();
    const archivedIds = targets.map((t) => t.id);
    const updateStmt = db.prepare(
      "UPDATE nodes SET archived_at = ?1, updated_at = ?1 WHERE id = ?2",
    );
    for (const targetId of archivedIds) {
      updateStmt.run(now, targetId);
    }

    recordActivity(db, {
      node_id: null,
      area_key: options.areaKey ?? null,
      action: "archive_bulk",
      payload: {
        archived_ids: archivedIds,
      },
      created_at: now,
    });

    return { archivedCount: archivedIds.length, archivedIds };
  });

  return tx();
}

export function undoLastActivity(db: Database): UndoResult | null {
  const undoableActions = new Set([
    "apply_draft",
    "create",
    "update",
    "move",
    "done",
    "archive",
    "unarchive",
    "archive_bulk",
  ]);

  const tx = db.transaction(() => {
    const recent = listRecentActivity(db, { limit: 100 });
    const target = recent.find(
      (entry) =>
        undoableActions.has(entry.action) &&
        !entry.payload.draft_member &&
        entry.payload.undone !== true,
    );
    if (!target) {
      return null;
    }

    const now = new Date().toISOString();
    let message = `Undid ${target.action}`;

    switch (target.action) {
      case "apply_draft":
        if (!undoDraftBatch(db, target.payload))
          return {
            action: target.action,
            node_id: null,
            message: "Cannot undo: draft items changed since acceptance.",
          };
        message = "Undid draft batch";
        break;
      case "create": {
        if (target.node_id) {
          db.prepare("DELETE FROM nodes WHERE id = ?1").run(target.node_id);
        }
        const seq = typeof target.payload.seq_id === "number" ? `#${target.payload.seq_id} ` : "";
        const title = typeof target.payload.title === "string" ? target.payload.title : "";
        message = `Undid create ${seq}${title}`.trim();
        break;
      }

      case "update": {
        const before = target.payload.before as Record<string, unknown> | undefined;
        if (target.node_id && before) {
          const currentRow = getRowById(db, target.node_id);
          const beforeAreaKey = (before.area_key as string) ?? "research";
          const beforeType = (before.node_type as string) ?? "task";
          const tags = Array.isArray(before.tags) ? before.tags : [];
          const links = Array.isArray(before.links) ? before.links : [];
          db.prepare(
            `UPDATE nodes SET
              area_key = ?1,
              parent_id = ?2,
              node_type = ?3,
              slug = ?4,
              title = ?5,
              notes = ?6,
              kind = ?7,
              priority = ?8,
              privacy = ?9,
              external_ref = ?10,
              blocker_note = ?11,
              defer_until = ?12,
              due_at = ?13,
              scheduled_at = ?14,
              recurrence = ?15,
              tags_json = ?16,
              links_json = ?17,
              sort_order = ?18,
              updated_at = ?19
            WHERE id = ?20`,
          ).run(
            beforeAreaKey,
            (before.parent_id as string | null) ?? null,
            beforeType,
            (before.slug as string | null) ?? null,
            (before.title as string) ?? "",
            (before.notes as string) ?? "",
            (before.kind as string) ?? "misc",
            (before.priority as string) ?? "med",
            (before.privacy as string) ?? "private",
            (before.external_ref as string | null) ?? null,
            (before.blocker_note as string | null) ?? null,
            (before.defer_until as string | null) ?? null,
            (before.due_at as string | null) ?? null,
            (before.scheduled_at as string | null) ?? null,
            (before.recurrence as string | null) ?? null,
            JSON.stringify(tags),
            JSON.stringify(links),
            typeof before.sort_order === "number" ? before.sort_order : 0,
            now,
            target.node_id,
          );

          // Mirror updateNode cascading when reverting a project/stage area change.
          if (currentRow && beforeType !== "task" && currentRow.area_key !== beforeAreaKey) {
            const descendants = getDescendantIds(db, target.node_id);
            const restoreChildArea = db.prepare(
              "UPDATE nodes SET area_key = ?1, updated_at = ?2 WHERE id = ?3",
            );
            for (const descId of descendants) {
              restoreChildArea.run(beforeAreaKey, now, descId);
            }
          }
        }
        const seq = typeof target.payload.seq_id === "number" ? `#${target.payload.seq_id}` : "";
        message = `Undid update ${seq}`.trim();
        break;
      }

      case "move":
      case "done": {
        const before = target.payload.before as Record<string, unknown> | undefined;
        if (target.node_id && before) {
          db.prepare(
            `UPDATE nodes SET
              status = ?1,
              blocker_note = ?2,
              waiting_since = ?3,
              started_at = ?4,
              completed_at = ?5,
              updated_at = ?6
            WHERE id = ?7`,
          ).run(
            (before.status as string) ?? "backlog",
            (before.blocker_note as string | null) ?? null,
            (before.waiting_since as string | null) ?? null,
            (before.started_at as string | null) ?? null,
            (before.completed_at as string | null) ?? null,
            now,
            target.node_id,
          );
        }

        const spawnedNodeId = target.payload.spawned_node_id;
        if (typeof spawnedNodeId === "string" && spawnedNodeId.length > 0) {
          db.prepare("DELETE FROM nodes WHERE id = ?1").run(spawnedNodeId);
        }

        const seq = typeof target.payload.seq_id === "number" ? `#${target.payload.seq_id} ` : "";
        const prev = typeof before?.status === "string" ? before.status : "previous";
        message = `Undid ${target.action} ${seq}(restored to ${prev})`.trim();
        break;
      }

      case "archive":
      case "unarchive": {
        if (target.node_id) {
          const prevArchived =
            typeof target.payload.before_archived_at === "string"
              ? target.payload.before_archived_at
              : null;
          db.prepare("UPDATE nodes SET archived_at = ?1, updated_at = ?2 WHERE id = ?3").run(
            prevArchived,
            now,
            target.node_id,
          );
        }
        const archivedDescendantIds =
          target.action === "archive" && Array.isArray(target.payload.archived_descendant_ids)
            ? target.payload.archived_descendant_ids.filter(
                (item): item is string => typeof item === "string",
              )
            : [];
        if (archivedDescendantIds.length > 0) {
          const restoreChildStmt = db.prepare(
            "UPDATE nodes SET archived_at = NULL, updated_at = ?1 WHERE id = ?2",
          );
          for (const descId of archivedDescendantIds) {
            restoreChildStmt.run(now, descId);
          }
        }
        const seq = typeof target.payload.seq_id === "number" ? `#${target.payload.seq_id}` : "";
        message =
          archivedDescendantIds.length > 0
            ? `Undid ${target.action} ${seq} (+${archivedDescendantIds.length} child nodes)`.trim()
            : `Undid ${target.action} ${seq}`.trim();
        break;
      }

      case "archive_bulk": {
        const archivedIds = Array.isArray(target.payload.archived_ids)
          ? target.payload.archived_ids.filter((item): item is string => typeof item === "string")
          : [];
        const restoreStmt = db.prepare(
          "UPDATE nodes SET archived_at = NULL, updated_at = ?1 WHERE id = ?2",
        );
        for (const id of archivedIds) {
          restoreStmt.run(now, id);
        }
        message = `Undid bulk archive (${archivedIds.length} tasks restored)`;
        break;
      }
    }

    markActivityUndone(db, target.id);
    return {
      action: target.action,
      node_id: target.node_id,
      message,
    };
  });

  return tx();
}

export function listProjects(db: Database, options: ListProjectsOptions = {}): NodeRecord[] {
  const clauses: string[] = ["node_type = 'project'"];
  const params: string[] = [];

  if (options.areaKey) {
    clauses.push("area_key = ?");
    params.push(options.areaKey);
  }
  if (!options.includeArchived) {
    clauses.push("archived_at IS NULL");
  }

  const rows = db
    .query<NodeRow, string[]>(
      `SELECT * FROM nodes WHERE ${clauses.join(" AND ")} ORDER BY sort_order ASC, seq_id ASC`,
    )
    .all(...params);
  return rows.map(mapNodeRow);
}

export function listNodes(db: Database, options: ListNodesOptions = {}): NodeRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];

  if (options.areaKey) {
    clauses.push("area_key = ?");
    params.push(options.areaKey);
  }
  if (options.parentId === null) {
    clauses.push("parent_id IS NULL");
  } else if (options.parentId !== undefined) {
    clauses.push("parent_id = ?");
    params.push(options.parentId);
  }
  if (options.scopeNodeId) {
    const scopeClause = buildBoardScopeClause(db, options.scopeNodeId);
    if (!scopeClause) {
      return [];
    }
    clauses.push(scopeClause.sql);
    params.push(...scopeClause.params);
  }
  if (options.nodeType) {
    clauses.push("node_type = ?");
    params.push(options.nodeType);
  }
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.kind) {
    clauses.push("kind = ?");
    params.push(options.kind);
  }
  if (!options.includeArchived) {
    clauses.push("archived_at IS NULL");
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .query<NodeRow, string[]>(`SELECT * FROM nodes ${where} ORDER BY sort_order ASC, seq_id ASC`)
    .all(...params);
  return rows.map(mapNodeRow);
}

export function getDescendantIds(db: Database, rootId: string): string[] {
  const rows = db
    .query<{ id: string }, [string]>(
      `WITH RECURSIVE descendants(id) AS (
        SELECT id FROM nodes WHERE parent_id = ?1
        UNION ALL
        SELECT n.id FROM nodes n JOIN descendants d ON n.parent_id = d.id
      )
      SELECT id FROM descendants`,
    )
    .all(rootId);
  return rows.map((row) => row.id);
}

export function getAncestors(db: Database, nodeId: string): NodeRecord[] {
  const rows = db
    .query<NodeRow & { depth: number }, [string]>(
      `WITH RECURSIVE ancestors AS (
        SELECT p.*, 1 AS depth
        FROM nodes n
        JOIN nodes p ON n.parent_id = p.id
        WHERE n.id = ?1
        UNION ALL
        SELECT p.*, a.depth + 1 AS depth
        FROM ancestors a
        JOIN nodes p ON a.parent_id = p.id
      )
      SELECT * FROM ancestors ORDER BY depth DESC`,
    )
    .all(nodeId);
  return rows.map(mapNodeRow);
}

function buildBoardScopeClause(
  db: Database,
  scopeNodeId: string,
): { sql: string; params: string[] } | null {
  const scopeNode = getRowById(db, scopeNodeId);
  if (!scopeNode) {
    return null;
  }
  const ids = [scopeNode.id, ...getDescendantIds(db, scopeNode.id)];
  return {
    sql: `id IN (${ids.map(() => "?").join(", ")})`,
    params: ids,
  };
}

export function listBoardTasks(db: Database, options: ListBoardTasksOptions = {}): BoardTaskItem[] {
  const clauses: string[] = ["node_type = 'task'"];
  const params: string[] = [];

  if (options.areaKey) {
    clauses.push("area_key = ?");
    params.push(options.areaKey);
  }
  if (options.scopeNodeId) {
    const scopeClause = buildBoardScopeClause(db, options.scopeNodeId);
    if (!scopeClause) {
      return [];
    }
    clauses.push(scopeClause.sql);
    params.push(...scopeClause.params);
  }
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.kind) {
    clauses.push("kind = ?");
    params.push(options.kind);
  }
  if (!options.includeArchived) {
    clauses.push("archived_at IS NULL");
  }
  if (!options.includeDeferred) {
    const nowIso = options.nowIso ?? new Date().toISOString();
    clauses.push("(status = 'done' OR defer_until IS NULL OR defer_until <= ?)");
    params.push(nowIso);
  }
  if (options.search?.trim()) {
    const rawQuery = options.search.trim();
    const isLiteral = Boolean(options.literalSearch);
    const seqIdQuery = isLiteral
      ? (/^#(\d+)$/.exec(rawQuery)?.[1] ?? rawQuery)
      : rawQuery.replace(/^#/, "");
    const likeTerm = isLiteral ? rawQuery.replace(/[\\%_]/g, "\\$&") : seqIdQuery;
    const pattern = `%${likeTerm}%`;
    const escapeSql = isLiteral ? " ESCAPE '\\'" : "";
    const checklist = options.searchChecklist
      ? ` OR EXISTS (SELECT 1 FROM checklists c WHERE c.node_id = nodes.id AND c.title LIKE ?${escapeSql})`
      : "";
    clauses.push(
      `(title LIKE ?${escapeSql} OR notes LIKE ?${escapeSql} OR tags_json LIKE ?${escapeSql} OR external_ref LIKE ?${escapeSql} OR CAST(seq_id AS TEXT) = ?${checklist})`,
    );
    params.push(pattern, pattern, pattern, pattern, seqIdQuery);
    if (options.searchChecklist) params.push(pattern);
  }

  const rows = db
    .query<NodeRow, string[]>(
      `SELECT * FROM nodes
       WHERE ${clauses.join(" AND ")}
       ORDER BY sort_order ASC, seq_id ASC`,
    )
    .all(...params);

  if (rows.length === 0) {
    return [];
  }

  const taskIds = rows.map((row) => row.id);
  const placeholders = taskIds.map(() => "?").join(", ");

  // Batch-load all non-task nodes (projects + stages) to resolve ancestry without N+1 queries.
  const containerRows = db
    .query<
      {
        id: string;
        parent_id: string | null;
        node_type: NodeType;
        slug: string | null;
        title: string;
        sort_order: number;
      },
      []
    >(
      "SELECT id, parent_id, node_type, slug, title, sort_order FROM nodes WHERE node_type IN ('project', 'stage')",
    )
    .all();
  const containerMap = new Map(containerRows.map((c) => [c.id, c]));

  const resolveEnclosingProjectId = (parentId: string | null): string | null => {
    let current = parentId;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const container = containerMap.get(current);
      if (!container) return null;
      if (container.node_type === "project") return container.id;
      current = container.parent_id;
    }
    return null;
  };

  // Batch-load earliest upcoming milestone per project.
  const milestoneRows = db
    .query<
      {
        project_id: string;
        venue: string;
        label: string;
        phase: string;
        deadline_at: string;
      },
      []
    >(
      `SELECT project_id, venue, label, phase, deadline_at
       FROM milestones
       WHERE project_id IS NOT NULL AND status = 'upcoming'
       ORDER BY deadline_at ASC`,
    )
    .all();
  const projectMilestoneMap = new Map<string, { deadline_at: string; label: string }>();
  for (const ms of milestoneRows) {
    if (!projectMilestoneMap.has(ms.project_id)) {
      projectMilestoneMap.set(ms.project_id, {
        deadline_at: ms.deadline_at,
        label: ms.venue.trim() || ms.label.trim() || ms.phase,
      });
    }
  }

  // Batch-compute total & done non-archived task counts per project so counts stay accurate
  // even when done tasks are hidden or filtered out of the visible Board query.
  const projectTaskRows = db
    .query<{ parent_id: string | null; status: NodeStatus }, []>(
      "SELECT parent_id, status FROM nodes WHERE node_type = 'task' AND archived_at IS NULL",
    )
    .all();
  const projectProgressMap = new Map<string, { done: number; total: number }>();
  for (const tr of projectTaskRows) {
    const pid = resolveEnclosingProjectId(tr.parent_id);
    if (!pid) continue;
    const entry = projectProgressMap.get(pid) ?? { done: 0, total: 0 };
    entry.total += 1;
    if (tr.status === "done") entry.done += 1;
    projectProgressMap.set(pid, entry);
  }

  const checklistRows = db
    .query<{ node_id: string; total: number; done: number | null }, string[]>(
      `SELECT node_id, COUNT(*) AS total, SUM(done) AS done
       FROM checklists
       WHERE node_id IN (${placeholders})
       GROUP BY node_id`,
    )
    .all(...taskIds);
  const checklistMap = new Map(
    checklistRows.map((r) => [r.node_id, { done: r.done ?? 0, total: r.total }]),
  );

  const blockerRows = db
    .query<{ node_id: string; count: number }, string[]>(
      `SELECT d.node_id, COUNT(*) AS count
       FROM node_dependencies d
       JOIN nodes b ON b.id = d.blocker_id
       WHERE d.node_id IN (${placeholders})
         AND b.status != 'done'
         AND b.archived_at IS NULL
       GROUP BY d.node_id`,
    )
    .all(...taskIds);
  const blockerMap = new Map(blockerRows.map((r) => [r.node_id, r.count]));

  return rows.map((row) => {
    const node = mapNodeRow(row);
    let projectId: string | null = null;
    let projectSlug: string | null = null;
    let projectTitle: string | null = null;
    let stageId: string | null = null;
    let stageTitle: string | null = null;
    let stageSortOrder: number | null = null;

    let currentParentId = node.parent_id;
    const seen = new Set<string>();
    while (currentParentId && !seen.has(currentParentId)) {
      seen.add(currentParentId);
      const container = containerMap.get(currentParentId);
      if (!container) {
        break;
      }
      if (container.node_type === "stage" && stageId === null) {
        stageId = container.id;
        stageTitle = container.title;
        stageSortOrder = container.sort_order;
      } else if (container.node_type === "project" && projectId === null) {
        projectId = container.id;
        projectSlug = container.slug;
        projectTitle = container.title;
      }
      currentParentId = container.parent_id;
    }

    const projMs = projectId ? projectMilestoneMap.get(projectId) : undefined;
    const projProgress = projectId ? projectProgressMap.get(projectId) : undefined;
    const progress = checklistMap.get(node.id) ?? { done: 0, total: 0 };
    const blockerCount = blockerMap.get(node.id) ?? 0;

    return {
      ...node,
      project_id: projectId,
      project_slug: projectSlug,
      project_title: projectTitle,
      stage_id: stageId,
      stage_title: stageTitle,
      stage_sort_order: stageSortOrder,
      project_deadline_at: projMs?.deadline_at ?? null,
      project_milestone_label: projMs?.label ?? null,
      project_tasks_done: projProgress?.done ?? 0,
      project_tasks_total: projProgress?.total ?? 0,
      checklist_done: progress.done,
      checklist_total: progress.total,
      blocker_count: blockerCount,
    };
  });
}

export function countDeferredTasks(db: Database, options: CountDeferredTasksOptions = {}): number {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const clauses: string[] = [
    "node_type = 'task'",
    "archived_at IS NULL",
    "status != 'done'",
    "defer_until IS NOT NULL",
    "defer_until > ?",
  ];
  const params: string[] = [nowIso];

  if (options.areaKey) {
    clauses.push("area_key = ?");
    params.push(options.areaKey);
  }
  if (options.scopeNodeId) {
    const scopeClause = buildBoardScopeClause(db, options.scopeNodeId);
    if (!scopeClause) {
      return 0;
    }
    clauses.push(scopeClause.sql);
    params.push(...scopeClause.params);
  }

  const row = db
    .query<{ count: number }, string[]>(
      `SELECT COUNT(*) AS count FROM nodes WHERE ${clauses.join(" AND ")}`,
    )
    .get(...params);
  return row?.count ?? 0;
}

export function getNodeDetail(db: Database, id: string): NodeDetail | null {
  const node = getNodeById(db, id);
  if (!node) {
    return null;
  }

  const ancestors = getAncestors(db, id);
  const checklists = listChecklists(db, id);
  const doneCount = checklists.filter((item) => item.done).length;
  const blockers = listBlockers(db, id);
  const dependents = listDependents(db, id);
  const unresolvedBlockerCount = countUnresolvedBlockers(db, id);

  return {
    node,
    ancestors,
    checklists,
    checklist_progress: {
      done: doneCount,
      total: checklists.length,
    },
    blockers,
    dependents,
    unresolved_blocker_count: unresolvedBlockerCount,
  };
}

export interface SearchNodesOptions {
  areaKey?: string;
  includeArchived?: boolean;
  limit?: number;
}

export function searchNodes(
  db: Database,
  query: string,
  options: SearchNodesOptions = {},
): NodeRecord[] {
  const trimmed = query.trim();
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (!options.includeArchived) {
    clauses.push("archived_at IS NULL");
  }
  if (options.areaKey) {
    clauses.push("area_key = ?");
    params.push(options.areaKey);
  }
  if (trimmed) {
    const stripped = trimmed.replace(/^#/, "");
    const pattern = `%${stripped}%`;
    clauses.push(
      "(title LIKE ? OR slug LIKE ? OR external_ref LIKE ? OR tags_json LIKE ? OR notes LIKE ? OR CAST(seq_id AS TEXT) = ?)",
    );
    params.push(pattern, pattern, pattern, pattern, pattern, stripped);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = options.limit ?? 30;
  params.push(limit);

  const rows = db
    .query<NodeRow, Array<string | number>>(
      `SELECT * FROM nodes ${where} ORDER BY updated_at DESC, seq_id DESC LIMIT ?`,
    )
    .all(...params);
  return rows.map(mapNodeRow);
}

export interface UpcomingDeadlineOptions {
  areaKey?: string;
}

function countRemainingTasksForScope(
  db: Database,
  areaKey: string,
  projectId: string | null,
): number {
  if (projectId) {
    const ids = [projectId, ...getDescendantIds(db, projectId)];
    const placeholders = ids.map(() => "?").join(", ");
    const row = db
      .query<{ count: number }, string[]>(
        `SELECT COUNT(*) AS count
         FROM nodes
         WHERE node_type = 'task'
           AND archived_at IS NULL
           AND status != 'done'
           AND id IN (${placeholders})`,
      )
      .get(...ids);
    return row?.count ?? 0;
  }

  const row = db
    .query<{ count: number }, [string]>(
      `SELECT COUNT(*) AS count
       FROM nodes
       WHERE node_type = 'task'
         AND archived_at IS NULL
         AND status != 'done'
         AND area_key = ?1`,
    )
    .get(areaKey);
  return row?.count ?? 0;
}

export function getNextUpcomingDeadlineSummary(
  db: Database,
  options: UpcomingDeadlineOptions = {},
): UpcomingDeadlineSummary | null {
  const milestoneClauses = ["status = 'upcoming'"];
  const milestoneParams: string[] = [];
  if (options.areaKey) {
    milestoneClauses.push("area_key = ?");
    milestoneParams.push(options.areaKey);
  }

  const milestone = db
    .query<
      {
        area_key: string;
        project_id: string | null;
        venue: string;
        phase: string;
        label: string;
        deadline_at: string;
      },
      string[]
    >(
      `SELECT area_key, project_id, venue, phase, label, deadline_at
       FROM milestones
       WHERE ${milestoneClauses.join(" AND ")}
       ORDER BY deadline_at ASC
       LIMIT 1`,
    )
    .get(...milestoneParams);

  const taskClauses = [
    "node_type = 'task'",
    "archived_at IS NULL",
    "status != 'done'",
    "due_at IS NOT NULL",
  ];
  const taskParams: string[] = [];
  if (options.areaKey) {
    taskClauses.push("area_key = ?");
    taskParams.push(options.areaKey);
  }

  const dueTask = db
    .query<{ id: string; area_key: string; title: string; due_at: string }, string[]>(
      `SELECT id, area_key, title, due_at
       FROM nodes
       WHERE ${taskClauses.join(" AND ")}
       ORDER BY due_at ASC
       LIMIT 1`,
    )
    .get(...taskParams);

  if (!milestone && !dueTask) {
    return null;
  }

  const useMilestone =
    milestone !== null &&
    (dueTask === null || milestone.deadline_at.localeCompare(dueTask.due_at) <= 0);

  if (useMilestone && milestone) {
    const labelParts = [milestone.venue, milestone.label || milestone.phase].filter(Boolean);
    return {
      source: "milestone",
      area_key: milestone.area_key,
      label: labelParts.join(" "),
      deadline_at: milestone.deadline_at,
      node_id: null,
      project_id: milestone.project_id,
      remaining_tasks: countRemainingTasksForScope(db, milestone.area_key, milestone.project_id),
    };
  }

  if (dueTask) {
    return {
      source: "node_due",
      area_key: dueTask.area_key,
      label: dueTask.title,
      deadline_at: dueTask.due_at,
      node_id: dueTask.id,
      project_id: null,
      remaining_tasks: 1,
    };
  }

  return null;
}
