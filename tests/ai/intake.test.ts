import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import {
  applyDeterministicSlotAnswers,
  buildIntakeSchemaPrompt,
  compileIntakeToStagedPlan,
  evaluateIntakeState,
  IntakeStateSchema,
  type IntakeStateWire,
  IntakeStateWireSchema,
  mergeIntakeReply,
  normalizeIntakeWireState,
  normalizeWireSlot,
  resolveItemKind,
  resolveSkippedIntakeState,
  stripRedundantStagePrefix,
  toWireIntakeState,
} from "../../src/ai/intake.ts";
import { workspaceScope } from "../../src/ai/scope.ts";
import {
  buildStagingTool,
  commitStagedPlan,
  formatStagedPlanPreview,
  resolveAreaConfigByAlias,
} from "../../src/ai/tools.ts";
import { runNaturalLanguageCli } from "../../src/ai/workflows.ts";
import { DEFAULT_INTAKE_YAML, parseIntakeYaml } from "../../src/config/intake.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { listChecklists } from "../../src/core/repos/checklists.ts";
import { listInboxDrafts } from "../../src/core/repos/inbox.ts";
import { listMilestones } from "../../src/core/repos/milestones.ts";
import { createNode, listBoardTasks, listNodes, listProjects } from "../../src/core/repos/nodes.ts";

function makeUsage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 10, text: 5, reasoning: 5 },
  };
}

function makeConfig() {
  return ConfigSchema.parse({
    ai: {
      cli_write_mode: "confirm",
      default_private_profile: "local",
      profiles: {
        local: {
          protocol: "openai-compatible",
          trust: "private",
          base_url: "http://127.0.0.1:8184/v1",
          model: "mock-local",
        },
      },
    },
  });
}

function submitIntakeStream(input: IntakeStateWire) {
  return {
    stream: simulateReadableStream({
      chunks: [
        {
          type: "tool-call" as const,
          toolCallId: `intake-${Math.random().toString(36).slice(2, 8)}`,
          toolName: "submit_intake",
          input: JSON.stringify(input),
        },
        {
          type: "finish" as const,
          finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
          usage: makeUsage(),
        },
      ],
    }),
  };
}

const KNOWN = (value: string) => ({ state: "known" as const, value });
const TBD = { state: "tbd" as const, value: null };
const MISSING = { state: "missing" as const, value: null };

describe("Declarative Intake Paradigm Engine", () => {
  const spec = parseIntakeYaml(DEFAULT_INTAKE_YAML);
  const strictCustomSpec = structuredClone(spec);
  if (strictCustomSpec.archetypes.event?.slots.prep_steps) {
    strictCustomSpec.archetypes.event.slots.prep_steps.ask_if_missing = true;
  }
  if (strictCustomSpec.archetypes.deliverable?.slots.scope) {
    strictCustomSpec.archetypes.deliverable.slots.scope.required = true;
    strictCustomSpec.archetypes.deliverable.slots.scope.ask_if_missing = true;
  }
  if (strictCustomSpec.archetypes.deliverable?.slots.due_date) {
    strictCustomSpec.archetypes.deliverable.slots.due_date.required = true;
    strictCustomSpec.archetypes.deliverable.slots.due_date.ask_if_missing = true;
  }
  if (strictCustomSpec.archetypes.plan?.slots.deadline) {
    strictCustomSpec.archetypes.plan.slots.deadline.ask_if_missing = true;
  }
  const STRICT_CUSTOM_YAML = DEFAULT_INTAKE_YAML.replace(
    /(\n {6}prep_steps:[\s\S]*?ask_if_missing: )false/,
    "$1true",
  )
    .replace(/(\n {6}scope:[\s\S]*?required: )false/, "$1true")
    .replace(/(\n {6}scope:[\s\S]*?ask_if_missing: )false/, "$1true")
    .replace(/(\n {6}due_date:[\s\S]*?required: )false/, "$1true")
    .replace(/(\n {6}due_date:[\s\S]*?ask_if_missing: )false/, "$1true")
    .replace(/(\n {6}deadline:[\s\S]*?ask_if_missing: )false/, "$1true");
  const config = makeConfig();
  const now = new Date("2026-12-19T10:00:00.000Z");

  test("normalizeWireSlot, normalizeIntakeWireState, and toWireIntakeState round-trip flat 3-state encoding", () => {
    expect(normalizeWireSlot(null)).toEqual(MISSING);
    expect(normalizeWireSlot(undefined)).toEqual(MISSING);
    expect(normalizeWireSlot("   ")).toEqual(MISSING);
    expect(normalizeWireSlot("tbd")).toEqual(TBD);
    expect(normalizeWireSlot("TBD")).toEqual(TBD);
    expect(normalizeWireSlot("待定")).toEqual(TBD);
    expect(normalizeWireSlot("不确定")).toEqual(TBD);
    expect(normalizeWireSlot("无")).toEqual(TBD);
    expect(normalizeWireSlot("ZTE 第一期验收")).toEqual(KNOWN("ZTE 第一期验收"));

    const wire: IntakeStateWire = {
      shape: "single_card",
      archetype: "event",
      project: null,
      items: [
        {
          archetype: "event",
          title: "ZTE 第一期验收",
          area: "research",
          date: "2026-12-22",
          time_window: "待定",
          location_or_format: null,
          checklist: [{ title: "准备 slides", done: true }],
        },
      ],
      note: null,
    };

    const normalized = normalizeIntakeWireState(wire);
    expect(normalized.items[0]?.slots.title).toEqual(KNOWN("ZTE 第一期验收"));
    expect(normalized.items[0]?.slots.time_window).toEqual(TBD);
    expect(normalized.items[0]?.slots.location_or_format).toEqual(MISSING);

    const roundTripped = toWireIntakeState(normalized);
    expect(roundTripped.items[0]?.title).toBe("ZTE 第一期验收");
    expect(roundTripped.items[0]?.time_window).toBe("tbd");
    expect(roundTripped.items[0]?.location_or_format).toBeNull();
  });

  test("submit_intake rejects missing titles in tree mode or single items with content for self-correction", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      let submitted = 0;
      const tools = buildStagingTool(db, config, {
        now,
        onStagePlan: () => {},
        onSubmitIntake: () => {
          submitted += 1;
        },
      });
      const exec = (
        tools.submit_intake as unknown as {
          execute: (input: IntakeStateWire) => Promise<{ status: string; message?: string }>;
        }
      ).execute;

      const badTree = await exec({
        shape: "tree",
        archetype: "plan",
        project: { slug: "cvpr-2027", title: "CVPR 2027", area: "research" },
        items: [{ archetype: "deliverable", title: null, area: "research" }],
      });
      expect(badTree.status).toBe("error");
      expect(submitted).toBe(0);

      const badSingle = await exec({
        shape: "single_card",
        archetype: "event",
        items: [
          {
            archetype: "event",
            title: null,
            checklist: [{ title: "prepare slides", done: false }],
          },
        ],
      });
      expect(badSingle.status).toBe("error");
      expect(submitted).toBe(0);

      // Genuine title-less prompt with empty checklist/notes is allowed so engine can ask
      const okPrompt = await exec({
        shape: "single_card",
        archetype: "event",
        items: [{ archetype: "event", title: null }],
      });
      expect(okPrompt.status).toBe("intake_submitted");
      expect(submitted).toBe(1);
    } finally {
      db.close();
    }
  });

  test("evaluateIntakeState keeps asking missing required slots across rounds while asking optional slots at most once", () => {
    const partialEvent = IntakeStateSchema.parse({
      shape: "single_card",
      archetype: "event",
      items: [
        {
          archetype: "event",
          kind: "meet",
          slots: {
            title: KNOWN("下周答辩"),
            area: MISSING,
            date: MISSING,
            time_window: MISSING,
            prep_steps: MISSING,
          },
        },
      ],
    });

    const asked = new Set<string>();
    const r0 = evaluateIntakeState(partialEvent, spec, config, "zh", 0, asked);
    expect(r0.ready).toBe(false);
    expect(r0.capturedSummary).toContain("下周答辩");
    // Capped at 3: required (area, date) + first optional (time_window)
    expect(r0.questions.map((q) => q.slotKey)).toEqual(["area", "date", "time_window"]);
    for (const q of r0.questions) asked.add(q.slotKey);

    // User answers only area; date is STILL missing (required & allow_tbd), time_window already asked
    const afterArea = structuredClone(partialEvent);
    if (afterArea.items[0]) {
      afterArea.items[0].slots.area = KNOWN("research");
    }
    const r1 = evaluateIntakeState(afterArea, spec, config, "zh", 1, asked);
    expect(r1.ready).toBe(false);
    expect(r1.questions.map((q) => q.slotKey)).toEqual(["date"]);
    // Optional time_window must NOT be re-asked
    expect(r1.questions.some((q) => q.slotKey === "time_window")).toBe(false);

    // Once date is marked tbd -> ready!
    if (afterArea.items[0]) {
      afterArea.items[0].slots.date = TBD;
    }
    const r2 = evaluateIntakeState(afterArea, spec, config, "zh", 2, asked);
    expect(r2.ready).toBe(true);
    expect(r2.questions).toEqual([]);
  });

  test("chore defaults to life, resolveSkippedIntakeState is archetype-scoped, and TBD notes are deduplicated", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      // 1. chore with omitted area -> area_key: "life"
      const choreState = IntakeStateSchema.parse({
        shape: "standalone_list",
        archetype: "chore",
        items: [
          {
            archetype: "chore",
            kind: "finance",
            slots: { title: KNOWN("交电费"), area: MISSING, date: KNOWN("2026-12-23") },
          },
          {
            archetype: "chore",
            kind: "finance",
            slots: { title: KNOWN("交房租"), area: MISSING, date: KNOWN("2027-01-01") },
          },
        ],
      });
      const chorePlan = compileIntakeToStagedPlan(choreState, spec, db, config, now, "zh");
      expect(chorePlan.create_tasks.map((t) => t.area_key)).toEqual(["life", "life"]);

      // 2. resolveSkippedIntakeState on deliverable does NOT set location_or_format to TBD
      const deliverable = IntakeStateSchema.parse({
        shape: "single_card",
        archetype: "deliverable",
        items: [
          {
            archetype: "deliverable",
            slots: { title: KNOWN("修复竞态"), area: MISSING, scope: MISSING, date: MISSING },
          },
        ],
      });
      const skippedDeliv = resolveSkippedIntakeState(deliverable, strictCustomSpec, config);
      expect(skippedDeliv.items[0]?.slots.location_or_format.state).toBe("missing");
      expect(skippedDeliv.items[0]?.slots.scope.state).toBe("tbd");
      expect(skippedDeliv.items[0]?.slots.date.state).toBe("tbd");
      const delivPlan = compileIntakeToStagedPlan(
        skippedDeliv,
        strictCustomSpec,
        db,
        config,
        now,
        "zh",
      );
      expect(delivPlan.create_tasks[0]?.notes).not.toContain("形式待定");

      // 3. resolveSkippedIntakeState on tree does NOT pollute subtasks with 日期待定 / 具体范围待定 / 形式待定
      const tree = IntakeStateSchema.parse({
        shape: "tree",
        archetype: "plan",
        project: { slug: "cvpr-2027", title: KNOWN("CVPR 2027"), area: MISSING },
        items: [
          {
            archetype: "deliverable",
            stage_title: "实验",
            slots: { title: KNOWN("跑消融实验") },
          },
        ],
      });
      const skippedTree = resolveSkippedIntakeState(tree, spec, config);
      const treePlan = compileIntakeToStagedPlan(skippedTree, spec, db, config, now, "zh");
      expect(treePlan.create_tasks[0]?.notes).toBe("");

      // 4. TBD note deduplication when notes already mention 时段待定 / 线上/线下待定
      const dupEvent = IntakeStateSchema.parse({
        shape: "single_card",
        archetype: "event",
        items: [
          {
            archetype: "event",
            slots: {
              title: KNOWN("ZTE 验收"),
              area: KNOWN("research"),
              date: KNOWN("2026-12-22"),
              time_window: TBD,
              location_or_format: TBD,
            },
            notes: "下午时段待定，线上/线下待定",
          },
        ],
      });
      const dupPlan = compileIntakeToStagedPlan(dupEvent, spec, db, config, now, "zh");
      // Date-only event keeps date in notes with no fabricated 23:59:59 appointment,
      // while TBD wording already present in notes is not duplicated.
      expect(dupPlan.create_tasks[0]?.scheduled_at).toBeNull();
      expect(dupPlan.create_tasks[0]?.notes).toBe("下午时段待定，线上/线下待定\n2026-12-22");
    } finally {
      db.close();
    }
  });

  test("compileIntakeToStagedPlan builds single_card and tree with ASCII preview & SQLite rows", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const treeState = IntakeStateSchema.parse({
        shape: "tree",
        archetype: "plan",
        project: {
          slug: "zte-phase1",
          title: KNOWN("ZTE 第一期验收"),
          area: KNOWN("research"),
          existing_ref: null,
          deadline: KNOWN("2026-12-22"),
          deadline_venue: "ZTE 验收日",
        },
        items: [
          {
            archetype: "deliverable",
            stage_title: "材料准备",
            kind: "doc",
            slots: {
              title: KNOWN("整理项目介绍材料"),
              area: KNOWN("research"),
              date: KNOWN("2026-12-21"),
            },
          },
          {
            archetype: "event",
            stage_title: "评审验收",
            kind: "meet",
            slots: {
              title: KNOWN("正式验收汇报"),
              area: KNOWN("research"),
              date: KNOWN("2026-12-22"),
              time_window: KNOWN("15:00"),
            },
          },
        ],
      });

      const treePlan = compileIntakeToStagedPlan(treeState, spec, db, config, now, "zh");
      expect(treePlan.create_project?.slug).toBe("zte-phase1");
      expect(treePlan.create_milestones).toHaveLength(1);
      const treePreview = formatStagedPlanPreview(treePlan, config, now, "zh");
      expect(treePreview).toContain("树形");
      expect(treePreview).toContain("├─ 阶段：材料准备");
      expect(treePreview).toContain("├─ 阶段：评审验收");
      expect(treePreview).toContain("15:00");
      expect(treePreview).toContain("◆ 里程碑");

      const committed = commitStagedPlan(db, config, treePlan, now, "zh");
      expect(committed.undoableCount).toBe(5);
      expect(listProjects(db)).toHaveLength(1);
      expect(listNodes(db, { nodeType: "stage" }).map((s) => s.title)).toEqual([
        "材料准备",
        "评审验收",
      ]);
      expect(listMilestones(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("runNaturalLanguageCli runs flat wire submit_intake clarification -> merge -> confirm commit", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const initialWire: IntakeStateWire = {
        shape: "single_card",
        archetype: "event",
        project: null,
        items: [
          {
            archetype: "event",
            kind: "meet",
            priority: "high",
            title: "ZTE 第一期验收",
            area: "research",
            date: "2026-12-22",
            time_window: null,
            prep_steps: null,
          },
        ],
      };

      const mergedWire: IntakeStateWire = {
        shape: "single_card",
        archetype: "event",
        project: null,
        items: [
          {
            archetype: "event",
            kind: "meet",
            priority: "high",
            title: "ZTE 第一期验收",
            area: "research",
            date: "2026-12-22",
            time_window: "tbd",
            location_or_format: "下午",
            prep_steps: "slides done, intro pending",
            blocker: "等待老师审核 slides",
            checklist: [
              { title: "准备验收 slides", done: true },
              { title: "准备项目介绍材料", done: false },
            ],
          },
        ],
      };

      const model = new MockLanguageModelV4({
        doStream: async () => submitIntakeStream(initialWire),
        doGenerate: async () => ({
          content: [{ type: "text", text: JSON.stringify(mergedWire) }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: makeUsage(),
          warnings: [],
        }),
      });

      const tmpDir = mkdtempSync(join(tmpdir(), "slatui-intake-custom-"));
      const specPath = join(tmpDir, "intake.yaml");
      writeFileSync(specPath, STRICT_CUSTOM_YAML, "utf8");
      let askedReason = "";
      let askedQuestions: string[] = [];
      let previewText = "";
      try {
        const res = await runNaturalLanguageCli(db, config, "22号 ZTE 第一期验收", {
          isTTY: true,
          now,
          intakeSpecFile: specPath,
          modelFactory: () => model,
          askUser: async (req) => {
            askedReason = req.reason ?? "";
            askedQuestions = req.questions;
            return { action: "answer", text: "下午时间待定，slides 已好等老师审核，还需项目介绍" };
          },
          reviewPlan: async (_plan, preview) => {
            previewText = preview;
            return { action: "yes" };
          },
        });

        expect(askedReason).toContain("ZTE 第一期验收");
        expect(askedQuestions).toHaveLength(2);
        expect(previewText).toContain("[x] 准备验收 slides");
        expect(res.cancelled).toBe(false);
        const tasks = listBoardTasks(db);
        expect(tasks).toHaveLength(1);
        expect(tasks[0]?.status).toBe("waiting");
        expect(listChecklists(db, tasks[0]?.id as string).map((c) => c.done)).toEqual([
          true,
          false,
        ]);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });

  test("skipping clarification compiles immediately with zero extra LLM calls; non-TTY preserves stages & [x] checklist in Inbox", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      let generateCalls = 0;
      const incompleteWire: IntakeStateWire = {
        shape: "single_card",
        archetype: "event",
        items: [
          {
            archetype: "event",
            kind: "meet",
            title: "部门例会",
            area: null,
            date: null,
            time_window: null,
          },
        ],
      };

      const model = new MockLanguageModelV4({
        doStream: async () => submitIntakeStream(incompleteWire),
        doGenerate: async () => {
          generateCalls += 1;
          throw new Error("should not call LLM on skip");
        },
      });

      const skipRes = await runNaturalLanguageCli(db, config, "记个部门例会", {
        isTTY: true,
        now,
        modelFactory: () => model,
        askUser: async () => ({ action: "skip" }),
        reviewPlan: async () => ({ action: "yes" }),
      });
      expect(generateCalls).toBe(0);
      expect(skipRes.cancelled).toBe(false);
      expect(listBoardTasks(db)).toHaveLength(1);
      expect(listBoardTasks(db)[0]?.notes).toContain("日期待定");

      const treeWire: IntakeStateWire = {
        shape: "tree",
        archetype: "plan",
        project: { slug: "demo-tree", title: "Demo Plan", area: "oss" },
        items: [
          {
            archetype: "deliverable",
            stage_title: "Stage A",
            kind: "code",
            title: "Implement core",
            area: "oss",
            scope: "core module",
            date: "2026-12-25",
            checklist: [{ title: "Write design", done: true }],
          },
        ],
      };
      const nonTtyModel = new MockLanguageModelV4({
        doStream: async () => submitIntakeStream(treeWire),
      });
      const nonTtyRes = await runNaturalLanguageCli(db, config, "Demo plan", {
        isTTY: false,
        now,
        modelFactory: () => nonTtyModel,
        askUser: async () => {
          throw new Error("non-TTY must never prompt askUser");
        },
      });
      expect(nonTtyRes.savedToInbox).toBe(true);
      const saved = listInboxDrafts(db, { status: "pending" })[0];
      const savedTasks = saved?.parsed_payload.tasks as Array<{
        target_stage_title: string | null;
        checklist: Array<{ title: string; done: boolean }>;
      }>;
      expect(savedTasks[0]?.target_stage_title).toBe("Stage A");
      expect(savedTasks[0]?.checklist[0]).toEqual({ title: "Write design", done: true });
    } finally {
      db.close();
    }
  });

  test("preview revision '展开成树' flips single_card -> tree and commits Project -> Stage -> Task nodes", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const singleWire: IntakeStateWire = {
        shape: "single_card",
        archetype: "event",
        items: [
          {
            archetype: "event",
            kind: "meet",
            title: "ZTE 第一期验收",
            area: "research",
            date: "2026-12-22",
            time_window: "tbd",
            prep_steps: "done",
            checklist: [{ title: "准备介绍材料", done: false }],
          },
        ],
      };

      const expandedWire: IntakeStateWire = {
        shape: "tree",
        archetype: "plan",
        project: {
          slug: "zte-v1",
          title: "ZTE 第一期验收",
          area: "research",
          deadline: "2026-12-22",
        },
        items: [
          {
            archetype: "deliverable",
            stage_title: "准备阶段",
            kind: "doc",
            title: "准备项目介绍材料",
            area: "research",
            scope: "验收介绍",
            date: "2026-12-21",
          },
          {
            archetype: "event",
            stage_title: "验收阶段",
            kind: "meet",
            title: "ZTE 正式验收",
            area: "research",
            date: "2026-12-22",
            time_window: "tbd",
          },
        ],
      };

      const model = new MockLanguageModelV4({
        doStream: async () => submitIntakeStream(singleWire),
        doGenerate: async () => ({
          content: [{ type: "text", text: JSON.stringify(expandedWire) }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: makeUsage(),
          warnings: [],
        }),
      });

      const previews: string[] = [];
      let reviewRound = 0;
      await runNaturalLanguageCli(db, config, "22号 ZTE 第一期验收", {
        isTTY: true,
        now,
        modelFactory: () => model,
        reviewPlan: async (_plan, preview) => {
          previews.push(preview);
          reviewRound += 1;
          if (reviewRound === 1) {
            return { action: "revise", feedback: "展开成树" };
          }
          return { action: "yes" };
        },
      });

      expect(previews[0]).not.toContain("树形");
      expect(previews[1]).toContain("树形");
      expect(previews[1]).toContain("├─ 阶段：准备阶段");
      expect(listProjects(db)).toHaveLength(1);
      expect(listNodes(db, { nodeType: "stage" })).toHaveLength(2);
      expect(listBoardTasks(db)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("deterministic quick-pick clarification uses zero extra LLM calls and edited plan commits exact checklist state", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      let streamCalls = 0;
      let generateCalls = 0;
      const initialWire: IntakeStateWire = {
        shape: "single_card",
        archetype: "event",
        project: null,
        items: [
          {
            archetype: "event",
            kind: "meet",
            title: "导师沟通会",
            area: null,
            date: null,
            time_window: null,
            checklist: [
              { title: "整理进度文档", done: false },
              { title: "冗余步骤", done: false },
            ],
          },
        ],
      };

      const model = new MockLanguageModelV4({
        doStream: async () => {
          streamCalls += 1;
          return submitIntakeStream(initialWire);
        },
        doGenerate: async () => {
          generateCalls += 1;
          throw new Error("deterministic quick-pick must not call LLM merge");
        },
      });

      const res = await runNaturalLanguageCli(db, config, "记一个导师沟通会", {
        isTTY: true,
        now,
        modelFactory: () => model,
        askUser: async (req) => {
          expect(req.items?.some((i) => i.slotKey === "area" && (i.options?.length ?? 0) > 0)).toBe(
            true,
          );
          return {
            action: "answer",
            text: "科研；明天；下午",
            slotAnswers: {
              area: "research",
              date: "2026-12-20",
              time_window: "下午",
            },
            deterministicOnly: true,
          };
        },
        reviewPlan: async (plan) => {
          // Simulate toggling item 0 to done and excluding item 1
          const edited = structuredClone(plan);
          const task = edited.create_tasks[0];
          if (task) {
            task.checklist = [{ title: "整理进度文档", done: true }];
          }
          return { action: "yes", plan: edited };
        },
      });

      expect(streamCalls).toBe(1);
      expect(generateCalls).toBe(0);
      expect(res.cancelled).toBe(false);
      const tasks = listBoardTasks(db);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.area_key).toBe("research");
      expect(tasks[0]?.notes).toContain("下午");
      const savedChecklist = listChecklists(db, tasks[0]?.id as string);
      expect(savedChecklist.map((c) => ({ title: c.title, done: c.done }))).toEqual([
        { title: "整理进度文档", done: true },
      ]);
    } finally {
      db.close();
    }
  });

  test("normalizes Chinese/English area aliases, infers area-aware kinds, and strips redundant stage prefixes", () => {
    expect(resolveAreaConfigByAlias(config, "开源")?.key).toBe("oss");
    expect(resolveAreaConfigByAlias(config, "开源项目")?.key).toBe("oss");
    expect(resolveAreaConfigByAlias(config, "生活")?.key).toBe("life");
    expect(resolveAreaConfigByAlias(config, "科研")?.key).toBe("research");

    const mkItem = (overrides: {
      archetype?: "event" | "deliverable" | "chore";
      kind?: string;
      title: string;
      stage_title?: string | null;
      external_ref?: string | null;
    }) => ({
      archetype: overrides.archetype ?? "deliverable",
      kind: overrides.kind ?? "exp",
      stage_title: overrides.stage_title ?? null,
      slots: {
        title: { state: "known" as const, value: overrides.title },
        area: { state: "missing" as const, value: null },
        date: { state: "missing" as const, value: null },
        time_window: { state: "missing" as const, value: null },
        location_or_format: { state: "missing" as const, value: null },
        scope: { state: "missing" as const, value: null },
        prep_steps: { state: "missing" as const, value: null },
        blocker: { state: "missing" as const, value: null },
        project_ref: { state: "missing" as const, value: null },
        recurrence: { state: "missing" as const, value: null },
        external_ref: overrides.external_ref
          ? { state: "known" as const, value: overrides.external_ref }
          : { state: "missing" as const, value: null },
      },
    });

    expect(resolveItemKind(mkItem({ title: "完善 Method 章节" }), "research", spec)).toBe("paper");
    expect(resolveItemKind(mkItem({ title: "重绘系统架构图" }), "research", spec)).toBe("paper");
    expect(resolveItemKind(mkItem({ title: "更新 CHANGELOG" }), "oss", spec)).toBe("release");
    expect(resolveItemKind(mkItem({ title: "打 tag 发版" }), "oss", spec)).toBe("release");
    expect(resolveItemKind(mkItem({ title: "Issue #89 内存泄漏" }), "oss", spec)).toBe("bug");
    expect(resolveItemKind(mkItem({ title: "修复窄屏卡片截断" }), "oss", spec)).toBe("bug");
    expect(resolveItemKind(mkItem({ title: "补完 Waybar 单测" }), "oss", spec)).toBe("code");
    expect(
      resolveItemKind(
        mkItem({ archetype: "event", kind: "meet", title: "市一医院口腔科洗牙" }),
        "life",
        spec,
      ),
    ).toBe("health");
    expect(
      resolveItemKind(
        mkItem({ kind: "misc", title: "合入开源项目 PR #142", external_ref: "PR #142" }),
        "oss",
        spec,
      ),
    ).toBe("pr");

    expect(stripRedundantStagePrefix("实验阶段：跑消融", "实验阶段")).toBe("跑消融");
    expect(stripRedundantStagePrefix("实验阶段", "实验阶段")).toBe("实验阶段");

    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const compiled = compileIntakeToStagedPlan(
        normalizeIntakeWireState({
          shape: "tree",
          archetype: "plan",
          project: { slug: "icml-2027", title: "ICML 2027", area: "科研" },
          items: [
            {
              archetype: "deliverable",
              stage_title: "实验阶段",
              kind: "exp",
              title: "实验阶段：跑消融实验",
              area: "科研",
            },
            {
              archetype: "deliverable",
              stage_title: "写作阶段",
              kind: "exp",
              title: "写作阶段：完善 Method 章节",
              area: "科研",
            },
          ],
        }),
        spec,
        db,
        config,
        now,
        "zh",
      );
      expect(compiled.create_project?.area_key).toBe("research");
      expect(compiled.create_tasks[0]?.title).toBe("跑消融实验");
      expect(compiled.create_tasks[0]?.target_stage_title).toBe("实验阶段");
      expect(compiled.create_tasks[1]?.title).toBe("完善 Method 章节");
      expect(compiled.create_tasks[1]?.kind).toBe("paper");

      const standalone = compileIntakeToStagedPlan(
        normalizeIntakeWireState({
          shape: "standalone_list",
          archetype: "deliverable",
          project: null,
          items: [
            {
              archetype: "deliverable",
              kind: "misc",
              title: "周三前合入 PR #142",
              area: "开源",
            },
            {
              archetype: "deliverable",
              kind: "misc",
              title: "补完 Waybar 单测",
              area: "开源项目",
            },
          ],
        }),
        spec,
        db,
        config,
        now,
        "zh",
      );
      expect(standalone.create_tasks[0]?.area_key).toBe("oss");
      expect(standalone.create_tasks[0]?.kind).toBe("pr");
      expect(standalone.create_tasks[1]?.area_key).toBe("oss");
      expect(standalone.create_tasks[1]?.kind).toBe("code");
    } finally {
      db.close();
    }
  });

  test("strict wire schema rejects unknown/legacy time keys (due_at, due_date) in submit_intake and mergeIntakeReply instead of silently dropping deadlines", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      // Prompt maps spec slots to real wire keys so models aren't misled by YAML names.
      const promptEn = buildIntakeSchemaPrompt(strictCustomSpec, "en");
      expect(promptEn).toContain("required=[title, area, scope, date]");
      expect(promptEn).not.toContain("required=[title, area, scope, due_date]");
      expect(promptEn).toContain(
        "required=[project.title, project.area, items], ask_if_missing=[project.deadline]",
      );
      expect(promptEn).not.toContain("project_title");

      // Default relaxed prompt does not require deliverable scope/date or ask plan deadline.
      const defaultPromptEn = buildIntakeSchemaPrompt(spec, "en");
      expect(defaultPromptEn).toContain("required=[title, area]");
      expect(defaultPromptEn).not.toContain("ask_if_missing=[project.deadline]");

      // Direct Zod check rejects wrong key, legacy key, and conflicting keys.
      for (const extra of [
        { due_at: "2026-12-26T23:50" },
        { due_date: "2026-12-26" },
        { date: "2026-12-26", due_at: "2026-12-27T10:00" },
      ]) {
        const res = IntakeStateWireSchema.safeParse({
          shape: "single_card",
          archetype: "deliverable",
          items: [{ archetype: "deliverable", title: "Submit form", area: "life", ...extra }],
        });
        expect(res.success).toBe(false);
      }

      // Real runNaturalLanguageCli: wrong `due_at` -> SDK rejects -> model retries with `date` + `time_window`.
      let step = 0;
      const prompts: string[] = [];
      const selfCorrectModel = new MockLanguageModelV4({
        doStream: async (o) => {
          prompts.push(JSON.stringify(o.prompt));
          step += 1;
          if (step === 1) {
            return submitIntakeStream({
              shape: "single_card",
              archetype: "deliverable",
              items: [
                {
                  archetype: "deliverable",
                  title: "Submit dorm transfer",
                  area: "life",
                  scope: "application",
                  due_at: "2026-12-26T23:50",
                } as unknown as IntakeStateWire["items"][number],
              ],
            });
          }
          return submitIntakeStream({
            shape: "single_card",
            archetype: "deliverable",
            items: [
              {
                archetype: "deliverable",
                title: "Submit dorm transfer",
                area: "life",
                scope: "application",
                date: "2026-12-26",
                time_window: "23:50",
              },
            ],
          });
        },
      });
      await runNaturalLanguageCli(db, config, "Submit dorm transfer by 23:50 today", {
        now,
        explicitRoute: "local",
        writeMode: "confirm",
        isTTY: true,
        reviewPlan: async () => ({ action: "yes" }),
        modelFactory: () => selfCorrectModel,
      });
      expect(prompts[1]).toContain("due_at");
      expect(listBoardTasks(db)[0]?.due_at).toBe(new Date(2026, 11, 26, 23, 50, 0).toISOString());

      // Without retry, legacy `due_date` writes zero cards instead of silently dropping the date.
      let legacyStep = 0;
      const legacyNoRetry = new MockLanguageModelV4({
        doStream: async () => {
          legacyStep += 1;
          if (legacyStep === 1) {
            return submitIntakeStream({
              shape: "single_card",
              archetype: "deliverable",
              items: [
                {
                  archetype: "deliverable",
                  title: "Send report",
                  area: "research",
                  scope: "draft",
                  due_date: "2026-12-26",
                } as unknown as IntakeStateWire["items"][number],
              ],
            });
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "r" },
                { type: "text-delta", id: "r", delta: "Missing valid date field; nothing saved." },
                { type: "text-end", id: "r" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: makeUsage(),
                },
              ],
            }),
          };
        },
      });
      await runNaturalLanguageCli(db, config, "Send report today", {
        now,
        explicitRoute: "local",
        writeMode: "confirm",
        isTTY: true,
        reviewPlan: async () => ({ action: "yes" }),
        modelFactory: () => legacyNoRetry,
      });
      expect(listBoardTasks(db)).toHaveLength(1);

      // mergeIntakeReply rejects `due_at` and recovers via corrective retry with `date` + `time_window`.
      const initial = normalizeIntakeWireState({
        shape: "single_card",
        archetype: "deliverable",
        items: [{ archetype: "deliverable", title: "Submit form", area: "life", scope: "form" }],
      });
      let mergeCall = 0;
      const mergePrompts: string[] = [];
      const mergeModel = new MockLanguageModelV4({
        doGenerate: async (o) => {
          mergePrompts.push(JSON.stringify(o.prompt));
          mergeCall += 1;
          const payload =
            mergeCall === 1
              ? {
                  shape: "single_card",
                  archetype: "deliverable",
                  items: [
                    {
                      archetype: "deliverable",
                      title: "Submit form",
                      area: "life",
                      scope: "form",
                      due_at: "2026-12-26T23:50",
                    },
                  ],
                }
              : {
                  shape: "single_card",
                  archetype: "deliverable",
                  items: [
                    {
                      archetype: "deliverable",
                      title: "Submit form",
                      area: "life",
                      scope: "form",
                      date: "2026-12-26",
                      time_window: "23:50",
                    },
                  ],
                };
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: makeUsage(),
            warnings: [],
          };
        },
      });
      const merged = await mergeIntakeReply({
        model: mergeModel,
        currentIntake: initial,
        askedQuestions: ["When is it due?"],
        userReply: "Today 23:50",
        spec,
        config,
        now,
        lang: "en",
        skeleton: "",
      });
      expect(mergeCall).toBeGreaterThanOrEqual(2);
      expect(merged.items[0]?.slots.date).toEqual(KNOWN("2026-12-26"));
      expect(merged.items[0]?.slots.time_window).toEqual(KNOWN("23:50"));
    } finally {
      db.close();
    }
  });

  test("preserves time ranges, compound windows, dateless clocks, and explicit UTC/offset timezones", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const compileEvent = (date: string | null, time_window: string | null, notes = "") =>
        compileIntakeToStagedPlan(
          normalizeIntakeWireState({
            shape: "single_card",
            archetype: "event",
            items: [{ archetype: "event", title: "Event", area: "life", date, time_window, notes }],
          }),
          spec,
          db,
          config,
          now,
          "zh",
        ).create_tasks[0];

      // 1. Exact single clock consumes cleanly with empty notes.
      const exact = compileEvent("2026-12-30", "09:00");
      expect(exact?.scheduled_at).toBe(new Date(2026, 11, 30, 9, 0, 0).toISOString());
      expect(exact?.notes).toBe("");

      // 2. Time range keeps start time and preserves range in notes (and is never misread as UTC-12).
      const range = compileEvent("2026-12-30", "14:00-15:00");
      expect(range?.scheduled_at).toBe(new Date(2026, 11, 30, 14, 0, 0).toISOString());
      expect(range?.notes).toContain("14:00-15:00");

      const negLikeRange = compileEvent("2026-12-30", "09:00-12:00");
      expect(negLikeRange?.scheduled_at).toBe(new Date(2026, 11, 30, 9, 0, 0).toISOString());
      expect(negLikeRange?.notes).toContain("09:00-12:00");

      // 3. Compound multi-time text preserves the full text in notes.
      const compound = compileEvent("2026-12-31", "上午 9:00 送去，下午 5:00 接回");
      expect(compound?.scheduled_at).toBe(new Date(2026, 11, 31, 9, 0, 0).toISOString());
      expect(compound?.notes).toContain("上午 9:00 送去，下午 5:00 接回");

      // 4. Symmetric prefix/suffix UTC, GMT, Z, offsets, and ranges with timezone.
      expect(compileEvent("2026-12-30", "09:00 UTC")?.scheduled_at).toBe(
        "2026-12-30T09:00:00.000Z",
      );
      expect(compileEvent("2026-12-30", "UTC 09:00")?.scheduled_at).toBe(
        "2026-12-30T09:00:00.000Z",
      );
      expect(compileEvent("2026-12-30", "UTC+05:30 10:15")?.scheduled_at).toBe(
        "2026-12-30T04:45:00.000Z",
      );
      expect(compileEvent("2026-12-30", "13:00-14:30 UTC")?.scheduled_at).toBe(
        "2026-12-30T13:00:00.000Z",
      );
      expect(compileEvent("2026-12-30", "UTC 01:00–02:00")?.scheduled_at).toBe(
        "2026-12-30T01:00:00.000Z",
      );
      expect(compileEvent("2026-12-30", "09:00 GMT+0")?.scheduled_at).toBe(
        "2026-12-30T09:00:00.000Z",
      );
      expect(compileEvent("2026-12-30", "09:00Z")?.scheduled_at).toBe("2026-12-30T09:00:00.000Z");
      expect(compileEvent("2026-12-30", "09:00 UTC+2")?.scheduled_at).toBe(
        "2026-12-30T07:00:00.000Z",
      );
      expect(compileEvent("2026-12-30", "13:00 -14:30")?.scheduled_at).toBe(
        new Date(2026, 11, 30, 13, 0, 0).toISOString(),
      );
      expect(compileEvent("2026-12-30", "09:00 PM")?.scheduled_at).toBe(
        new Date(2026, 11, 30, 21, 0, 0).toISOString(),
      );
      expect(compileEvent("2026-12-30", "下午 3:00")?.scheduled_at).toBe(
        new Date(2026, 11, 30, 15, 0, 0).toISOString(),
      );
      expect(compileEvent("2026-12-30", "by 23:50")?.scheduled_at).toBe(
        new Date(2026, 11, 30, 23, 50, 0).toISOString(),
      );
      expect(compileEvent("2026-12-30", "from 14:00 to 15:00")?.scheduled_at).toBe(
        new Date(2026, 11, 30, 14, 0, 0).toISOString(),
      );
      expect(compileEvent("2026-12-30", "at 8:30 AM")?.scheduled_at).toBe(
        new Date(2026, 11, 30, 8, 30, 0).toISOString(),
      );
      expect(compileEvent("2026-12-30", "9:00 sharp")?.scheduled_at).toBe(
        new Date(2026, 11, 30, 9, 0, 0).toISOString(),
      );
      const enSpan = compileEvent("2026-12-30", "9:00 to 11:00 AM");
      expect(enSpan?.scheduled_at).toBe(new Date(2026, 11, 30, 9, 0, 0).toISOString());
      expect(enSpan?.notes).toContain("9:00 to 11:00 AM");
      const enCompound = compileEvent("2026-12-30", "8:00 drop off, 4:30 PM pick up");
      expect(enCompound?.scheduled_at).toBe(new Date(2026, 11, 30, 8, 0, 0).toISOString());
      expect(enCompound?.notes).toContain("8:00 drop off, 4:30 PM pick up");

      // 5. Ambiguous/invalid timezone abbreviations & ranges are rejected.
      for (const bad of ["09:00 CST", "CST 09:00", "10:00-11:00 PST", "13:00 UTC+29:59"]) {
        expect(() => compileEvent("2026-12-30", bad)).toThrow(/timezone/i);
      }

      // 6. Clock time without a known date never invents a date and stays in notes.
      const dateless = compileEvent(null, "15:30");
      expect(dateless?.scheduled_at).toBeNull();
      expect(dateless?.notes).toContain("15:30");

      // 7. Deadline qualifier like "23:50前" keeps both clock and qualifier text.
      const qualified = compileEvent("2026-12-26", "23:50前");
      expect(qualified?.scheduled_at).toBe(new Date(2026, 11, 26, 23, 50, 0).toISOString());
      expect(qualified?.notes).toContain("23:50前");
    } finally {
      db.close();
    }
  });

  test("preserves meaningful prep_steps alongside checklist while skipping placeholders and duplicates", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const compile = (item: IntakeStateWire["items"][number]) =>
        compileIntakeToStagedPlan(
          normalizeIntakeWireState({ shape: "single_card", archetype: "event", items: [item] }),
          spec,
          db,
          config,
          now,
          "zh",
        ).create_tasks[0]?.notes;

      expect(
        compile({
          archetype: "event",
          title: "接小姨",
          area: "life",
          date: "2026-12-27",
          time_window: "12:00",
          location_or_format: "南门",
          prep_steps: "提前半小时提醒",
          checklist: [{ title: "拿车票" }],
        }),
      ).toBe("南门；提前半小时提醒");

      expect(
        compile({
          archetype: "event",
          title: "接小姨",
          area: "life",
          prep_steps: "拿车票",
          checklist: [{ title: "出发前拿车票" }],
        }),
      ).toBe("");

      expect(
        compile({
          archetype: "event",
          title: "会议",
          area: "oss",
          prep_steps: "Bring cable",
          notes: "Bring cable",
        }),
      ).toBe("Bring cable");

      for (const placeholder of ["done", "ready", "已准备", "2", "tbd"]) {
        expect(
          compile({ archetype: "event", title: "会议", area: "oss", prep_steps: placeholder }),
        ).toBe("");
      }
    } finally {
      db.close();
    }
  });

  test("binds single_card project.existing_ref with alias agreement, conflict, missing, and scope checks", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const river = createNode(db, {
        node_type: "project",
        area_key: "oss",
        slug: "river",
        title: "River tools",
        privacy: "public",
      });
      createNode(db, {
        node_type: "project",
        area_key: "oss",
        slug: "lake",
        title: "Lake tools",
        privacy: "public",
      });
      createNode(db, {
        node_type: "project",
        area_key: "oss",
        slug: "reserved",
        title: "Reserved private",
        privacy: "private",
      });
      const cloudScope = workspaceScope(db, config, "oss", true);
      const compile = (wire: IntakeStateWire, scope?: typeof cloudScope) =>
        compileIntakeToStagedPlan(
          normalizeIntakeWireState(wire),
          spec,
          db,
          config,
          now,
          "en",
          scope,
        );

      const single = (rootRef: string, itemRef?: string | null): IntakeStateWire => ({
        shape: "single_card",
        archetype: "deliverable",
        project: { existing_ref: rootRef },
        items: [{ archetype: "deliverable", title: "Doc", area: "oss", project_ref: itemRef }],
      });

      expect(compile(single("@river"), cloudScope).create_tasks[0]?.target_project_ref).toBe(
        "@river",
      );
      expect(
        compile(single("@river", `#${river.seq_id}`), cloudScope).create_tasks[0]
          ?.target_project_ref,
      ).toBe("@river");
      expect(() => compile(single("@river", "@lake"))).toThrow(/Conflicting project references/i);
      expect(() => compile(single("@missing"))).toThrow(/Project not found/i);
      expect(() => compile(single("@reserved"), cloudScope)).toThrow(/unavailable/i);
      expect(() => compile(single("@reserved", "@river"), cloudScope)).toThrow(/unavailable/i);

      // standalone_list must never inherit root project.existing_ref onto unrelated items.
      const standalone = compile({
        shape: "standalone_list",
        archetype: "event",
        project: { existing_ref: "@river" },
        items: [
          { archetype: "event", title: "Task A", area: "oss" },
          { archetype: "event", title: "Task B", area: "oss" },
        ],
      });
      expect(standalone.create_tasks.map((t) => t.target_project_ref)).toEqual([null, null]);
    } finally {
      db.close();
    }
  });

  test("rejects multi-item single_card on submit_intake and mergeIntakeReply with corrective feedback", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const twoItems: IntakeStateWire["items"] = [
        {
          archetype: "event",
          title: "Drop off cat",
          area: "life",
          date: "2026-12-31",
          time_window: "09:00",
        },
        {
          archetype: "event",
          title: "Pick up cat",
          area: "life",
          date: "2026-12-31",
          time_window: "17:00",
        },
      ];

      let step = 0;
      const toolResults: string[] = [];
      const retryModel = new MockLanguageModelV4({
        doStream: async (o) => {
          for (const msg of o.prompt) {
            if (msg.role === "tool") toolResults.push(JSON.stringify(msg.content));
          }
          step += 1;
          return submitIntakeStream({
            shape: step === 1 ? "single_card" : "standalone_list",
            archetype: "event",
            items: twoItems,
          });
        },
      });
      await runNaturalLanguageCli(db, config, "Drop off at 9am, pick up at 5pm", {
        isTTY: true,
        now,
        reviewPlan: async () => ({ action: "yes" }),
        modelFactory: () => retryModel,
      });
      expect(toolResults[0]).toContain("shape 'single_card' requires exactly 1 item (got 2)");
      expect(toolResults[0]).toContain("standalone_list");
      expect(toolResults[0]).toContain("checklist");
      expect(
        listBoardTasks(db).map((t) => ({ title: t.title, scheduled_at: t.scheduled_at })),
      ).toEqual([
        { title: "Drop off cat", scheduled_at: new Date(2026, 11, 31, 9, 0, 0).toISOString() },
        { title: "Pick up cat", scheduled_at: new Date(2026, 11, 31, 17, 0, 0).toISOString() },
      ]);

      // mergeIntakeReply delegates validation & retry to generateStructuredObject (Layer 1 -> 2 -> 3).
      let mergeStep = 0;
      const mergeUserPrompts: string[] = [];
      const mergeModel = new MockLanguageModelV4({
        doGenerate: async (o) => {
          const lastUser = [...o.prompt].reverse().find((m) => m.role === "user");
          mergeUserPrompts.push(JSON.stringify(lastUser?.content ?? ""));
          mergeStep += 1;
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  shape: mergeStep < 3 ? "single_card" : "standalone_list",
                  archetype: "event",
                  items: twoItems,
                }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            usage: makeUsage(),
            warnings: [],
          };
        },
      });
      const merged = await mergeIntakeReply({
        model: mergeModel,
        currentIntake: normalizeIntakeWireState({
          shape: "standalone_list",
          archetype: "event",
          items: twoItems,
        }),
        askedQuestions: [],
        userReply: "Keep both times",
        spec,
        config,
        now,
        lang: "en",
        skeleton: "",
      });
      expect(mergeStep).toBe(3);
      expect(mergeUserPrompts[2]).toContain("shape 'single_card' requires exactly 1 item (got 2)");
      expect(mergeUserPrompts[2]).toContain("standalone_list");
      expect(merged.shape).toBe("standalone_list");
      expect(merged.items.map((it) => it.slots.time_window.value)).toEqual(["09:00", "17:00"]);
    } finally {
      db.close();
    }
  });

  test("supports structured items[].times[] with dual roles, before=true, zones, exact project titles, out-of-range clock rejection, and custom slot write-back", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const home = createNode(db, {
        node_type: "project",
        area_key: "life",
        slug: "nest",
        title: "新家",
        privacy: "public",
      });

      const compile = (wire: IntakeStateWire, useSpec = spec) =>
        compileIntakeToStagedPlan(normalizeIntakeWireState(wire), useSpec, db, config, now, "zh")
          .create_tasks[0];

      // 1. Dual scheduled + due with UTC and leap-day before=true + exact localized project title.
      const dual = compile({
        shape: "single_card",
        archetype: "chore",
        items: [
          {
            archetype: "chore",
            title: "Ship",
            area: "life",
            project_ref: "新家",
            times: [
              { role: "scheduled", date: "2026-12-31", time_window: "18:10 UTC" },
              { role: "due", date: "2028-03-01", before: true },
            ],
          },
        ],
      });
      expect(dual?.target_project_ref).toBe(`@${home.slug}`);
      expect(dual?.scheduled_at).toBe("2026-12-31T18:10:00.000Z");
      expect(dual?.due_at).toBe(new Date(2028, 1, 29, 23, 59, 59).toISOString());

      // 2. Vague scheduled window preserves date + window in notes without inventing midnight.
      const vague = compile({
        shape: "single_card",
        archetype: "chore",
        items: [
          {
            archetype: "chore",
            title: "量尺寸",
            area: "life",
            times: [{ role: "scheduled", date: "2027-01-03", time_window: "上午" }],
          },
        ],
      });
      expect(vague?.scheduled_at).toBeNull();
      expect(vague?.notes).toContain("上午");
      expect(vague?.notes).toContain("2027-01-03");

      // 3. Rejects invalid dates, duplicate roles, mixed outer fields, clock+before, and out-of-range clocks.
      const badCases: IntakeStateWire[] = [
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "Bad date",
              area: "life",
              times: [{ role: "due", date: "2027-02-29", before: true }],
            },
          ],
        },
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "Dup role",
              area: "life",
              times: [
                { role: "scheduled", date: "2027-01-01", time_window: "09:00" },
                { role: "scheduled", date: "2027-01-01", time_window: "10:00" },
              ],
            },
          ],
        },
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "Mixed",
              area: "life",
              date: "2027-01-02",
              times: [{ role: "due", date: "2027-01-01" }],
            },
          ],
        },
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "Clock before",
              area: "life",
              times: [{ role: "due", date: "2027-03-01", time_window: "11:00", before: true }],
            },
          ],
        },
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "Bad clock",
              area: "life",
              times: [{ role: "due", date: "2027-01-09", time_window: "25:70" }],
            },
          ],
        },
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "Bad hour",
              area: "life",
              times: [{ role: "scheduled", date: "2027-01-09", time_window: "29:30" }],
            },
          ],
        },
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "Bad min",
              area: "life",
              times: [{ role: "due", date: "2027-01-09", time_window: "08:70" }],
            },
          ],
        },
      ];
      for (const bad of badCases) {
        expect(() => compile(bad)).toThrow();
      }

      // 4. Default relaxed deliverable omits optional scope/due_date without asking.
      const defaultDeliv = normalizeIntakeWireState({
        shape: "single_card",
        archetype: "deliverable",
        items: [{ archetype: "deliverable", title: "Revise conclusion", area: "research" }],
      });
      expect(evaluateIntakeState(defaultDeliv, spec, config, "en", 0, new Set()).ready).toBe(true);

      // 5. Custom strict YAML asks due_date when only scheduled is given, and asks time_window when omitted.
      const scheduledOnlyDeliv = normalizeIntakeWireState({
        shape: "single_card",
        archetype: "deliverable",
        items: [
          {
            archetype: "deliverable",
            title: "Write report",
            area: "research",
            scope: "one PDF draft",
            times: [{ role: "scheduled", date: "2027-01-02", time_window: "09:30" }],
          },
        ],
      });
      const delivEval = evaluateIntakeState(
        scheduledOnlyDeliv,
        strictCustomSpec,
        config,
        "en",
        0,
        new Set(),
      );
      expect(delivEval.ready).toBe(false);
      expect(delivEval.questions.map((q) => q.slotKey)).toEqual(["due_date"]);

      // Quick-pick skip writes TBD back into times[] without mixing outer slots.
      const skippedDeliv = resolveSkippedIntakeState(scheduledOnlyDeliv, strictCustomSpec, config);
      expect(skippedDeliv.items[0]?.slots.date.state).toBe("missing");
      expect(skippedDeliv.items[0]?.times?.map((t) => [t.role, t.date])).toEqual([
        ["scheduled", "2027-01-02"],
        ["due", "tbd"],
      ]);
      const skippedDelivTask = compileIntakeToStagedPlan(
        skippedDeliv,
        strictCustomSpec,
        db,
        config,
        now,
        "en",
      ).create_tasks[0];
      expect(skippedDelivTask?.scheduled_at).toBe(new Date(2027, 0, 2, 9, 30, 0).toISOString());
      expect(skippedDelivTask?.due_at).toBeNull();
      expect(skippedDelivTask?.notes).toContain("due date TBD");

      const eventNoClock = normalizeIntakeWireState({
        shape: "single_card",
        archetype: "event",
        items: [
          {
            archetype: "event",
            title: "Visit",
            area: "life",
            prep_steps: "tbd",
            times: [{ role: "scheduled", date: "2027-01-02" }],
          },
        ],
      });
      const eventEval = evaluateIntakeState(
        eventNoClock,
        strictCustomSpec,
        config,
        "en",
        0,
        new Set(),
      );
      expect(eventEval.ready).toBe(false);
      expect(eventEval.questions.map((q) => q.slotKey)).toEqual(["time_window"]);

      // Skipped event time_window marks entry.time_window='tbd' in times[], leaving outer slots clean.
      const skippedEvent = resolveSkippedIntakeState(eventNoClock, strictCustomSpec, config);
      expect(skippedEvent.items[0]?.slots.time_window.state).toBe("missing");
      expect(skippedEvent.items[0]?.times?.[0]?.time_window).toBe("tbd");
      const skippedEventTask = compileIntakeToStagedPlan(
        skippedEvent,
        strictCustomSpec,
        db,
        config,
        now,
        "en",
      ).create_tasks[0];
      expect(skippedEventTask?.notes).toContain("time TBD");
      expect(skippedEventTask?.notes).not.toContain("；tbd");

      // Explicit time_window='tbd' is resolved and does NOT re-ask.
      const eventExplicitTbd = normalizeIntakeWireState({
        shape: "single_card",
        archetype: "event",
        items: [
          {
            archetype: "event",
            title: "Visit",
            area: "life",
            prep_steps: "tbd",
            times: [{ role: "scheduled", date: "2027-01-02", time_window: "tbd" }],
          },
        ],
      });
      expect(
        evaluateIntakeState(eventExplicitTbd, strictCustomSpec, config, "en", 0, new Set()).ready,
      ).toBe(true);

      // 6. mergeIntakeReply enables itemTimes prompt and round-trips times[].
      let mergePromptText = "";
      const mergeModel = new MockLanguageModelV4({
        doGenerate: async (o) => {
          mergePromptText = JSON.stringify(o.prompt);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  shape: "single_card",
                  archetype: "chore",
                  items: [
                    {
                      archetype: "chore",
                      title: "Submit form",
                      area: "life",
                      times: [
                        { role: "scheduled", date: "2027-01-02", time_window: "09:00" },
                        { role: "due", date: "2027-01-04", before: true },
                      ],
                    },
                  ],
                }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            usage: makeUsage(),
            warnings: [],
          };
        },
      });
      const merged = await mergeIntakeReply({
        model: mergeModel,
        currentIntake: normalizeIntakeWireState({
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "Submit form",
              area: "life",
              times: [{ role: "scheduled", date: "2027-01-02", time_window: "09:00" }],
            },
          ],
        }),
        askedQuestions: ["When is it due?"],
        userReply: "Before Jan 4",
        spec,
        config,
        now,
        lang: "en",
        skeleton: "",
      });
      expect(mergePromptText).toContain("times");
      expect(merged.items[0]?.times).toEqual([
        { role: "scheduled", date: "2027-01-02", time_window: "09:00" },
        { role: "due", date: "2027-01-04", before: true },
      ]);
    } finally {
      db.close();
    }
  });

  test("resolves calendar phrases, verifies real user evidence, keeps month-end inclusive and noon-before at 12:00", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const sat = new Date(2026, 11, 26, 9, 0, 0);
      const compileWithTexts = (wire: IntakeStateWire, userTexts?: readonly string[]) =>
        compileIntakeToStagedPlan(
          normalizeIntakeWireState(wire),
          spec,
          db,
          config,
          sat,
          "zh",
          undefined,
          userTexts,
        ).create_tasks[0];

      // 1. Month-end before stays inclusive on the last day (2027-01-31), even if model subtracted 1 day.
      const monthEnd = compileWithTexts(
        {
          shape: "single_card",
          archetype: "deliverable",
          items: [
            {
              archetype: "deliverable",
              title: "月报",
              area: "research",
              times: [{ role: "due", date: "2027-01-30", before: true, evidence: "一月底之前" }],
            },
          ],
        },
        ["一月底之前交月报"],
      );
      expect(monthEnd?.due_at).toBe(new Date(2027, 0, 31, 23, 59, 59).toISOString());

      // 2. Verified evidence prevents double-subtract on "元旦前" and fixes missing year rollover.
      const doubleSub = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "交表格",
              area: "life",
              times: [{ role: "due", date: "2026-12-31", before: true, evidence: "元旦前" }],
            },
          ],
        },
        ["元旦前交表格"],
      );
      expect(doubleSub?.due_at).toBe(new Date(2026, 11, 31, 23, 59, 59).toISOString());

      const rollover = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "续费",
              area: "life",
              times: [{ role: "due", date: "2026-01-05", evidence: "1月5日" }],
            },
          ],
        },
        ["1月5日续费"],
      );
      expect(rollover?.due_at).toBe(new Date(2027, 0, 5, 23, 59, 59).toISOString());

      // 3. Explicit year conflict with verified evidence rejects instead of silently shifting a year.
      expect(() =>
        compileWithTexts(
          {
            shape: "single_card",
            archetype: "chore",
            items: [
              {
                archetype: "chore",
                title: "提交",
                area: "life",
                times: [{ role: "due", date: "2026-01-05", evidence: "2027-01-05" }],
              },
            ],
          },
          ["2027-01-05 提交"],
        ),
      ).toThrow(/conflicts with (?:stale )?evidence/i);

      // 4. Unverified fabricated evidence is ignored and does not override entry.date.
      const fabricated = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "预约",
              area: "life",
              times: [{ role: "scheduled", date: "2027-01-08", evidence: "2027-01-02" }],
            },
          ],
        },
        ["1月8号预约"],
      );
      expect(fabricated?.scheduled_at).toBeNull();
      expect(fabricated?.notes).toContain("2027-01-08");

      // 5. "中午之前" sets exact 12:00 local due time without subtracting a day; plain "中午" stays vague.
      const noonBefore = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "发邮件",
              area: "oss",
              times: [{ role: "due", date: "明天", time_window: "中午之前", before: true }],
            },
          ],
        },
        ["明天中午之前发邮件"],
      );
      expect(noonBefore?.due_at).toBe(new Date(2026, 11, 27, 12, 0, 0).toISOString());

      const vagueNoon = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "取包裹",
              area: "life",
              times: [{ role: "scheduled", date: "明天", time_window: "中午" }],
            },
          ],
        },
        ["明天中午取包裹"],
      );
      expect(vagueNoon?.scheduled_at).toBeNull();
      expect(vagueNoon?.notes).toContain("中午");

      // 6. Quick-pick override clears stale evidence so the user's selected date wins.
      const initial = normalizeIntakeWireState({
        shape: "single_card",
        archetype: "chore",
        items: [
          {
            archetype: "chore",
            title: "交材料",
            area: "life",
            times: [{ role: "due", date: "2026-12-30", evidence: "下周三" }],
          },
        ],
      });
      const overridden = applyDeterministicSlotAnswers(initial, { date: "2027-01-10" }, spec);
      expect(overridden.items[0]?.times?.[0]?.evidence).toBeNull();
      const overriddenTask = compileIntakeToStagedPlan(
        overridden,
        spec,
        db,
        config,
        sat,
        "zh",
        undefined,
        ["下周三交材料"],
      ).create_tasks[0];
      expect(overriddenTask?.due_at).toBe(new Date(2027, 0, 10, 23, 59, 59).toISOString());

      // 7. Truncated evidence is ignored; explicit-before normalizes; month-end clamps; stale quote conflicts; scheduled+noon stays vague.
      const trunc = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "交表",
              area: "life",
              times: [{ role: "due", date: "2027-01-03", evidence: "周日" }],
            },
          ],
        },
        ["下周日交表"],
      );
      expect(trunc?.due_at).toBe(new Date(2027, 0, 3, 23, 59, 59).toISOString());

      const explicitBefore = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "交表",
              area: "life",
              times: [{ role: "due", date: "2027-02-05", evidence: "2027年2月5日之前" }],
            },
          ],
        },
        ["2027年2月5日之前交表"],
      );
      expect(explicitBefore?.due_at).toBe(new Date(2027, 1, 4, 23, 59, 59).toISOString());

      const clampedNextYearMonthEnd = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "交表",
              area: "life",
              times: [{ role: "due", date: "2027-01-30", evidence: "明年1月底之前" }],
            },
          ],
        },
        ["明年1月底之前交表"],
      );
      expect(clampedNextYearMonthEnd?.due_at).toBe(new Date(2027, 0, 31, 23, 59, 59).toISOString());

      expect(() =>
        compileWithTexts(
          {
            shape: "single_card",
            archetype: "chore",
            items: [
              {
                archetype: "chore",
                title: "交表",
                area: "life",
                times: [{ role: "due", date: "1月5日", evidence: "2027年2月5日" }],
              },
            ],
          },
          ["2027年2月5日交表"],
        ),
      ).toThrow(/conflicts with (?:stale )?evidence/i);

      expect(() =>
        compileWithTexts(
          {
            shape: "single_card",
            archetype: "chore",
            items: [
              {
                archetype: "chore",
                title: "寄快递",
                area: "life",
                times: [{ role: "due", date: "后天", evidence: "明天" }],
              },
            ],
          },
          ["明天帮我寄一份快递", "改成后天"],
        ),
      ).toThrow(/conflicts with (?:stale )?evidence/i);

      const schedNoon = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "见面",
              area: "life",
              times: [
                { role: "scheduled", date: "明天", time_window: "中午前", evidence: "明天中午前" },
              ],
            },
          ],
        },
        ["明天中午前见面"],
      );
      expect(schedNoon?.scheduled_at).toBeNull();
      expect(schedNoon?.notes).toContain("中午前");

      // 8. Same base phrase with missing before=true normalizes cleanly once; stale evidence conflicts with newer ISO too.
      const noFlagBefore = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "交表",
              area: "life",
              times: [{ role: "due", date: "下周三", before: false, evidence: "下周三前" }],
            },
          ],
        },
        ["下周三前交表"],
      );
      expect(noFlagBefore?.due_at).toBe(new Date(2026, 11, 29, 23, 59, 59).toISOString());

      expect(() =>
        compileWithTexts(
          {
            shape: "single_card",
            archetype: "chore",
            items: [
              {
                archetype: "chore",
                title: "交申请表",
                area: "life",
                times: [{ role: "due", date: "2026-12-28", evidence: "明天" }],
              },
            ],
          },
          ["我要明天交申请表", "改成2026-12-28"],
        ),
      ).toThrow(/stale evidence/i);

      const supplementKept = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "交申请表",
              area: "life",
              times: [{ role: "due", date: "2026-12-27", evidence: "明天" }],
            },
          ],
        },
        ["我要明天交申请表", "还要附一份摘要"],
      );
      expect(supplementKept?.due_at).toBe(new Date(2026, 11, 27, 23, 59, 59).toISOString());

      // 9. Multi-date same-quote conflict errors instead of hijacking; explicit clock ignores date-only `before`.
      expect(() =>
        compileWithTexts(
          {
            shape: "standalone_list",
            archetype: "chore",
            items: [
              {
                archetype: "chore",
                title: "寄票",
                area: "life",
                times: [{ role: "due", date: "明天", evidence: "明天" }],
              },
              {
                archetype: "chore",
                title: "交表",
                area: "life",
                times: [{ role: "due", date: "2027-01-06", evidence: "明天" }],
              },
            ],
          },
          ["明天寄票，2027-01-06交表"],
        ),
      ).toThrow(/conflicts with (?:stale )?evidence/i);

      const beforeWithClock = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "File",
              area: "life",
              times: [
                {
                  role: "due",
                  date: "2026-12-27",
                  time_window: "14:00",
                  evidence: "before tomorrow 14:00",
                },
              ],
            },
          ],
        },
        ["Please file before tomorrow 14:00"],
      );
      expect(beforeWithClock?.due_at).toBe(new Date(2026, 11, 27, 14, 0, 0).toISOString());

      // 10. Compound modifier evidence ("下个月第一周的周二，十点半") must not override valid ISO to bare "周二", while standalone "下周一下午" still corrects.
      const compoundMonthWeek = compileWithTexts(
        {
          shape: "single_card",
          archetype: "chore",
          items: [
            {
              archetype: "chore",
              title: "换身份证",
              area: "life",
              times: [
                {
                  role: "scheduled",
                  date: "2027-01-05",
                  time_window: "10:30",
                  evidence: "下个月第一周的周二，十点半",
                },
              ],
            },
          ],
        },
        ["下个月第一周的周二，十点半去柜台换身份证，上午啊。"],
      );
      expect(compoundMonthWeek?.scheduled_at).toBe(new Date(2027, 0, 5, 10, 30, 0).toISOString());

      const nextMonAfternoon = compileWithTexts(
        {
          shape: "single_card",
          archetype: "event",
          items: [
            {
              archetype: "event",
              title: "组会",
              area: "research",
              times: [
                {
                  role: "scheduled",
                  date: "2026-12-29",
                  time_window: "15:00",
                  evidence: "下周一下午",
                },
              ],
            },
          ],
        },
        ["下周一下午 3 点组会"],
      );
      expect(nextMonAfternoon?.scheduled_at).toBe(new Date(2026, 11, 28, 15, 0, 0).toISOString());
    } finally {
      db.close();
    }
  });
});
