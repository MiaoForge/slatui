import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { buildWorkspaceContextSkeleton } from "../../src/ai/context.ts";
import {
  buildReadTools,
  buildStagingTool,
  commitStagedPlan,
  formatStagedPlanPreview,
  mergeStagedPlans,
  type StagedWritePlan,
} from "../../src/ai/tools.ts";
import {
  runChecklistSplit,
  runDailyTriage,
  runDecompose,
  runIngest,
  runNaturalLanguageCli,
  runReportPolish,
} from "../../src/ai/workflows.ts";
import { promptClarification, promptReviewPlan } from "../../src/cli/commands/ai.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { addDependency, listBlockers } from "../../src/core/repos/deps.ts";
import { acceptInboxDraft, listInboxDrafts } from "../../src/core/repos/inbox.ts";
import {
  archiveNode,
  createNode,
  getNodeDetail,
  listBoardTasks,
  listProjects,
  moveNodeStatus,
  undoLastActivity,
} from "../../src/core/repos/nodes.ts";
import { buildReport } from "../../src/core/services/report.ts";

function makeConfig(cliWriteMode: "confirm" | "smart" | "inbox" = "confirm") {
  return ConfigSchema.parse({
    ai: {
      default_privacy: "private",
      default_private_profile: "local_qwen",
      default_cloud_profile: "cloud_fast",
      cli_write_mode: cliWriteMode,
      profiles: {
        local_qwen: {
          protocol: "openai-compatible",
          trust: "private",
          base_url: "http://127.0.0.1:8184/v1",
          model: "qwen4-35b",
        },
        cloud_fast: {
          protocol: "openai",
          trust: "cloud",
          model: "gpt-test",
          api_key_env: "CLOUD_KEY",
        },
      },
    },
  });
}

function makeUsage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 10, text: 10, reasoning: 0 },
  };
}

function textStreamModel(chunks: string[]) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start", id: "t1" },
          ...chunks.map((delta) => ({ type: "text-delta" as const, id: "t1", delta })),
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: makeUsage(),
          },
        ],
      }),
    }),
  });
}

function stageToolStream(input: Record<string, unknown>, callId = "tc-1") {
  return {
    stream: simulateReadableStream({
      chunks: [
        {
          type: "tool-call" as const,
          toolCallId: callId,
          toolName: "propose_changes",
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

describe("AI workflows & staged write plan", () => {
  test("buildWorkspaceContextSkeleton includes open active tasks and excludes done/archived tasks", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();
    try {
      const openWip = createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Run Zephyr eval",
        kind: "exp",
        status: "in_progress",
        priority: "high",
        due_at: "2026-12-22T09:00:00.000Z",
      });
      const openWait = createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: "Review PR",
        kind: "review",
        status: "waiting",
        blocker_note: "waiting on upstream CI green",
      });
      const doneTask = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Already done task",
        status: "backlog",
      });
      moveNodeStatus(db, doneTask.id, "done");

      const archivedTask = createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Archived old task",
        status: "backlog",
      });
      archiveNode(db, archivedTask.id);

      const skeleton = buildWorkspaceContextSkeleton(
        db,
        config,
        new Date("2026-12-19T00:00:00.000Z"),
      );
      expect(skeleton).toContain("Active Tasks (2 open):");
      expect(skeleton).toContain(`#${openWip.seq_id}`);
      expect(skeleton).toContain("Run Zephyr eval");
      expect(skeleton).toContain("p:high");
      expect(skeleton).toContain(`#${openWait.seq_id}`);
      expect(skeleton).toContain("wait:waiting on upstream CI green");
      expect(skeleton).not.toContain("Already done task");
      expect(skeleton).not.toContain("Archived old task");
    } finally {
      db.close();
    }
  });

  test("readOnly mode (`slt ask`) exposes zero write tools", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();
    let seenToolNames: string[] = [];

    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        seenToolNames = (options.tools ?? []).map((t) => t.name);
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Workspace is empty." },
              { type: "text-end", id: "t1" },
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

    try {
      const out = await runNaturalLanguageCli(db, config, "what is on my board?", {
        readOnly: true,
        modelFactory: () => model,
      });
      expect(out.text).toBe("Workspace is empty.");
      expect(out.route.trust).toBe("private");
      expect(seenToolNames).toContain("query_tasks");
      expect(seenToolNames).not.toContain("propose_changes");
    } finally {
      db.close();
    }
  });

  test("confirm mode stops after 1 LLM call, previews full metadata, and commits scheduled_at + intra-batch deps atomically", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    let llmCalls = 0;
    let seenPreview = "";

    const model = new MockLanguageModelV4({
      doStream: async () => {
        llmCalls += 1;
        return stageToolStream({
          note: "No existing Zephyr tasks found.",
          create_tasks: [
            {
              title: "完成 Zephyr 合作会前调研",
              area_key: "research",
              kind: "read",
              priority: "high",
              due_at: "2026-12-20T18:00:00.000Z",
              checklist: ["梳理相关工作", "准备讨论问题"],
            },
            {
              title: "与导师召开 Zephyr 合作会议",
              area_key: "research",
              kind: "meet",
              priority: "high",
              scheduled_at: "2026-12-21T09:00:00.000Z",
              notes: "具体时段待定",
              blocked_by_refs: ["完成 Zephyr 合作会前调研"],
            },
          ],
        });
      },
    });

    try {
      const res = await runNaturalLanguageCli(db, config, "下周一开 Zephyr 合作会，先完成调研", {
        isTTY: true,
        now: new Date("2026-12-19T00:00:00.000Z"),
        reviewPlan: async (_plan, previewText) => {
          seenPreview = previewText;
          return { action: "yes" };
        },
        modelFactory: () => model,
      });

      // Stopped immediately after staging tool call — zero wasted post-tool round-trip
      expect(llmCalls).toBe(1);
      expect(res.cancelled).toBe(false);
      // Everyday Chinese preview — no raw technical tokens
      expect(seenPreview).toContain("整理方案（2 项）：");
      expect(seenPreview).toContain("科研 · 阅读");
      expect(seenPreview).toContain("科研 · 会议");
      expect(seenPreview).toContain("日程:");
      expect(seenPreview).toContain("截止:");
      expect(seenPreview).toContain("梳理相关工作");
      expect(seenPreview).toContain("前置:[完成 Zephyr 合作会前调研]");
      expect(seenPreview).toContain("说明: No existing Zephyr tasks found.");
      expect(seenPreview).not.toContain("blocked_by_refs");
      expect(seenPreview).not.toContain("scheduled_at");

      const tasks = listBoardTasks(db);
      expect(tasks).toHaveLength(2);
      const meeting = tasks.find((t) => t.kind === "meet");
      const prep = tasks.find((t) => t.kind === "read");
      expect(meeting?.scheduled_at).toBe("2026-12-21T09:00:00.000Z");
      expect(prep).toBeDefined();
      expect(meeting).toBeDefined();
      if (meeting && prep) {
        const blockers = listBlockers(db, meeting.id);
        expect(blockers.map((b) => b.id)).toEqual([prep.id]);
      }
    } finally {
      db.close();
    }
  });

  test("cancel (`no`) writes zero DB rows even with project + tasks and makes zero extra LLM calls", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    let llmCalls = 0;

    const model = new MockLanguageModelV4({
      doStream: async () => {
        llmCalls += 1;
        return stageToolStream({
          create_project: { slug: "orphan-proj", title: "Should not exist", area_key: "research" },
          create_tasks: [{ title: "Task 1", area_key: "research" }],
        });
      },
    });

    try {
      const res = await runNaturalLanguageCli(db, config, "make project and task", {
        isTTY: true,
        reviewPlan: async () => ({ action: "no" }),
        modelFactory: () => model,
      });
      expect(res.cancelled).toBe(true);
      expect(res.writeEffects).toHaveLength(0);
      expect(llmCalls).toBe(1);
      expect(listProjects(db)).toHaveLength(0);
      expect(listBoardTasks(db)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("inbox mode saves scheduled_at + blocked_by_refs and acceptInboxDraft restores both", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("inbox");

    const model = new MockLanguageModelV4({
      doStream: async () =>
        stageToolStream({
          create_tasks: [
            { title: "Prep doc", area_key: "research", kind: "read" },
            {
              title: "Sync meeting",
              area_key: "research",
              kind: "meet",
              scheduled_at: "2026-12-22T10:00:00.000Z",
              blocked_by_refs: ["Prep doc"],
            },
          ],
        }),
    });

    try {
      await runNaturalLanguageCli(db, config, "prep then sync meeting", {
        isTTY: false,
        modelFactory: () => model,
      });
      const drafts = listInboxDrafts(db, { status: "pending" });
      expect(drafts).toHaveLength(1);
      const draft = drafts[0];
      expect(draft?.parse_state).toBe("parsed");
      if (!draft) return;

      acceptInboxDraft(db, draft.id, config);
      const tasks = listBoardTasks(db);
      expect(tasks).toHaveLength(2);
      const meeting = tasks.find((t) => t.title === "Sync meeting");
      const prep = tasks.find((t) => t.title === "Prep doc");
      expect(meeting?.scheduled_at).toBe("2026-12-22T10:00:00.000Z");
      if (meeting && prep) {
        expect(listBlockers(db, meeting.id).map((b) => b.id)).toEqual([prep.id]);
      }
    } finally {
      db.close();
    }
  });

  test("revise -> yes loop feeds prior plan + feedback to model and avoids orphan project", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    const seenPrompts: string[] = [];
    let call = 0;

    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        call += 1;
        seenPrompts.push(JSON.stringify(options.prompt));
        if (call === 1) {
          return stageToolStream({
            create_project: { slug: "zephyr-temp", title: "Zephyr", area_key: "research" },
            create_tasks: [
              { title: "Task 1", area_key: "research" },
              { title: "Task 2", area_key: "research" },
              { title: "Task 3", area_key: "research" },
            ],
          });
        }
        return stageToolStream(
          {
            create_tasks: [
              { title: "完成 Zephyr 调研", area_key: "research", kind: "read" },
              { title: "召开 Zephyr 会议", area_key: "research", kind: "meet" },
            ],
          },
          "tc-2",
        );
      },
    });

    let reviewCount = 0;
    try {
      const res = await runNaturalLanguageCli(db, config, "Zephyr 会议准备", {
        isTTY: true,
        reviewPlan: async () => {
          reviewCount += 1;
          if (reviewCount === 1) {
            return { action: "revise", feedback: "不要新建项目，只保留 2 张卡" };
          }
          return { action: "yes" };
        },
        modelFactory: () => model,
      });

      expect(call).toBe(2);
      expect(seenPrompts[1]).toContain("zephyr-temp");
      expect(seenPrompts[1]).toContain("不要新建项目，只保留 2 张卡");
      expect(res.cancelled).toBe(false);
      expect(listProjects(db)).toHaveLength(0);
      expect(listBoardTasks(db)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("propose_changes validation error does not stop the loop, allowing model self-correction", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    let step = 0;

    const model = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return stageToolStream({
            update_tasks: [{ ref: "#999", status: "done" }],
          });
        }
        return stageToolStream(
          {
            create_tasks: [{ title: "Recovered task", area_key: "research" }],
          },
          "tc-2",
        );
      },
    });

    try {
      const res = await runNaturalLanguageCli(db, config, "fix missing task", {
        isTTY: true,
        reviewPlan: async () => ({ action: "yes" }),
        modelFactory: () => model,
      });
      expect(step).toBe(2);
      expect(res.cancelled).toBe(false);
      expect(listBoardTasks(db).map((t) => t.title)).toEqual(["Recovered task"]);
    } finally {
      db.close();
    }
  });

  test("smart mode auto-commits 1-2 pure tasks without prompt and prompts for project/updates", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("smart");
    let promptCalls = 0;

    const makeModel = (input: Record<string, unknown>) =>
      new MockLanguageModelV4({
        doStream: async () => stageToolStream(input),
      });

    try {
      await runNaturalLanguageCli(db, config, "add one task", {
        isTTY: true,
        reviewPlan: async () => {
          promptCalls += 1;
          return { action: "yes" };
        },
        modelFactory: () => makeModel({ create_tasks: [{ title: "Quick task", area_key: "oss" }] }),
      });
      expect(promptCalls).toBe(0);
      expect(listBoardTasks(db)).toHaveLength(1);

      await runNaturalLanguageCli(db, config, "create project", {
        isTTY: true,
        reviewPlan: async () => {
          promptCalls += 1;
          return { action: "no" };
        },
        modelFactory: () =>
          makeModel({
            create_project: { slug: "new-proj", title: "New Proj", area_key: "oss" },
          }),
      });
      expect(promptCalls).toBe(1);
      expect(listProjects(db)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("multi-step text streaming inserts newline between steps so text is not glued together", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();
    const deltas: string[] = [];
    let step = 0;

    const model = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "First line." },
                { type: "text-end", id: "t1" },
                {
                  type: "tool-call",
                  toolCallId: "tc-read",
                  toolName: "get_workspace_overview",
                  input: "{}",
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: makeUsage(),
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t2" },
              { type: "text-delta", id: "t2", delta: "Second line." },
              { type: "text-end", id: "t2" },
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

    try {
      await runNaturalLanguageCli(db, config, "summarize", {
        readOnly: true,
        onTextDelta: (d) => deltas.push(d),
        modelFactory: () => model,
      });
      expect(deltas.join("")).toBe("First line.\nSecond line.");
    } finally {
      db.close();
    }
  });

  test("runIngest fails closed and stores unparsed draft when local model fails", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();
    const brokenModel = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error("local GPU server offline");
      },
    });

    try {
      const res = await runIngest(db, config, "secret advisor email", {
        areaKey: "research",
        modelFactory: () => brokenModel,
      });
      expect(res.fellBackToUnparsed).toBe(true);
      expect(res.draft.parse_state).toBe("unparsed");
      expect(res.draft.route_used).toBe("private");
      expect(res.draft.raw_text).toBe("secret advisor email");
    } finally {
      db.close();
    }
  });

  test("runDailyTriage caches per day in sync_meta and refreshes when requested", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();
    let calls = 0;

    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        calls += 1;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                top_focus: [{ seq_id: 1, reason: `run-${calls}`, next_action: "execute" }],
                warnings: [],
              }),
            },
          ],
          finishReason: { unified: "stop", raw: "stop" },
          usage: makeUsage(),
          warnings: [],
        };
      },
    });

    const now = new Date("2026-12-19T08:00:00.000Z");
    try {
      createNode(db, {
        node_type: "task",
        area_key: "research",
        title: "Due soon backlog",
        due_at: "2026-12-19T09:00:00.000Z",
      });
      createNode(db, {
        node_type: "task",
        area_key: "research",
        title: "Overdue backlog",
        due_at: "2026-12-18T00:00:00Z",
      });
      createNode(db, {
        node_type: "task",
        area_key: "research",
        title: "Scheduled call",
        scheduled_at: "2026-12-19T10:00:00Z",
      });
      createNode(db, {
        node_type: "task",
        area_key: "research",
        title: "Blocked work",
        blocker_note: "Waiting for review",
      });
      const first = await runDailyTriage(db, config, { now, modelFactory: () => model });
      expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("Due soon backlog");
      for (const title of ["Overdue backlog", "Scheduled call", "Blocked work"])
        expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain(title);
      expect(first.cached).toBe(false);
      expect(first.triage.top_focus[0]?.reason).toBe("run-1");

      const second = await runDailyTriage(db, config, { now, modelFactory: () => model });
      expect(second.cached).toBe(true);
      expect(second.triage.top_focus[0]?.reason).toBe("run-1");
      expect(calls).toBe(1);

      const refreshed = await runDailyTriage(db, config, {
        now,
        refresh: true,
        modelFactory: () => model,
      });
      expect(refreshed.cached).toBe(false);
      expect(refreshed.triage.top_focus[0]?.reason).toBe("run-2");
      expect(calls).toBe(2);
    } finally {
      db.close();
    }
  });

  test("runChecklistSplit and runReportPolish honor privacy routing", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();
    const seenProfiles: string[] = [];

    const task = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Release v0.3",
      privacy: "private",
    });

    const splitModel = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: JSON.stringify({ items: ["Run check", "Tag release"] }) }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: makeUsage(),
        warnings: [],
      }),
    });

    try {
      const split = await runChecklistSplit(db, config, task.id, {
        modelFactory: (_p, name) => {
          seenProfiles.push(name);
          return splitModel;
        },
      });
      expect(split.route.profileName).toBe("local_qwen");
      expect(split.result.items).toEqual(["Run check", "Tag release"]);

      const report = buildReport(db, config, { areaKey: "research" });
      const polished = await runReportPolish(config, report, {
        lang: "zh",
        modelFactory: (_p, name) => {
          seenProfiles.push(name);
          return textStreamModel(["# 周报\n", "- 一切正常"]);
        },
      });
      expect(polished.route.profileName).toBe("local_qwen");
      expect(polished.text).toBe("# 周报\n- 一切正常");
      expect(seenProfiles).toEqual(["local_qwen", "local_qwen"]);
    } finally {
      db.close();
    }
  });

  test("streams filtered deltas without exposing split <think> blocks", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();
    const nlDeltas: string[] = [];
    const reportDeltas: string[] = [];

    try {
      await runNaturalLanguageCli(db, config, "status?", {
        readOnly: true,
        onTextDelta: (d) => nlDeltas.push(d),
        modelFactory: () => textStreamModel(["<thi", "nk>internal</th", "ink>\nFinal ", "answer"]),
      });
      expect(nlDeltas.join("")).toBe("Final answer");

      const report = buildReport(db, config, { areaKey: "research" });
      await runReportPolish(config, report, {
        lang: "en",
        onTextDelta: (d) => reportDeltas.push(d),
        modelFactory: () => textStreamModel(["<think>plan</think>\n# Report"]),
      });
      expect(reportDeltas.join("")).toBe("# Report");
    } finally {
      db.close();
    }
  });

  test("runIngest reuses its own `ingest` route instead of `decompose`", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = ConfigSchema.parse({
      ai: {
        default_privacy: "private",
        default_private_profile: "decomp_local",
        routes: {
          ingest: "ingest_local",
          decompose: "decomp_local",
        },
        profiles: {
          ingest_local: {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8184/v1",
            model: "qwen-ingest-model",
          },
          decomp_local: {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8184/v1",
            model: "qwen-decomp-model",
          },
        },
      },
    });
    const usedProfiles: string[] = [];

    const draftModel = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              summary: "Add task",
              suggested_area: "research",
              create_project: null,
              tasks: [{ title: "Check ablations", area_key: "research" }],
              milestones: [],
            }),
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: makeUsage(),
        warnings: [],
      }),
    });

    try {
      const res = await runIngest(db, config, "check ablations", {
        areaKey: "research",
        modelFactory: (_p, name) => {
          usedProfiles.push(name);
          return draftModel;
        },
      });
      expect(res.fellBackToUnparsed).toBe(false);
      expect(usedProfiles).toEqual(["ingest_local"]);
      expect(res.draft.model_used).toBe("qwen-ingest-model");
    } finally {
      db.close();
    }
  });

  test("propose_changes rejects non-project slug collisions, bad target_project_ref, and no-op updates; normalizes #seq_id refs", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    try {
      const taskWithSlug = createNode(db, {
        area_key: "research",
        node_type: "task",
        slug: "clash",
        title: "Existing task with slug",
      });
      const sluglessProj = createNode(db, {
        area_key: "oss",
        node_type: "project",
        title: "Slugless OSS Project",
      });

      let staged: StagedWritePlan | null = null;
      const toolSet = buildStagingTool(db, config, {
        now: new Date("2026-12-19T00:00:00.000Z"),
        onStagePlan: (plan) => {
          staged = plan;
        },
      });
      const propose = toolSet.propose_changes;
      expect(propose).toBeDefined();
      const execute = propose?.execute as
        | ((
            input: Record<string, unknown>,
            opts: { toolCallId: string; messages: [] },
          ) => Promise<unknown>)
        | undefined;
      if (!execute) return;

      const execRes = (await execute(
        {
          create_project: { slug: "clash", title: "Should fail", area_key: "research" },
          create_tasks: [
            { title: "Bad proj task", area_key: "research", target_project_ref: "@nope" },
          ],
          update_tasks: [{ ref: `#${taskWithSlug.seq_id}` }],
          create_milestones: [
            { venue: "Bad MS", deadline_at: "2026-12-30", target_project_ref: "@missing" },
          ],
        },
        { toolCallId: "tc-err", messages: [] },
      )) as { status: string; errors: string[] };

      expect(execRes.status).toBe("error");
      expect(staged).toBeNull();
      expect(execRes.errors.some((e) => e.includes("collides with existing task"))).toBe(true);
      expect(execRes.errors.some((e) => e.includes('target_project_ref "@nope" not found'))).toBe(
        true,
      );
      expect(execRes.errors.some((e) => e.includes("has no changes"))).toBe(true);
      expect(
        execRes.errors.some((e) => e.includes('target_project_ref "@missing" not found')),
      ).toBe(true);

      // Valid numeric ref resolves cleanly to #<seq_id> without rendering proj:@#2
      const okRes = (await execute(
        {
          create_tasks: [
            {
              title: "Under slugless",
              area_key: "oss",
              target_project_ref: String(sluglessProj.seq_id),
            },
          ],
        },
        { toolCallId: "tc-ok", messages: [] },
      )) as { status: string };
      expect(okRes.status).toBe("staged");
      expect(staged).not.toBeNull();
      if (!staged) return;
      const preview = formatStagedPlanPreview(staged, config);
      expect(preview).toContain(`proj:#${sluglessProj.seq_id}`);
      expect(preview).not.toContain("proj:@#");
    } finally {
      db.close();
    }
  });

  test("commitStagedPlan reports spawned recurring task and formatPreviewTime adds weekday & hides 23:59 sentinel", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    try {
      const recurring = createNode(db, {
        area_key: "life",
        node_type: "task",
        title: "Pay rent",
        due_at: "2026-12-20T09:00:00.000Z",
        recurrence: "monthly",
      });

      const sentinelDate = new Date(2026, 11, 21, 23, 59, 59); // Mon, 23:59 local
      const timedDate = new Date(2026, 11, 21, 15, 0, 0); // Mon, 15:00 local

      const plan: StagedWritePlan = {
        note: null,
        create_project: null,
        create_tasks: [
          {
            title: "Meeting TBD time",
            area_key: "research",
            target_project_ref: null,
            target_stage_title: null,
            kind: "meet",
            priority: "high",
            status: "backlog",
            due_at: null,
            scheduled_at: sentinelDate.toISOString(),
            defer_until: null,
            external_ref: null,
            blocker_note: null,
            recurrence: null,
            notes: "",
            checklist: [],
            blocked_by_refs: [],
          },
          {
            title: "Meeting exact time",
            area_key: "research",
            target_project_ref: null,
            target_stage_title: null,
            kind: "meet",
            priority: "med",
            status: "backlog",
            due_at: null,
            scheduled_at: timedDate.toISOString(),
            defer_until: null,
            external_ref: null,
            blocker_note: null,
            recurrence: null,
            notes: "",
            checklist: [],
            blocked_by_refs: [],
          },
        ],
        update_tasks: [
          {
            ref: `#${recurring.seq_id}`,
            target_id: recurring.id,
            target_seq_id: recurring.seq_id,
            target_title: recurring.title,
            target_area_key: recurring.area_key,
            current_status: recurring.status,
            status: "done",
            add_checklist: [],
            add_blocked_by_refs: [],
          },
        ],
        create_milestones: [],
      };

      const preview = formatStagedPlanPreview(plan, config);
      expect(preview).toContain("sched:2026-12-21 (Mon)");
      expect(preview).not.toContain("23:59");
      expect(preview).toContain("sched:2026-12-21 (Mon) 15:00");

      const committed = commitStagedPlan(db, config, plan, new Date("2026-12-19T00:00:00.000Z"));
      expect(committed.effects.some((e) => e.startsWith("Spawned next recurrence #"))).toBe(true);
    } finally {
      db.close();
    }
  });

  test("promptReviewPlan handles EOF (Ctrl-D) gracefully as cancel", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const emptyPlan: StagedWritePlan = {
      note: null,
      create_project: null,
      create_tasks: [],
      update_tasks: [],
      create_milestones: [],
    };
    const promise = promptReviewPlan(emptyPlan, "Proposed changes:", { input, output });
    input.end();
    const decision = await promise;
    expect(decision).toEqual({ action: "no" });
  });

  test("ask_user clarifies -> answer -> stage -> confirm; skip forces plan; cancel writes nothing; omitted in non-TTY; caps at 2 rounds", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");

    const askModel = (planAfterAsk: Record<string, unknown>) => {
      let step = 0;
      const seenTools: string[][] = [];
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          step += 1;
          seenTools.push((options.tools ?? []).map((t) => t.name));
          if (step === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: "tool-call" as const,
                    toolCallId: "ask-1",
                    toolName: "ask_user",
                    input: JSON.stringify({
                      reason: "信息还不够完整",
                      questions: ["会议是哪一天？", "需要提前准备什么？"],
                    }),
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
          return stageToolStream(planAfterAsk, `tc-${step}`);
        },
      });
      return { model, seenTools, getSteps: () => step };
    };

    try {
      // 1. Answer path -> stages & commits
      const m1 = askModel({
        create_tasks: [{ title: "与团队开会", area_key: "research", kind: "meet" }],
      });
      const res1 = await runNaturalLanguageCli(db, config, "安排个会", {
        isTTY: true,
        askUser: async (req) => {
          expect(req.questions).toHaveLength(2);
          return { action: "answer", text: "下周二下午三点" };
        },
        reviewPlan: async () => ({ action: "yes" }),
        modelFactory: () => m1.model,
      });
      expect(m1.seenTools[0]).toContain("ask_user");
      expect(res1.cancelled).toBe(false);
      expect(listBoardTasks(db).some((t) => t.title === "与团队开会")).toBe(true);

      // 2. Skip path -> second turn disables ask_user and stages immediately
      const m2 = askModel({
        create_tasks: [{ title: "待定会议", area_key: "research", kind: "meet" }],
      });
      await runNaturalLanguageCli(db, config, "安排个会", {
        isTTY: true,
        askUser: async () => ({ action: "skip" }),
        reviewPlan: async () => ({ action: "no" }),
        modelFactory: () => m2.model,
      });
      expect(m2.seenTools[0]).toContain("ask_user");
      expect(m2.seenTools[1]).not.toContain("ask_user");

      // 3. Cancel path -> zero extra LLM call, zero DB writes
      const m3 = askModel({ create_tasks: [{ title: "不应创建", area_key: "research" }] });
      const res3 = await runNaturalLanguageCli(db, config, "模糊想法", {
        isTTY: true,
        askUser: async () => ({ action: "cancel" }),
        modelFactory: () => m3.model,
      });
      expect(res3.cancelled).toBe(true);
      expect(m3.getSteps()).toBe(1);
      expect(listBoardTasks(db).some((t) => t.title === "不应创建")).toBe(false);

      // 4. Non-TTY omits ask_user completely
      const seenNonTty: string[] = [];
      const nonTtyModel = new MockLanguageModelV4({
        doStream: async (options) => {
          seenNonTty.push(...(options.tools ?? []).map((t) => t.name));
          return stageToolStream({ create_tasks: [{ title: "非交互任务", area_key: "research" }] });
        },
      });
      await runNaturalLanguageCli(db, config, "记个任务", {
        isTTY: false,
        askUser: async () => ({ action: "cancel" }),
        modelFactory: () => nonTtyModel,
      });
      expect(seenNonTty).not.toContain("ask_user");

      // 5. MAX_CLARIFICATION_ROUNDS caps at 2 rounds
      const askToolSeenByTurn: boolean[] = [];
      let roundStep = 0;
      const loopModel = new MockLanguageModelV4({
        doStream: async (options) => {
          roundStep += 1;
          askToolSeenByTurn.push((options.tools ?? []).some((t) => t.name === "ask_user"));
          if (roundStep <= 2) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: "tool-call" as const,
                    toolCallId: `loop-${roundStep}`,
                    toolName: "ask_user",
                    input: JSON.stringify({ questions: [`Q${roundStep}?`] }),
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
          return stageToolStream({ create_tasks: [{ title: "最终任务", area_key: "research" }] });
        },
      });
      await runNaturalLanguageCli(db, config, "非常模糊", {
        isTTY: true,
        askUser: async () => ({ action: "answer", text: "补充信息" }),
        reviewPlan: async () => ({ action: "no" }),
        modelFactory: () => loopModel,
      });
      expect(askToolSeenByTurn).toEqual([true, true, false]);

      // promptClarification unit test (skip & cancel)
      const inpSkip = new PassThrough();
      const outSkip = new PassThrough();
      const pSkip = promptClarification({ reason: "需要确认", questions: ["哪天？"] }, "zh", {
        input: inpSkip,
        output: outSkip,
      });
      inpSkip.end("\n");
      expect(await pSkip).toEqual({ action: "skip" });

      const inpCancel = new PassThrough();
      const pCancel = promptClarification({ reason: null, questions: ["哪天？"] }, "zh", {
        input: inpCancel,
        output: new PassThrough(),
      });
      inpCancel.end("取消\n");
      expect(await pCancel).toEqual({ action: "cancel" });
    } finally {
      db.close();
    }
  });

  test("parallel propose_changes calls merge instead of overwriting; @slug attaches parent_id; read tools return local times", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    try {
      const proj = createNode(db, {
        area_key: "oss",
        node_type: "project",
        slug: "slatui",
        title: "Slatui",
      });
      const scheduled = new Date(2026, 11, 21, 15, 0, 0);
      createNode(db, {
        area_key: "oss",
        node_type: "task",
        parent_id: proj.id,
        title: "Local time check",
        scheduled_at: scheduled.toISOString(),
      });

      // Read tool returns local formatted time, NOT raw UTC Z string
      const readTools = buildReadTools(db, config, new Date("2026-12-19T00:00:00.000Z"));
      const queryTasksExec = readTools.query_tasks?.execute as unknown as (
        input: Record<string, unknown>,
        opts: { toolCallId: string; messages: [] },
      ) => Promise<{ tasks: Array<{ scheduled_at: string | null }> }>;
      const queryRes = await queryTasksExec(
        { project_ref: "@slatui" },
        { toolCallId: "qt-1", messages: [] },
      );
      expect(queryRes.tasks[0]?.scheduled_at).toBe("2026-12-21 (Mon) 15:00");

      // Parallel propose_changes calls merge cleanly & attach @slatui parent_id
      const parallelModel = new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call" as const,
                toolCallId: "pc-1",
                toolName: "propose_changes",
                input: JSON.stringify({
                  note: "First batch.",
                  create_tasks: [
                    { title: "Task One", area_key: "oss", target_project_ref: "@slatui" },
                  ],
                }),
              },
              {
                type: "tool-call" as const,
                toolCallId: "pc-2",
                toolName: "propose_changes",
                input: JSON.stringify({
                  note: "Second batch.",
                  create_tasks: [
                    { title: "Task Two", area_key: "oss", target_project_ref: "@slatui" },
                  ],
                }),
              },
              {
                type: "finish" as const,
                finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                usage: makeUsage(),
              },
            ],
          }),
        }),
      });

      await runNaturalLanguageCli(db, config, "add two tasks under @slatui", {
        isTTY: true,
        reviewPlan: async () => ({ action: "yes" }),
        modelFactory: () => parallelModel,
      });

      const created = listBoardTasks(db).filter(
        (t) => t.title === "Task One" || t.title === "Task Two",
      );
      expect(created).toHaveLength(2);
      expect(created.every((t) => t.parent_id === proj.id)).toBe(true);

      // Direct mergeStagedPlans smoke
      const empty: StagedWritePlan = {
        note: "A",
        create_project: null,
        create_tasks: [],
        update_tasks: [],
        create_milestones: [],
      };
      expect(mergeStagedPlans(empty, { ...empty, note: "B" }).note).toBe("A B");
    } finally {
      db.close();
    }
  });

  test("daily triage includes upcoming_backlog with local dates and instructs matching language without leading #seq_id", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();
    let seenSystem = "";
    const now = new Date("2026-12-19T04:00:00.000Z");

    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "与导师召开 Zephyr 合作会议",
      kind: "meet",
      status: "backlog",
      scheduled_at: new Date(2026, 11, 21, 15, 0, 0).toISOString(),
    });

    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        const sysPart = options.prompt.find((p) => p.role === "system");
        seenSystem = typeof sysPart?.content === "string" ? sysPart.content : "";
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                top_focus: [{ seq_id: 1, reason: "即将开会", next_action: "提前整理材料" }],
                warnings: [
                  { severity: "warning", area_key: "research", message: "#1 会议临近", seq_id: 1 },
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

    try {
      await runDailyTriage(db, config, { now, modelFactory: () => model });
      expect(seenSystem).toContain("upcoming_backlog");
      expect(seenSystem).toContain("2026-12-21 (Mon) 15:00");
      expect(seenSystem).toContain("SAME primary language");
      expect(seenSystem).toContain("NEVER start `warnings[].message` with `#seq_id`");
    } finally {
      db.close();
    }
  });

  test("preview inherits @slatui (oss) area during staging; localized commit tracks exact undoableCount; inbox save preserves raw ISO", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    try {
      const ossProj = createNode(db, {
        area_key: "oss",
        node_type: "project",
        slug: "slatui",
        title: "Slatui",
      });

      let staged: StagedWritePlan | null = null;
      const toolSet = buildStagingTool(db, config, {
        now: new Date("2026-12-19T00:00:00.000Z"),
        onStagePlan: (plan) => {
          staged = plan;
        },
      });
      const execute = toolSet.propose_changes?.execute as unknown as (
        input: Record<string, unknown>,
        opts: { toolCallId: string; messages: [] },
      ) => Promise<{ status: string }>;

      const res = await execute(
        {
          create_tasks: [
            {
              title: "修复文档拼写",
              area_key: undefined,
              target_project_ref: "@slatui",
              kind: "pr",
            },
            {
              title: "发布预览说明",
              target_project_ref: "@slatui",
              kind: "doc",
              blocked_by_refs: ["修复文档拼写"],
            },
          ],
          create_milestones: [
            {
              venue: "v0.2.0",
              phase: "release",
              deadline_at: "2026-12-31",
              target_project_ref: "@slatui",
            },
          ],
        },
        { toolCallId: "tc-inherit", messages: [] },
      );
      expect(res.status).toBe("staged");
      expect(staged).not.toBeNull();
      if (!staged) return;
      const plan: StagedWritePlan = staged;
      expect(plan.create_tasks[0]?.area_key).toBe("oss");
      expect(plan.create_milestones[0]?.area_key).toBe("oss");

      const zhPreview = formatStagedPlanPreview(plan, config, new Date(), "zh");
      expect(zhPreview).toContain("[=] 项目 @slatui [开源]");
      expect(zhPreview).toContain("[PR] 修复文档拼写");
      expect(zhPreview).not.toContain("[科研");
      expect(zhPreview).toContain("◆ 里程碑 「v0.2.0」");

      const zhCommit = commitStagedPlan(
        db,
        config,
        plan,
        new Date("2026-12-19T00:00:00.000Z"),
        "zh",
      );
      // 2 tasks are undoable; 1 milestone + 1 dependency link are NOT counted
      expect(zhCommit.undoableCount).toBe(2);
      expect(zhCommit.savedToInbox).toBe(false);
      expect(
        zhCommit.effects.some((e) => e.startsWith("已创建 #") && e.includes("开源 · PR")),
      ).toBe(true);
      expect(zhCommit.effects.some((e) => e.startsWith("已新建里程碑"))).toBe(true);
      expect(zhCommit.effects.some((e) => e.startsWith("已关联前置："))).toBe(true);
      expect(
        listBoardTasks(db).every((t) => t.area_key === "oss" && t.parent_id === ossProj.id),
      ).toBe(true);

      // Verify saveStagedPlanToInbox keeps raw ISO deadline/due strings
      const inboxModel = new MockLanguageModelV4({
        doStream: async () =>
          stageToolStream({
            create_tasks: [
              { title: "ISO check task", area_key: "oss", due_at: "2026-12-25T10:00:00.000Z" },
            ],
            create_milestones: [
              { venue: "v0.3.0", area_key: "oss", deadline_at: "2026-12-30T10:00:00.000Z" },
            ],
          }),
      });
      const inboxRes = await runNaturalLanguageCli(db, config, "add iso check", {
        isTTY: false,
        writeMode: "inbox",
        modelFactory: () => inboxModel,
      });
      expect(inboxRes.savedToInbox).toBe(true);
      expect(inboxRes.undoableCount).toBe(0);
      const savedDraft = listInboxDrafts(db, { status: "pending" })[0];
      const savedTasks = savedDraft?.parsed_payload.tasks as Array<{ due_at: string }>;
      expect(savedTasks[0]?.due_at).toBe("2026-12-25T10:00:00.000Z");
    } finally {
      db.close();
    }
  });

  test("promptReviewPlan accepts direct natural-language feedback, Chinese confirm/cancel, and rejects single-char typos", async () => {
    const emptyPlan: StagedWritePlan = {
      note: null,
      create_project: null,
      create_tasks: [],
      update_tasks: [],
      create_milestones: [],
    };

    const runWithInput = async (raw: string, lang: "zh" | "en" = "zh") => {
      const input = new PassThrough();
      const output = new PassThrough();
      const promise = promptReviewPlan(emptyPlan, "整理方案：", { input, output, lang });
      input.end(raw);
      return promise;
    };

    expect(await runWithInput("好的\n")).toEqual({ action: "yes" });
    expect(await runWithInput("取消\n")).toEqual({ action: "no" });
    expect(await runWithInput("收件箱\n")).toEqual({ action: "inbox" });
    expect(await runWithInput("下周二下午两点跟王老师开组会\n")).toEqual({
      action: "revise",
      feedback: "下周二下午两点跟王老师开组会",
    });
    expect(await runWithInput("change it to 3pm\n", "en")).toEqual({
      action: "revise",
      feedback: "change it to 3pm",
    });
    // Single-char typo 'x' re-prompts, then 'y' confirms
    const inputSeq = new PassThrough();
    const outSeq = new PassThrough();
    let outText = "";
    outSeq.on("data", (chunk) => {
      outText += String(chunk);
    });
    const seqPromise = promptReviewPlan(emptyPlan, "Plan:", {
      input: inputSeq,
      output: outSeq,
      lang: "en",
    });
    inputSeq.end("x\ny\n");
    expect(await seqPromise).toEqual({ action: "yes" });
    expect(outText).toContain("Enter y (confirm)");
  });

  test("English prompts receive pure English grooming rules and onClarifyResume fires after clarification", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    let nlSystem = "";
    let decompSystem = "";
    const resumeFlags: boolean[] = [];

    try {
      // English runNaturalLanguageCli + onClarifyResume
      let step = 0;
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          step += 1;
          const sysPart = options.prompt.find((p) => p.role === "system");
          nlSystem = typeof sysPart?.content === "string" ? sysPart.content : "";
          if (step === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: "tool-call" as const,
                    toolCallId: "ask-en",
                    toolName: "ask_user",
                    input: JSON.stringify({ questions: ["Which paper?"] }),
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
          return stageToolStream({
            create_tasks: [{ title: "Submit NeurIPS review", area_key: "research" }],
          });
        },
      });

      await runNaturalLanguageCli(db, config, "Remind me to submit the NeurIPS review", {
        isTTY: true,
        askUser: async () => ({ action: "skip" }),
        onClarifyResume: (skipped) => resumeFlags.push(skipped),
        reviewPlan: async () => ({ action: "no" }),
        modelFactory: () => model,
      });

      expect(resumeFlags).toEqual([true]);
      expect(nlSystem).toContain("strictly in English");
      expect(nlSystem).not.toContain("与导师召开 Zephyr 合作会议");
      expect(nlSystem).not.toContain("具体时段待定' ->");

      // English runDecompose
      const decompModel = new MockLanguageModelV4({
        doGenerate: async (options) => {
          const sysPart = options.prompt.find((p) => p.role === "system");
          decompSystem = typeof sysPart?.content === "string" ? sysPart.content : "";
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  summary: "Submit review",
                  suggested_area: "research",
                  create_project: null,
                  tasks: [{ title: "Submit NeurIPS review", area_key: "research" }],
                  milestones: [],
                }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            usage: makeUsage(),
            warnings: [],
          };
        },
      });

      await runDecompose(db, config, "Please finish the NeurIPS review before Friday", {
        modelFactory: () => decompModel,
      });
      expect(decompSystem).toContain("strictly in English");
      expect(decompSystem).not.toContain("Zephyr");
    } finally {
      db.close();
    }
  });

  test("proactive ask_user prompt drops Zephyr example, suppresses duplicate reason after preamble, and emits onTurnComplete", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    const systems: string[] = [];
    const receivedRequests: Array<{ reason: string | null; questions: string[] }> = [];
    const turnEvents: Array<{ elapsedMs: number; kind: "plan" | "clarify" | "text" }> = [];

    try {
      let step = 0;
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          step += 1;
          const sysPart = options.prompt.find((p) => p.role === "system");
          systems.push(typeof sysPart?.content === "string" ? sysPart.content : "");
          if (step === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: "text-start" as const, id: "pre-1" },
                  { type: "text-delta" as const, id: "pre-1", delta: "需要确认几个细节：" },
                  { type: "text-end" as const, id: "pre-1" },
                  {
                    type: "tool-call" as const,
                    toolCallId: "ask-zh-1",
                    toolName: "ask_user",
                    input: JSON.stringify({
                      reason: "需要确认几个细节",
                      questions: ["要调研的具体方向是什么？", "需要产出笔记还是PPT？"],
                    }),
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
          return stageToolStream({
            create_tasks: [
              { title: "完成方法对比调研笔记", area_key: "research", due_at: "2026-12-22" },
            ],
          });
        },
      });

      await runNaturalLanguageCli(db, config, "这周要做完相关调研", {
        isTTY: true,
        askUser: async (req) => {
          receivedRequests.push(req);
          return { action: "answer", text: "对比方法 A 和 B，产出调研笔记" };
        },
        onTurnComplete: (info) => turnEvents.push(info),
        reviewPlan: async () => ({ action: "no" }),
        modelFactory: () => model,
      });

      expect(systems[0]).not.toContain("Zephyr");
      expect(systems[0]).toContain("submit_intake");
      expect(systems[0]).toContain("只建 1 张卡");
      expect(systems[0]).toContain("绝不编造时刻");
      expect(receivedRequests).toEqual([
        {
          reason: null,
          questions: ["要调研的具体方向是什么？", "需要产出笔记还是PPT？"],
        },
      ]);
      expect(turnEvents).toHaveLength(2);
      expect(turnEvents[0]?.kind).toBe("clarify");
      expect(turnEvents[0]?.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(turnEvents[1]?.kind).toBe("plan");
      expect(turnEvents[1]?.elapsedMs).toBeGreaterThanOrEqual(0);
    } finally {
      db.close();
    }
  });

  test("propose_changes accepts mixed string and { title, done: true } checklist items, previews [x]/[ ], and commits done state", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig("confirm");
    let previewCaptured = "";
    try {
      const model = new MockLanguageModelV4({
        doStream: async () =>
          stageToolStream({
            create_tasks: [
              {
                title: "ZTE 第一期验收",
                area_key: "research",
                kind: "meet",
                priority: "high",
                status: "waiting",
                scheduled_at: "2026-12-22",
                blocker_note: "等待老师审核 slides",
                notes: "下午，具体时段待定",
                checklist: [
                  { title: "准备验收 slides", done: true },
                  "跟进老师审核 slides",
                  { title: "准备项目介绍材料", done: false },
                ],
              },
            ],
          }),
      });

      const res = await runNaturalLanguageCli(
        db,
        config,
        "22号下午 ZTE 第一期验收，slides 好了等老师审核，还需项目介绍",
        {
          isTTY: true,
          now: new Date("2026-12-19T08:00:00.000Z"),
          reviewPlan: async (_plan, preview) => {
            previewCaptured = preview;
            return { action: "yes" };
          },
          modelFactory: () => model,
        },
      );

      expect(previewCaptured).toContain("[x] 准备验收 slides");
      expect(previewCaptured).toContain("[ ] 跟进老师审核 slides");
      expect(previewCaptured).toContain("[ ] 准备项目介绍材料");
      expect(res.cancelled).toBe(false);

      const tasks = listBoardTasks(db);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.checklist_done).toBe(1);
      expect(tasks[0]?.checklist_total).toBe(3);
      const detail = getNodeDetail(db, tasks[0]?.id as string);
      expect(detail?.checklists.map((c) => ({ title: c.title, done: c.done }))).toEqual([
        { title: "准备验收 slides", done: true },
        { title: "跟进老师审核 slides", done: false },
        { title: "准备项目介绍材料", done: false },
      ]);
    } finally {
      db.close();
    }
  });
});

test("cloud prompts and subsequent tool results stay within public area", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const project = createNode(db, {
      area_key: "oss",
      node_type: "project",
      privacy: "private",
      title: "SECRET project",
      slug: "secret",
    });
    const secret = createNode(db, {
      area_key: "oss",
      node_type: "task",
      parent_id: project.id,
      title: "SECRET task",
      privacy: "private",
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "SECRET other",
      privacy: "private",
    });
    const visible = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Visible card",
      privacy: "public",
    });
    addDependency(db, visible.id, secret.id);
    const prompts: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async (o) => {
        prompts.push(JSON.stringify(o.prompt));
        return {
          stream:
            prompts.length === 1
              ? simulateReadableStream({
                  chunks: [
                    { type: "tool-call", toolCallId: "t", toolName: "query_tasks", input: "{}" },
                    {
                      type: "tool-call",
                      toolCallId: "d",
                      toolName: "get_task_detail",
                      input: JSON.stringify({ ref: `#${visible.seq_id}` }),
                    },
                    {
                      type: "tool-call",
                      toolCallId: "hidden",
                      toolName: "get_task_detail",
                      input: JSON.stringify({ ref: `#${secret.seq_id}` }),
                    },
                    {
                      type: "tool-call",
                      toolCallId: "outside",
                      toolName: "query_tasks",
                      input: JSON.stringify({ area_key: "research" }),
                    },
                    {
                      type: "finish",
                      finishReason: { unified: "tool-calls", raw: "tool_calls" },
                      usage: makeUsage(),
                    },
                  ],
                })
              : simulateReadableStream({
                  chunks: [
                    { type: "text-start", id: "answer" },
                    { type: "text-delta", id: "answer", delta: "One visible task" },
                    { type: "text-end", id: "answer" },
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
    await runNaturalLanguageCli(db, config, "list", {
      areaKey: "oss",
      readOnly: true,
      modelFactory: () => model,
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Visible card");
    expect(prompts.join("")).not.toContain("SECRET");
    const ingest = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              summary: "Work",
              suggested_area: "oss",
              tasks: [],
              milestones: [],
            }),
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: makeUsage(),
        warnings: [],
      }),
    });
    const out = await runIngest(db, config, "plan", { areaKey: "oss", modelFactory: () => ingest });
    expect(out.route?.trust).toBe("cloud");
    expect(ingest.doGenerateCalls.length).toBeGreaterThan(0);
    expect(JSON.stringify(ingest.doGenerateCalls)).not.toContain("SECRET");
    await expect(
      runNaturalLanguageCli(db, config, "Inspect @secret", {
        areaKey: "oss",
        readOnly: true,
        modelFactory: () => model,
      }),
    ).rejects.toThrow(/Scope unavailable/);
    expect(prompts).toHaveLength(2);
    await expect(
      runChecklistSplit(db, config, secret.id, {
        explicitRoute: "cloud",
        modelFactory: () => ingest,
      }),
    ).rejects.toThrow(/private profile/);
  } finally {
    db.close();
  }
});

test("cloud tool proposals cannot write to private projects or disclose colliding slugs", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const project = createNode(db, {
      node_type: "project",
      area_key: "oss",
      slug: "reserved",
      title: "Hidden name",
      privacy: "private",
    });
    const task = createNode(db, {
      node_type: "task",
      parent_id: project.id,
      area_key: "oss",
      title: "Hidden task",
      privacy: "private",
    });
    const calls = [
      {
        toolName: "propose_create_tasks",
        input: { tasks: [{ title: "Intruder", target_project_ref: "@reserved" }] },
      },
      { toolName: "propose_update_task", input: { ref: `#${task.seq_id}`, priority: "urgent" } },
      {
        toolName: "propose_create_project",
        input: { slug: "reserved", title: "Collision", area_key: "oss" },
      },
      {
        toolName: "propose_create_milestone",
        input: { venue: "Intruder", target_project_ref: "reserved", deadline_at: "2030-01-01" },
      },
    ];
    const prompts: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async (o) => {
        prompts.push(JSON.stringify(o.prompt));
        return {
          stream:
            prompts.length === 1
              ? simulateReadableStream({
                  chunks: [
                    ...calls.map((c, i) => ({
                      type: "tool-call" as const,
                      toolCallId: String(i),
                      toolName: c.toolName,
                      input: JSON.stringify(c.input),
                    })),
                    {
                      type: "finish",
                      finishReason: { unified: "tool-calls", raw: "tool_calls" },
                      usage: makeUsage(),
                    },
                  ],
                })
              : simulateReadableStream({
                  chunks: [
                    { type: "text-start", id: "answer" },
                    { type: "text-delta", id: "answer", delta: "Target unavailable" },
                    { type: "text-end", id: "answer" },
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
    await runNaturalLanguageCli(db, config, "Plan public work", {
      areaKey: "oss",
      modelFactory: () => model,
      writeMode: "smart",
      isTTY: true,
      confirmWrite: async () => "yes",
    });
    expect(prompts).toHaveLength(2);
    expect(prompts.join("")).not.toContain("Hidden");
    expect(prompts[1]).toContain("Target unavailable");
    expect(listBoardTasks(db).map((t) => t.priority)).toEqual(["med"]);
    expect(listInboxDrafts(db)).toHaveLength(0);
    expect(db.query("SELECT count(*) AS n FROM milestones").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});
