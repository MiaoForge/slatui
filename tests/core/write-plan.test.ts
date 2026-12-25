import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema.ts";
import { computeCardRevision } from "../../src/core/card-yaml.ts";
import { openDatabase } from "../../src/core/db.ts";
import { addChecklistItem, listChecklists } from "../../src/core/repos/checklists.ts";
import { addDependency, listBlockers } from "../../src/core/repos/deps.ts";
import {
  acceptInboxDraft,
  createInboxDraft,
  getInboxDraftById,
  listInboxDrafts,
} from "../../src/core/repos/inbox.ts";
import { listMilestones } from "../../src/core/repos/milestones.ts";
import {
  createNode,
  getNodeById,
  getNodeDetail,
  listBoardTasks,
  listNodes,
  undoLastActivity,
  updateNode,
} from "../../src/core/repos/nodes.ts";
import {
  capturePlanExpectedRefs,
  executeWritePlan,
  mergeStagedPlans,
  PlanConflictError,
  type StagedWritePlan,
  writePlanToInboxPayload,
} from "../../src/core/write-plan.ts";

const config = ConfigSchema.parse({});
const now = new Date("2026-12-26T01:00:00.000Z");

function emptyPlan(): StagedWritePlan {
  return {
    note: null,
    create_project: null,
    create_tasks: [],
    update_tasks: [],
    create_milestones: [],
  };
}

describe("core/write-plan", () => {
  test("direct commit and Inbox roundtrip produce equivalent project notes, tasks, checklists, deps, and milestones", () => {
    const directDb = openDatabase({ dbPath: ":memory:" });
    const inboxDb = openDatabase({ dbPath: ":memory:" });
    try {
      const buildPlan = (slug: string): StagedWritePlan => ({
        note: `Ship ${slug}`,
        create_project: {
          slug,
          title: slug,
          area_key: "oss",
          notes: "Retain weekly review notes",
          existing_seq_id: null,
          expected_project_id: null,
        },
        create_tasks: [
          {
            title: `Prepare ${slug}`,
            area_key: "oss",
            target_project_ref: `@${slug}`,
            target_stage_title: "Build",
            kind: "code",
            priority: "high",
            status: "backlog",
            due_at: "2027-01-08T01:30:00.000Z",
            scheduled_at: null,
            defer_until: null,
            external_ref: "local://a",
            blocker_note: null,
            recurrence: null,
            notes: "task note",
            checklist: [
              { title: "First", done: true },
              { title: "Next", done: false },
            ],
            blocked_by_refs: [],
          },
          {
            title: `Send ${slug}`,
            area_key: "oss",
            target_project_ref: `@${slug}`,
            target_stage_title: "Build",
            kind: "doc",
            priority: "med",
            status: "backlog",
            due_at: null,
            scheduled_at: null,
            defer_until: null,
            external_ref: null,
            blocker_note: null,
            recurrence: null,
            notes: "",
            checklist: [],
            blocked_by_refs: [`Prepare ${slug}`],
          },
        ],
        update_tasks: [],
        create_milestones: [
          {
            area_key: "oss",
            target_project_ref: `@${slug}`,
            venue: "Ship",
            phase: "release",
            deadline_at: "2027-01-08T01:30:00.000Z",
            timezone: "local",
          },
        ],
      });

      const extractFacts = (db: typeof directDb, slug: string) => {
        const proj = listNodes(db, { nodeType: "project" })[0];
        const tasks = listBoardTasks(db).map((t) => ({
          title: t.title.replace(slug, "NAME"),
          area_key: t.area_key,
          kind: t.kind,
          priority: t.priority,
          due_at: t.due_at,
          external_ref: t.external_ref,
          notes: t.notes,
          stage: t.stage_title,
          checklist: listChecklists(db, t.id).map((c) => ({ title: c.title, done: c.done })),
          blockers: listBlockers(db, t.id).map((b) => b.title.replace(slug, "NAME")),
        }));
        const milestones = listMilestones(db).map((m) => ({
          venue: m.venue,
          phase: m.phase,
          deadline_at: m.deadline_at,
          area_key: m.area_key,
        }));
        return { projectNotes: proj?.notes, tasks, milestones };
      };

      executeWritePlan(directDb, config, buildPlan("delta"), { now });
      const converted = writePlanToInboxPayload(buildPlan("epsilon"), config);
      const draft = createInboxDraft(inboxDb, {
        area_key: converted.areaKey,
        source: "manual",
        parse_state: "parsed",
        raw_text: "plan",
        parsed_payload: converted.payload,
      });
      acceptInboxDraft(inboxDb, draft.id, config, { now });

      expect(extractFacts(inboxDb, "epsilon")).toEqual(extractFacts(directDb, "delta"));
      expect(extractFacts(directDb, "delta").projectNotes).toBe("Retain weekly review notes");
    } finally {
      directDb.close();
      inboxDb.close();
    }
  });

  test("write_plan draft stores explicit schema_version 1 and rejects unsupported versions", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const existing = createNode(db, { area_key: "life", node_type: "task", title: "Old" });
      const rev = computeCardRevision(
        getNodeDetail(db, existing.id) as NonNullable<ReturnType<typeof getNodeDetail>>,
      );
      const plan: StagedWritePlan = {
        ...emptyPlan(),
        create_tasks: [
          {
            title: "New",
            area_key: "life",
            target_project_ref: null,
            target_stage_title: null,
            kind: "errand",
            priority: "med",
            status: "backlog",
            due_at: null,
            scheduled_at: null,
            defer_until: null,
            external_ref: null,
            blocker_note: null,
            recurrence: null,
            notes: "",
            checklist: [],
            blocked_by_refs: [`#${existing.seq_id}`],
          },
        ],
        update_tasks: [
          {
            ref: `#${existing.seq_id}`,
            target_id: existing.id,
            target_seq_id: existing.seq_id,
            target_title: existing.title,
            target_area_key: existing.area_key,
            current_status: existing.status,
            expected_revision: rev,
            title: "Updated",
            add_checklist: [],
            add_blocked_by_refs: [],
          },
        ],
      };

      const converted = writePlanToInboxPayload(plan, config);
      expect(converted.payload.proposal_type).toBe("write_plan");
      expect(converted.payload.schema_version).toBe(1);

      const badVersion = createInboxDraft(db, {
        source: "manual",
        parse_state: "parsed",
        raw_text: "bad",
        parsed_payload: { ...converted.payload, schema_version: 99 },
      });
      expect(() => acceptInboxDraft(db, badVersion.id, config, { now })).toThrow(/schema_version/i);
      expect(listBoardTasks(db)).toHaveLength(1);
      expect(getInboxDraftById(db, badVersion.id)?.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  test("rejects missing, ambiguous, self, and cyclic dependencies atomically", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const a = createNode(db, { area_key: "life", node_type: "task", title: "A" });
      const b = createNode(db, { area_key: "life", node_type: "task", title: "B" });
      addDependency(db, a.id, b.id);

      const mkTask = (title: string, blocked_by_refs: string[]) => ({
        title,
        area_key: "life",
        target_project_ref: null,
        target_stage_title: null,
        kind: "misc",
        priority: "med" as const,
        status: "backlog" as const,
        due_at: null,
        scheduled_at: null,
        defer_until: null,
        external_ref: null,
        blocker_note: null,
        recurrence: null,
        notes: "",
        checklist: [],
        blocked_by_refs,
      });

      expect(() =>
        executeWritePlan(db, config, {
          ...emptyPlan(),
          create_tasks: [mkTask("MissingDep", ["#9999"])],
        }),
      ).toThrow(/Dependency not found/i);

      expect(() =>
        executeWritePlan(db, config, {
          ...emptyPlan(),
          create_tasks: [mkTask("Same", []), mkTask("Same", []), mkTask("Wait", ["Same"])],
        }),
      ).toThrow(/Ambiguous dependency/i);

      expect(() =>
        executeWritePlan(db, config, {
          ...emptyPlan(),
          update_tasks: [
            {
              ref: `#${a.seq_id}`,
              target_id: a.id,
              target_seq_id: a.seq_id,
              target_title: a.title,
              target_area_key: a.area_key,
              current_status: a.status,
              add_checklist: [],
              add_blocked_by_refs: [`#${a.seq_id}`],
            },
          ],
        }),
      ).toThrow(/Self-dependency/i);

      expect(() =>
        executeWritePlan(db, config, {
          ...emptyPlan(),
          update_tasks: [
            {
              ref: `#${b.seq_id}`,
              target_id: b.id,
              target_seq_id: b.seq_id,
              target_title: b.title,
              target_area_key: b.area_key,
              current_status: b.status,
              add_checklist: [],
              add_blocked_by_refs: [`#${a.seq_id}`],
            },
          ],
        }),
      ).toThrow(/cycle/i);

      expect(() =>
        executeWritePlan(db, config, {
          ...emptyPlan(),
          create_tasks: [mkTask("Warm", ["Cool"]), mkTask("Cool", ["Warm"])],
        }),
      ).toThrow(/cycle/i);

      expect(listBoardTasks(db)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("undo removes only newly added dependency edges and restores multiple updated tasks", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const t1 = createNode(db, { area_key: "life", node_type: "task", title: "One" });
      const t2 = createNode(db, { area_key: "life", node_type: "task", title: "Two" });
      const t3 = createNode(db, { area_key: "life", node_type: "task", title: "Three" });
      addDependency(db, t3.id, t1.id);

      const converted = writePlanToInboxPayload(
        {
          ...emptyPlan(),
          update_tasks: [
            {
              ref: `#${t1.seq_id}`,
              target_id: t1.id,
              target_seq_id: t1.seq_id,
              target_title: t1.title,
              target_area_key: t1.area_key,
              current_status: t1.status,
              title: "One edited",
              add_checklist: [],
              add_blocked_by_refs: [],
            },
            {
              ref: `#${t3.seq_id}`,
              target_id: t3.id,
              target_seq_id: t3.seq_id,
              target_title: t3.title,
              target_area_key: t3.area_key,
              current_status: t3.status,
              title: "Three edited",
              add_checklist: [{ title: "Extra", done: false }],
              add_blocked_by_refs: [`#${t1.seq_id}`, `#${t2.seq_id}`],
            },
          ],
        },
        config,
      );
      const draft = createInboxDraft(db, {
        source: "manual",
        parse_state: "parsed",
        raw_text: "multi update",
        parsed_payload: converted.payload,
      });
      acceptInboxDraft(db, draft.id, config, { now });
      expect(listBlockers(db, t3.id).map((n) => n.id)).toEqual([t1.id, t2.id]);
      expect(getNodeById(db, t1.id)?.title).toBe("One edited");

      expect(undoLastActivity(db)?.action).toBe("apply_draft");
      expect(getNodeById(db, t1.id)?.title).toBe("One");
      expect(getNodeById(db, t3.id)?.title).toBe("Three");
      expect(listChecklists(db, t3.id)).toHaveLength(0);
      expect(listBlockers(db, t3.id).map((n) => n.id)).toEqual([t1.id]);
      expect(getInboxDraftById(db, draft.id)?.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  test("mergeStagedPlans blocks conflicting projects, untargeted reassignment, and duplicate target updates", () => {
    const proj = (slug: string): StagedWritePlan => ({
      ...emptyPlan(),
      create_project: {
        slug,
        title: slug,
        area_key: "life",
        notes: "",
        existing_seq_id: null,
        expected_project_id: null,
      },
    });
    expect(() => mergeStagedPlans(proj("river"), proj("sea"))).toThrow(/multiple project/i);

    const untargeted: StagedWritePlan = {
      ...emptyPlan(),
      create_tasks: [
        {
          title: "Loose",
          area_key: "life",
          target_project_ref: null,
          target_stage_title: null,
          kind: "misc",
          priority: "med",
          status: "backlog",
          due_at: null,
          scheduled_at: null,
          defer_until: null,
          external_ref: null,
          blocker_note: null,
          recurrence: null,
          notes: "",
          checklist: [],
          blocked_by_refs: [],
        },
      ],
    };
    expect(() => mergeStagedPlans(proj("river"), untargeted)).toThrow(/untargeted items/i);

    const upd = (title: string): StagedWritePlan => ({
      ...emptyPlan(),
      update_tasks: [
        {
          ref: "#1",
          target_id: "id-1",
          target_seq_id: 1,
          target_title: "Old",
          target_area_key: "life",
          current_status: "backlog",
          title,
          add_checklist: [],
          add_blocked_by_refs: [],
        },
      ],
    });
    expect(() => mergeStagedPlans(upd("A"), upd("B"))).toThrow(/same task/i);
  });

  test("detects concurrent card checklist edits and project slug races across WAL connections", () => {
    const dir = mkdtempSync(join(tmpdir(), "slt-wp-"));
    const dbPath = join(dir, "wp.db");
    const db = openDatabase({ dbPath });
    const other = openDatabase({ dbPath });
    try {
      const task = createNode(db, { area_key: "life", node_type: "task", title: "Original" });
      const baseRev = computeCardRevision(
        getNodeDetail(db, task.id) as NonNullable<ReturnType<typeof getNodeDetail>>,
      );
      const draft = createInboxDraft(db, {
        source: "manual",
        parse_state: "parsed",
        raw_text: "rename",
        parsed_payload: {
          proposal_type: "update_task",
          ref: `#${task.seq_id}`,
          target_id: task.id,
          expected_revision: baseRev,
          patch: { title: "Proposed" },
        },
      });
      addChecklistItem(other, task.id, "Peer step", false);
      expect(() => acceptInboxDraft(db, draft.id, config, { now })).toThrow(PlanConflictError);
      expect(getNodeById(db, task.id)?.title).toBe("Original");
      expect(getInboxDraftById(db, draft.id)?.status).toBe("pending");

      const projDraftPayload = writePlanToInboxPayload(
        {
          ...emptyPlan(),
          create_project: {
            slug: "cove",
            title: "Cove",
            area_key: "life",
            notes: "",
            existing_seq_id: null,
            expected_project_id: null,
          },
          create_tasks: [
            {
              title: "Prepare cove",
              area_key: "life",
              target_project_ref: "@cove",
              target_stage_title: null,
              kind: "misc",
              priority: "med",
              status: "backlog",
              due_at: null,
              scheduled_at: null,
              defer_until: null,
              external_ref: null,
              blocker_note: null,
              recurrence: null,
              notes: "",
              checklist: [],
              blocked_by_refs: [],
            },
          ],
        },
        config,
      );
      const projDraft = createInboxDraft(db, {
        source: "manual",
        parse_state: "parsed",
        raw_text: "new proj",
        parsed_payload: projDraftPayload.payload,
      });
      createNode(other, {
        area_key: "research",
        node_type: "project",
        slug: "cove",
        title: "Independent",
      });
      expect(() => acceptInboxDraft(db, projDraft.id, config, { now })).toThrow(PlanConflictError);
      expect(listInboxDrafts(db, { status: "pending" })).toHaveLength(2);
      expect(updateNode).toBeDefined();
    } finally {
      db.close(true);
      other.close(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects replaced seq_id and slug identities across undo + recreate for legacy updates, projects, and blockers", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      // 1. Legacy update bound at preview time rejects a recreated #1 with a different UUID.
      const first = createNode(db, { area_key: "life", node_type: "task", title: "First" });
      const rev = computeCardRevision(
        getNodeDetail(db, first.id) as NonNullable<ReturnType<typeof getNodeDetail>>,
      );
      const legacyDraft = createInboxDraft(db, {
        source: "manual",
        parse_state: "parsed",
        raw_text: "rename",
        parsed_payload: { proposal_type: "update_task", ref: "#1", patch: { title: "Draft" } },
      });
      undoLastActivity(db);
      const second = createNode(db, { area_key: "life", node_type: "task", title: "Second" });
      expect(second.seq_id).toBe(1);
      expect(() =>
        acceptInboxDraft(db, legacyDraft.id, config, {
          now,
          expectedTargetRevisions: { [first.id]: rev },
        }),
      ).toThrow(PlanConflictError);
      expect(getNodeById(db, second.id)?.title).toBe("Second");
      expect(getInboxDraftById(db, legacyDraft.id)?.status).toBe("pending");

      // 2. Stored expected_refs block swapped blocker and project identities.
      const basePlan: StagedWritePlan = {
        ...emptyPlan(),
        create_tasks: [
          {
            title: "Child",
            area_key: "life",
            target_project_ref: null,
            target_stage_title: null,
            kind: "misc",
            priority: "med",
            status: "backlog",
            due_at: null,
            scheduled_at: null,
            defer_until: null,
            external_ref: null,
            blocker_note: null,
            recurrence: null,
            notes: "",
            checklist: [],
            blocked_by_refs: ["#1"],
          },
        ],
      };
      const blockerRefs = capturePlanExpectedRefs(db, basePlan);
      const blockerDraft = createInboxDraft(db, {
        source: "manual",
        parse_state: "parsed",
        raw_text: "blocker",
        parsed_payload: writePlanToInboxPayload({ ...basePlan, expected_refs: blockerRefs }, config)
          .payload,
      });
      undoLastActivity(db);
      createNode(db, { area_key: "life", node_type: "task", title: "Third" });
      expect(() => acceptInboxDraft(db, blockerDraft.id, config, { now })).toThrow(
        PlanConflictError,
      );

      const proj = createNode(db, {
        area_key: "life",
        node_type: "project",
        slug: "cove",
        title: "Old cove",
      });
      const firstTask = basePlan.create_tasks[0];
      if (!firstTask) throw new Error("missing task");
      const projPlan: StagedWritePlan = {
        ...emptyPlan(),
        create_tasks: [{ ...firstTask, target_project_ref: "@cove", blocked_by_refs: [] }],
      };
      const projRefs = capturePlanExpectedRefs(db, projPlan);
      expect(projRefs.projects?.["@cove"]).toBe(proj.id);
      const projDraft = createInboxDraft(db, {
        source: "manual",
        parse_state: "parsed",
        raw_text: "proj",
        parsed_payload: writePlanToInboxPayload({ ...projPlan, expected_refs: projRefs }, config)
          .payload,
      });
      undoLastActivity(db);
      createNode(db, {
        area_key: "life",
        node_type: "project",
        slug: "cove",
        title: "New cove",
      });
      expect(() => acceptInboxDraft(db, projDraft.id, config, { now })).toThrow(PlanConflictError);
    } finally {
      db.close();
    }
  });
});
