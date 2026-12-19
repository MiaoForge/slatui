import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { addChecklistItem, listChecklists } from "../../src/core/repos/checklists.ts";
import {
  acceptInboxDraft,
  applyDecomposeDraft,
  createInboxDraft,
  discardInboxDraft,
  getInboxDraftById,
  listInboxDrafts,
  updateInboxDraft,
} from "../../src/core/repos/inbox.ts";
import { listMilestones } from "../../src/core/repos/milestones.ts";
import {
  createNode,
  getNodeById,
  listNodes,
  listProjects,
  undoLastActivity,
} from "../../src/core/repos/nodes.ts";

function makeDbAndConfig() {
  const db = openDatabase({ dbPath: ":memory:" });
  const config = ConfigSchema.parse({});
  return { db, config };
}

describe("inbox repository", () => {
  test("supports CRUD and discard lifecycle", () => {
    const { db } = makeDbAndConfig();
    try {
      const created = createInboxDraft(db, {
        area_key: "research",
        source: "pipe",
        route_used: "private",
        model_used: "qwen4-35b",
        parse_state: "parsed",
        raw_text: "run ablation table",
        parsed_payload: {
          summary: "Empty draft",
          suggested_area: "research",
          create_project: null,
          tasks: [],
          milestones: [],
        },
      });
      expect(created.status).toBe("pending");
      expect(getInboxDraftById(db, created.id)?.raw_text).toBe("run ablation table");

      const updated = updateInboxDraft(db, created.id, {
        parse_state: "unparsed",
        model_used: "qwen4-35b-v2",
      });
      expect(updated.parse_state).toBe("unparsed");
      expect(updated.model_used).toBe("qwen4-35b-v2");

      const pending = listInboxDrafts(db, { status: "pending", areaKey: "research" });
      expect(pending).toHaveLength(1);

      const discarded = discardInboxDraft(db, created.id);
      expect(discarded.status).toBe("discarded");
      expect(discarded.resolved_at).not.toBeNull();
      expect(() => discardInboxDraft(db, created.id)).toThrow(/already discarded/);
    } finally {
      db.close();
    }
  });

  test("applyDecomposeDraft reuses existing project slug and inherits privacy", () => {
    const { db, config } = makeDbAndConfig();
    try {
      const existingProj = createNode(db, {
        area_key: "oss",
        node_type: "project",
        slug: "slatui",
        title: "Slatui Core",
        privacy: "private",
      });

      const result = applyDecomposeDraft(
        db,
        {
          summary: "Ship Phase 4A",
          suggested_area: "oss",
          create_project: {
            slug: "slatui",
            title: "Duplicate Attempt",
            area_key: "oss",
          },
          tasks: [
            {
              title: "Ship Phase 4A",
              area_key: "oss",
              target_project_ref: null,
              target_stage_title: "AI Engine",
              kind: "code",
              priority: "high",
              status: "backlog",
              external_ref: "PR #12",
              due_at: "2026-12-25",
              scheduled_at: null,
              defer_until: null,
              recurrence: null,
              blocker_note: null,
              checklist: ["Write router", "Add tests"],
              blocked_by_refs: [],
              notes: "Keep fail-closed",
            },
          ],
          milestones: [
            {
              venue: "v0.3.0",
              area_key: "oss",
              target_project_ref: "@slatui",
              phase: "release",
              deadline_at: "2026-12-30",
              timezone: "UTC",
            },
          ],
        },
        config,
        { now: new Date("2026-12-19T00:00:00.000Z") },
      );

      expect(result.project?.id).toBe(existingProj.id);
      expect(listProjects(db)).toHaveLength(1);
      expect(result.tasks).toHaveLength(1);
      expect(result.tasks[0]?.privacy).toBe("private");
      expect(result.checklistCount).toBe(2);
      expect(result.milestones).toHaveLength(1);

      const createdTask = result.tasks[0];
      expect(createdTask).toBeDefined();
      if (!createdTask) return;
      expect(listChecklists(db, createdTask.id)).toHaveLength(2);
      const stages = listNodes(db, { parentId: existingProj.id, nodeType: "stage" });
      expect(stages.map((s) => s.title)).toEqual(["AI Engine"]);
      expect(listMilestones(db, { projectId: existingProj.id })).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("acceptInboxDraft executes atomically and rejects unparsed drafts", () => {
    const { db, config } = makeDbAndConfig();
    try {
      const unparsed = createInboxDraft(db, {
        area_key: "research",
        source: "pipe",
        parse_state: "unparsed",
        raw_text: "offline note",
      });
      expect(() => acceptInboxDraft(db, unparsed.id, config)).toThrow(/not parsed/);
      expect(getInboxDraftById(db, unparsed.id)?.status).toBe("pending");

      const parsed = createInboxDraft(db, {
        area_key: "life",
        source: "manual",
        parse_state: "parsed",
        raw_text: "book dentist",
        parsed_payload: {
          summary: "Book dentist",
          suggested_area: "life",
          create_project: null,
          tasks: [
            {
              title: "Book dentist appointment",
              area_key: "life",
              target_project_ref: null,
              target_stage_title: null,
              kind: "health",
              priority: "med",
              status: "backlog",
              external_ref: null,
              due_at: null,
              defer_until: null,
              recurrence: null,
              blocker_note: null,
              checklist: ["Call clinic"],
              notes: "",
            },
          ],
          milestones: [],
        },
      });

      const applied = acceptInboxDraft(db, parsed.id, config);
      expect(applied.tasks).toHaveLength(1);
      expect(applied.tasks[0]?.privacy).toBe("private");
      expect(getInboxDraftById(db, parsed.id)?.status).toBe("accepted");
      expect(getInboxDraftById(db, parsed.id)?.resolved_at).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test("acceptInboxDraft applies update_task proposals and preserves multi-area draft assignments", () => {
    const { db, config } = makeDbAndConfig();
    try {
      const existing = createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Initial task",
        status: "backlog",
        priority: "low",
      });

      const updateDraft = createInboxDraft(db, {
        area_key: "research",
        source: "manual",
        parse_state: "parsed",
        raw_text: `Update #${existing.seq_id}`,
        parsed_payload: {
          proposal_type: "update_task",
          ref: `#${existing.seq_id}`,
          patch: {
            status: "in_progress",
            priority: "urgent",
            add_checklist: ["Step 1"],
          },
        },
      });

      const updateRes = acceptInboxDraft(db, updateDraft.id, config);
      expect(updateRes.tasks).toHaveLength(1);
      expect(updateRes.checklistCount).toBe(1);
      const reloaded = getNodeById(db, existing.id);
      expect(reloaded?.status).toBe("in_progress");
      expect(reloaded?.priority).toBe("urgent");
      expect(listChecklists(db, existing.id)).toHaveLength(1);
      expect(undoLastActivity(db)?.action).toBe("apply_draft");
      expect(getNodeById(db, existing.id)).toEqual(existing);
      expect(listChecklists(db, existing.id)).toHaveLength(0);
      expect(getInboxDraftById(db, updateDraft.id)?.status).toBe("pending");
      acceptInboxDraft(db, updateDraft.id, config);
      expect(getInboxDraftById(db, updateDraft.id)?.status).toBe("accepted");

      const multiAreaDraft = createInboxDraft(db, {
        area_key: "research",
        source: "pipe",
        parse_state: "parsed",
        raw_text: "finish paper and renew lease",
        parsed_payload: {
          summary: "Mixed tasks",
          suggested_area: "research",
          create_project: null,
          tasks: [
            {
              title: "Finish paper intro",
              area_key: "research",
              target_project_ref: null,
              target_stage_title: null,
              kind: "paper",
              priority: "high",
              status: "backlog",
              due_at: null,
              defer_until: null,
              external_ref: null,
              recurrence: null,
              blocker_note: null,
              notes: "",
              checklist: [],
            },
            {
              title: "Renew apartment lease",
              area_key: "life",
              target_project_ref: null,
              target_stage_title: null,
              kind: "errand",
              priority: "med",
              status: "backlog",
              due_at: null,
              defer_until: null,
              external_ref: null,
              recurrence: null,
              blocker_note: null,
              notes: "",
              checklist: [],
            },
          ],
          milestones: [],
        },
      });

      const multiRes = acceptInboxDraft(db, multiAreaDraft.id, config);
      expect(multiRes.tasks.map((t) => t.area_key)).toEqual(["research", "life"]);
    } finally {
      db.close();
    }
  });

  test("applyDecomposeDraft supports mixed string and { title, done } checklist items", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = ConfigSchema.parse({});
    try {
      const res = applyDecomposeDraft(
        db,
        {
          summary: "ZTE review",
          suggested_area: "research",
          create_project: null,
          tasks: [
            {
              title: "ZTE 第一期验收",
              area_key: "research",
              target_project_ref: null,
              target_stage_title: null,
              kind: "meet",
              priority: "high",
              status: "waiting",
              due_at: null,
              scheduled_at: "2026-12-22",
              defer_until: null,
              external_ref: null,
              recurrence: null,
              blocker_note: "等待老师审核 slides",
              notes: "下午，具体时段待定",
              checklist: [
                { title: "准备验收 slides", done: true },
                "跟进老师审核",
                { title: "准备项目介绍", done: false },
              ],
              blocked_by_refs: [],
            },
          ],
          milestones: [],
        },
        config,
      );

      expect(res.checklistCount).toBe(3);
      const taskId = res.tasks[0]?.id;
      expect(taskId).toBeDefined();
      const items = listChecklists(db, taskId as string);
      expect(items.map((i) => ({ title: i.title, done: i.done }))).toEqual([
        { title: "准备验收 slides", done: true },
        { title: "跟进老师审核", done: false },
        { title: "准备项目介绍", done: false },
      ]);
    } finally {
      db.close();
    }
  });
});

test("draft references preserve stage ancestry and unresolved references keep drafts pending", () => {
  const { db, config } = makeDbAndConfig();
  try {
    const project = createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "paper27",
      title: "Paper",
    });
    for (const ref of ["@paper27", "paper27", "@missing"]) {
      const draft = createInboxDraft(db, {
        source: "pipe",
        route_used: "private",
        raw_text: "draft",
        parse_state: "parsed",
        parsed_payload: {
          summary: "Draft",
          suggested_area: "research",
          tasks: [
            {
              title: "Write",
              area_key: "research",
              target_stage_title: "Review",
              target_project_ref: ref,
            },
          ],
        },
      });
      if (ref === "@missing") {
        expect(() => acceptInboxDraft(db, draft.id, config)).toThrow(/Project not found/);
        expect(getInboxDraftById(db, draft.id)?.status).toBe("pending");
      } else {
        const result = acceptInboxDraft(db, draft.id, config);
        expect(getNodeById(db, result.tasks[0]?.parent_id ?? "")?.parent_id).toBe(project.id);
      }
    }
  } finally {
    db.close();
  }
});

test("undo restores a pending batch, preserves reused projects and refuses changed checklists", () => {
  const { db, config } = makeDbAndConfig();
  try {
    const project = createNode(db, {
      area_key: "research",
      node_type: "project",
      slug: "paper27",
      title: "Paper",
    });
    const draft = createInboxDraft(db, {
      source: "pipe",
      route_used: "private",
      raw_text: "draft",
      parse_state: "parsed",
      parsed_payload: {
        summary: "Draft",
        suggested_area: "research",
        tasks: ["One", "Two"].map((title) => ({
          title,
          area_key: "research",
          target_stage_title: "Review",
          target_project_ref: "@paper27",
          checklist: ["Test"],
        })),
        milestones: [
          {
            area_key: "research",
            target_project_ref: "paper27",
            venue: "Conference",
            phase: "full",
            deadline_at: "2030-01-01",
          },
        ],
      },
    });
    acceptInboxDraft(db, draft.id, config);
    expect(undoLastActivity(db)?.action).toBe("apply_draft");
    expect(listNodes(db).map((n) => n.id)).toEqual([project.id]);
    expect(listMilestones(db)).toHaveLength(0);
    expect(getInboxDraftById(db, draft.id)?.status).toBe("pending");
    const result = acceptInboxDraft(db, draft.id, config);
    addChecklistItem(db, result.tasks[0]?.id ?? "", "Another edit");
    expect(undoLastActivity(db)?.message).toContain("changed");
    expect(listNodes(db)).toHaveLength(4);
    expect(getInboxDraftById(db, draft.id)?.status).toBe("accepted");
  } finally {
    db.close();
  }
});

test("acceptance rejects a stale preview after another WAL writer edits the draft", () => {
  const dir = mkdtempSync(join(tmpdir(), "slt-review-"));
  const dbPath = join(dir, "review.db");
  const db = openDatabase({ dbPath });
  const other = openDatabase({ dbPath });
  try {
    const draft = createInboxDraft(db, {
      raw_text: "notes",
      source: "manual",
      parse_state: "parsed",
      parsed_payload: {
        summary: "One",
        suggested_area: "oss",
        tasks: [{ title: "Original", area_key: "oss" }],
      },
    });
    updateInboxDraft(other, draft.id, {
      parsed_payload: {
        summary: "Two",
        suggested_area: "oss",
        tasks: [{ title: "Replacement", area_key: "oss" }],
      },
    });
    expect(() =>
      acceptInboxDraft(db, draft.id, ConfigSchema.parse({}), { expectedDraft: draft }),
    ).toThrow(/changed/);
    expect(listNodes(db)).toHaveLength(0);
    expect(getInboxDraftById(other, draft.id)?.status).toBe("pending");
  } finally {
    db.close(true);
    other.close(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
