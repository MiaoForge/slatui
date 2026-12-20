import { describe, expect, test } from "bun:test";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import {
  compileIntakeToStagedPlan,
  evaluateIntakeState,
  IntakeStateSchema,
  type IntakeStateWire,
  normalizeIntakeWireState,
  normalizeWireSlot,
  resolveItemKind,
  resolveSkippedIntakeState,
  stripRedundantStagePrefix,
  toWireIntakeState,
} from "../../src/ai/intake.ts";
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
import { listBoardTasks, listNodes, listProjects } from "../../src/core/repos/nodes.ts";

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
      const skippedDeliv = resolveSkippedIntakeState(deliverable, spec, config);
      expect(skippedDeliv.items[0]?.slots.location_or_format.state).toBe("missing");
      expect(skippedDeliv.items[0]?.slots.scope.state).toBe("tbd");
      expect(skippedDeliv.items[0]?.slots.date.state).toBe("tbd");
      const delivPlan = compileIntakeToStagedPlan(skippedDeliv, spec, db, config, now, "zh");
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
      expect(dupPlan.create_tasks[0]?.notes).toBe("下午时段待定，线上/线下待定");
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

      let askedReason = "";
      let askedQuestions: string[] = [];
      let previewText = "";
      const res = await runNaturalLanguageCli(db, config, "22号 ZTE 第一期验收", {
        isTTY: true,
        now,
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
      expect(listChecklists(db, tasks[0]?.id as string).map((c) => c.done)).toEqual([true, false]);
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
});
