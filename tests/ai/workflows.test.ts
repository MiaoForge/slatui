import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { buildWorkspaceContextSkeleton } from "../../src/ai/context.ts";
import { workspaceScope } from "../../src/ai/scope.ts";
import {
  buildReadTools,
  buildStagingTool,
  type ClarificationRequest,
  commitStagedPlan,
  formatPreviewTime,
  formatStagedPlanPreview,
  mergeStagedPlans,
  type StagedWritePlan,
  saveStagedPlanToInbox,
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
  updateNode,
} from "../../src/core/repos/nodes.ts";
import { formatQueryDisplayTime, parseQueryBound } from "../../src/core/services/query.ts";
import { buildReport } from "../../src/core/services/report.ts";
import type { MilestoneRecord } from "../../src/core/types.ts";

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

function stageToolStream(
  input: Record<string, unknown>,
  callId = "tc-1",
  toolName = "propose_changes",
) {
  return {
    stream: simulateReadableStream({
      chunks: [
        {
          type: "tool-call" as const,
          toolCallId: callId,
          toolName,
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
      expect(formatPreviewTime(new Date(2026, 11, 21, 23, 59, 59, 0).toISOString())).toBe(
        "2026-12-21 (Mon)",
      );
      expect(formatPreviewTime(new Date(2026, 11, 21, 23, 59, 0, 0).toISOString())).toBe(
        "2026-12-21 (Mon) 23:59",
      );
      expect(formatPreviewTime(new Date(2026, 11, 21, 23, 58, 0, 0).toISOString())).toBe(
        "2026-12-21 (Mon) 23:58",
      );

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
      expect(seenSystem).toContain("same primary language");
      expect(seenSystem).toContain("never start `warnings[].message` with `#seq_id`");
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
      expect(systems[0]).toContain("同一张卡");
      expect(systems[0]).toContain("不补钟点");
      // Continuation turn with clarification still allowed preserves the same skill rules.
      expect(systems[1]).toContain("同一张卡");
      expect(systems[1]).toContain("不补钟点");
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
        toolName: "propose_changes",
        input: {
          create_tasks: [
            { title: "Intruder", target_project_ref: "@reserved" },
            { title: "DepIntruder", area_key: "oss", blocked_by_refs: [`#${task.seq_id}`] },
          ],
          update_tasks: [{ ref: `#${task.seq_id}`, priority: "urgent" }],
          create_project: { slug: "reserved", title: "Collision", area_key: "oss" },
          create_milestones: [
            { venue: "Intruder", target_project_ref: "reserved", deadline_at: "2030-01-01" },
            { venue: "CrossArea", area_key: "research", deadline_at: "2030-01-01" },
          ],
        },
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
      reviewPlan: async () => ({ action: "yes" }),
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

const BASE_STAGED_TASK = {
  title: "New",
  area_key: "oss",
  target_project_ref: null,
  target_stage_title: null,
  kind: "code",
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
  blocked_by_refs: [],
};

function makeToolThenTextModel(
  toolName: string,
  input: Record<string, unknown>,
  reply = "Target unavailable",
) {
  const prompts: string[] = [];
  const model = new MockLanguageModelV4({
    doStream: async (o) => {
      prompts.push(JSON.stringify(o.prompt));
      if (prompts.length === 1) return stageToolStream(input, "tc-1", toolName);
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "a" },
            { type: "text-delta", id: "a", delta: reply },
            { type: "text-end", id: "a" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: makeUsage() },
          ],
        }),
      };
    },
  });
  return { model, prompts };
}

test("private stage inside public project is refused on staging and TOCTOU commit", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const pubProj = createNode(db, {
      node_type: "project",
      area_key: "oss",
      slug: "public-proj",
      title: "Public",
      privacy: "public",
    });
    const privStage = createNode(db, {
      node_type: "stage",
      parent_id: pubProj.id,
      area_key: "oss",
      title: "Internal",
      privacy: "private",
    });
    const { model, prompts } = makeToolThenTextModel("propose_changes", {
      create_tasks: [
        {
          title: "Task",
          area_key: "oss",
          target_project_ref: "@public-proj",
          target_stage_title: "Internal",
        },
      ],
    });
    await runNaturalLanguageCli(db, config, "Add task to public project", {
      areaKey: "oss",
      modelFactory: () => model,
      writeMode: "confirm",
      isTTY: true,
      reviewPlan: async () => ({ action: "yes" }),
    });
    expect(prompts[1]).toContain("Target unavailable");
    expect(listBoardTasks(db)).toHaveLength(0);

    const scope = workspaceScope(db, config, "oss", true);
    const exec = (
      buildStagingTool(db, config, { scope, onStagePlan: () => {} }).propose_changes as unknown as {
        execute: (input: unknown) => Promise<{ status: string; errors?: string[] }>;
      }
    ).execute;
    const implicitRes = await exec({
      create_project: { area_key: "oss", slug: "public-proj", title: "Public" },
      create_tasks: [{ title: "Feature", target_stage_title: "Internal" }],
    });
    expect(implicitRes.status).toBe("error");
    expect(implicitRes.errors).toContain("Target unavailable in the requested scope.");

    expect(() =>
      commitStagedPlan(
        db,
        config,
        {
          note: null,
          create_project: null,
          create_tasks: [
            {
              ...BASE_STAGED_TASK,
              title: "Late",
              target_project_ref: "@public-proj",
              target_stage_title: privStage.title,
            },
          ],
          update_tasks: [],
          create_milestones: [],
        },
        new Date("2026-12-26T00:00:00Z"),
        "en",
        scope,
      ),
    ).toThrow(/Target unavailable/);
    expect(listBoardTasks(db)).toHaveLength(0);
  } finally {
    db.close();
  }
});

test("submit_intake enforces scope, rejects missing projects & invalid dates, and resolves relative date + clock time", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    createNode(db, {
      node_type: "project",
      area_key: "oss",
      slug: "reserved",
      title: "Secret",
      privacy: "private",
    });
    const now = new Date(2026, 11, 26, 9, 0, 0);

    const runIntake = async (input: Record<string, unknown>, areaKey?: string) => {
      const { model, prompts } = makeToolThenTextModel("submit_intake", input, "Rejected");
      await runNaturalLanguageCli(db, config, "Plan item", {
        now,
        areaKey,
        explicitRoute: areaKey ? undefined : "local",
        writeMode: "confirm",
        isTTY: true,
        reviewPlan: async () => ({ action: "yes" }),
        modelFactory: () => model,
      });
      return prompts;
    };

    expect(
      (
        await runIntake(
          {
            shape: "single_card",
            archetype: "deliverable",
            items: [
              { archetype: "deliverable", title: "Leak", area: "oss", project_ref: "@reserved" },
            ],
          },
          "oss",
        )
      )[1],
    ).toContain("Target unavailable");
    expect(
      (
        await runIntake({
          shape: "single_card",
          archetype: "deliverable",
          items: [{ archetype: "deliverable", title: "Fix", area: "oss", project_ref: "@ember" }],
        })
      )[1],
    ).toContain("@ember");
    for (const badDate of ["2027-02-30", "2027-02-30T15:20:00Z"]) {
      expect(
        (
          await runIntake({
            shape: "single_card",
            archetype: "chore",
            items: [{ archetype: "chore", title: "Bad", area: "oss", date: badDate }],
          })
        )[1],
      ).toContain(badDate);
    }
    expect(
      (
        await runIntake({
          shape: "standalone_list",
          archetype: "chore",
          items: [
            { archetype: "chore", title: null, area: "life" },
            { archetype: "chore", title: null, area: "life" },
          ],
        })
      )[1],
    ).toContain("concrete `title`");
    expect(listBoardTasks(db)).toHaveLength(0);

    await runIntake(
      {
        shape: "single_card",
        archetype: "deliverable",
        items: [
          {
            archetype: "deliverable",
            title: "Better docs",
            scope: "docs",
            date: "tbd",
            area: null,
          },
        ],
      },
      "oss",
    );
    expect(listBoardTasks(db).find((t) => t.title === "Better docs")?.area_key).toBe("oss");

    await runIntake({
      shape: "single_card",
      archetype: "event",
      items: [
        {
          archetype: "event",
          title: "Exact meeting",
          area: "oss",
          date: "tomorrow",
          time_window: "15:30",
        },
      ],
    });
    expect(listBoardTasks(db).find((t) => t.title === "Exact meeting")?.scheduled_at).toBe(
      new Date(2026, 11, 27, 15, 30, 0).toISOString(),
    );

    await runIntake({
      shape: "single_card",
      archetype: "event",
      items: [
        {
          archetype: "event",
          title: "Afternoon meeting",
          area: "oss",
          date: "tomorrow",
          time_window: "afternoon",
        },
      ],
    });
    const dayOnlyCard = listBoardTasks(db).find((t) => t.title === "Afternoon meeting");
    expect(dayOnlyCard?.scheduled_at).toBeNull();
    expect(dayOnlyCard?.notes).toContain("2026-12-27");
  } finally {
    db.close();
  }
});

test("ask_user skip followed by submit_intake compiles & commits without re-asking", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () =>
        ++step === 1
          ? stageToolStream({ questions: ["Which area?"] }, "q1", "ask_user")
          : stageToolStream(
              {
                shape: "single_card",
                archetype: "event",
                items: [
                  {
                    archetype: "event",
                    title: "New Year livestream",
                    area: null,
                    date: "2026-12-31",
                    time_window: "23:50",
                  },
                ],
              },
              "i1",
              "submit_intake",
            ),
    });
    let asked = 0;
    const result = await runNaturalLanguageCli(db, config, "Live stream on Dec 31 23:50", {
      now: new Date("2026-12-26T01:00:00Z"),
      writeMode: "confirm",
      isTTY: true,
      askUser: async () => {
        asked += 1;
        return { action: "skip" };
      },
      reviewPlan: async () => ({ action: "yes" }),
      modelFactory: () => model,
    });
    expect(asked).toBe(1);
    expect(result.cancelled).toBe(false);
    expect(listBoardTasks(db)).toHaveLength(1);
    expect(listBoardTasks(db)[0]?.scheduled_at).toBe(
      new Date(2026, 11, 31, 23, 50, 0).toISOString(),
    );
  } finally {
    db.close();
  }
});

test("clarification reply with private reference is blocked on cloud, and unwritten success claim throws", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    createNode(db, {
      node_type: "project",
      area_key: "oss",
      slug: "reserved",
      title: "Secret",
      privacy: "private",
    });
    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        return stageToolStream({ questions: ["Which project?"] }, "q1", "ask_user");
      },
    });
    await expect(
      runNaturalLanguageCli(db, config, "Add public task", {
        areaKey: "oss",
        isTTY: true,
        askUser: async () => ({ action: "answer", text: "@reserved" }),
        modelFactory: () => model,
      }),
    ).rejects.toThrow(/Scope unavailable/);
    expect(step).toBe(1);

    for (const phrase of [
      "好的，已记录「洗羽绒服」。请问有具体日期或截止时间吗？",
      "已记录。",
      "任务已保存。",
    ]) {
      await expect(
        runNaturalLanguageCli(db, config, "洗羽绒服。", {
          explicitRoute: "local",
          isTTY: true,
          modelFactory: () => textStreamModel([phrase]),
        }),
      ).rejects.toThrow(/no changes were applied/i);
    }

    const okReply = await runNaturalLanguageCli(db, config, "洗羽绒服。", {
      explicitRoute: "local",
      isTTY: true,
      modelFactory: () => textStreamModel(["请问有具体日期或截止时间吗？"]),
    });
    expect(okReply.text).toBe("请问有具体日期或截止时间吗？");
  } finally {
    db.close();
  }
});

test("commitStagedPlan and saveStagedPlanToInbox reject stale renamed projects and privatized blockers", () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const pubProj = createNode(db, {
      node_type: "project",
      area_key: "oss",
      slug: "public-a",
      title: "Public A",
      privacy: "public",
    });
    const blocker = createNode(db, {
      node_type: "task",
      area_key: "oss",
      title: "Blocker",
      privacy: "public",
    });
    const scope = workspaceScope(db, config, "oss", true);
    const meta = {
      routeUsed: "cloud",
      modelUsed: "cloud_fast",
      rawInput: "Plan",
      lang: "en" as const,
    };
    const now = new Date("2026-12-26T00:00:00Z");
    const basePlan: StagedWritePlan = {
      note: null,
      create_project: null,
      create_tasks: [],
      update_tasks: [],
      create_milestones: [],
    };
    const applyActions: Array<(plan: StagedWritePlan) => unknown> = [
      (plan) => commitStagedPlan(db, config, plan, now, "en", scope),
      (plan) => saveStagedPlanToInbox(db, config, plan, meta, scope),
    ];

    updateNode(db, pubProj.id, { slug: "moved" });
    updateNode(db, blocker.id, { privacy: "private" });
    for (const apply of applyActions) {
      expect(() =>
        apply({
          ...basePlan,
          create_tasks: [{ ...BASE_STAGED_TASK, target_project_ref: "@public-a" }],
        }),
      ).toThrow(/Project not found/);
      expect(() =>
        apply({
          ...basePlan,
          create_milestones: [
            {
              area_key: "oss",
              target_project_ref: "@public-a",
              venue: "v1",
              phase: "release",
              deadline_at: "2027-01-10T00:00:00Z",
              timezone: "local",
            },
          ],
        }),
      ).toThrow(/Project not found/);
      expect(() =>
        apply({
          ...basePlan,
          create_tasks: [{ ...BASE_STAGED_TASK, blocked_by_refs: [`#${blocker.seq_id}`] }],
        }),
      ).toThrow(/Target unavailable/);
    }

    updateNode(db, pubProj.id, { privacy: "private" });
    for (const apply of applyActions) {
      expect(() =>
        apply({
          ...basePlan,
          create_tasks: [{ ...BASE_STAGED_TASK, target_project_ref: "@moved" }],
        }),
      ).toThrow(/Target unavailable/);
    }

    expect(listBoardTasks(db)).toHaveLength(1);
    expect(listInboxDrafts(db)).toHaveLength(0);

    const ok = commitStagedPlan(
      db,
      config,
      {
        ...basePlan,
        create_project: {
          slug: "fresh-pub",
          title: "Fresh",
          area_key: "oss",
          notes: "",
          existing_seq_id: null,
        },
        create_tasks: [
          { ...BASE_STAGED_TASK, title: "First", target_stage_title: "Build" },
          {
            ...BASE_STAGED_TASK,
            title: "Second",
            target_stage_title: "Build",
            blocked_by_refs: ["First"],
          },
        ],
        create_milestones: [
          {
            area_key: "oss",
            target_project_ref: "@fresh-pub",
            venue: "Release",
            phase: "release",
            deadline_at: "2027-02-01T00:00:00Z",
            timezone: "local",
          },
        ],
      },
      now,
      "en",
      scope,
    );
    expect(ok.undoableCount).toBe(4);
  } finally {
    db.close();
  }
});

test("same-step multi-intake, mixed writes, ask+write, and valid+invalid calls fail with zero writes", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = ConfigSchema.parse({
      ai: {
        default_privacy: "private",
        default_private_profile: "local",
        profiles: {
          local: {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8080/v1",
            model: "mock-local",
          },
        },
      },
    });
    const now = new Date("2026-12-26T01:00:00.000Z");
    const task = createNode(db, { area_key: "life", node_type: "task", title: "Original1" });
    const callModel = (calls: Array<{ toolName: string; input: unknown }>) =>
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              ...calls.map((c, idx) => ({
                type: "tool-call" as const,
                toolCallId: `mc-${idx}`,
                toolName: c.toolName,
                input: JSON.stringify(c.input),
              })),
              {
                type: "finish" as const,
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: makeUsage(),
              },
            ],
          }),
        }),
      });
    const soap = {
      shape: "single_card",
      archetype: "chore",
      items: [{ archetype: "chore", title: "Buy soap", area: "life" }],
    };
    const book = {
      shape: "single_card",
      archetype: "chore",
      items: [{ archetype: "chore", title: "Return book", area: "life" }],
    };

    const cases: Array<Array<{ toolName: string; input: unknown }>> = [
      [
        { toolName: "submit_intake", input: soap },
        { toolName: "submit_intake", input: book },
      ],
      [
        {
          toolName: "propose_changes",
          input: { update_tasks: [{ ref: `#${task.seq_id}`, title: "Renamed" }] },
        },
        { toolName: "submit_intake", input: soap },
      ],
      [
        { toolName: "ask_user", input: { questions: ["Which area?"] } },
        { toolName: "submit_intake", input: soap },
      ],
      [
        { toolName: "ask_user", input: { questions: [] } },
        { toolName: "submit_intake", input: soap },
      ],
      [
        { toolName: "modify_card", input: { id: 1 } },
        { toolName: "submit_intake", input: soap },
      ],
      [
        {
          toolName: "propose_changes",
          input: { update_tasks: [{ ref: `#${task.seq_id}`, title: "Partial" }] },
        },
        {
          toolName: "propose_changes",
          input: { update_tasks: [{ ref: "#9999", title: "Missing" }] },
        },
      ],
    ];
    for (const calls of cases) {
      await expect(
        runNaturalLanguageCli(db, config, "Mixed turn", {
          now,
          isTTY: true,
          writeMode: "smart",
          explicitRoute: "local",
          askUser: async () => ({ action: "skip" }),
          modelFactory: () => callModel(calls),
        }),
      ).rejects.toThrow();
    }
    expect(listBoardTasks(db)).toHaveLength(1);
    expect(listBoardTasks(db)[0]?.title).toBe("Original1");
  } finally {
    db.close();
  }
});

test("strict model schemas reject unknown/blank keys and broken intake.yaml does not block slt ask", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slt-p1-"));
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = ConfigSchema.parse({
      ai: {
        default_privacy: "private",
        default_private_profile: "local",
        profiles: {
          local: {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8080/v1",
            model: "mock-local",
          },
        },
      },
    });
    const now = new Date("2026-12-26T01:00:00.000Z");
    const task = createNode(db, { area_key: "life", node_type: "task", title: "Original1" });
    const proposeSchema = (
      buildStagingTool(db, config, { now, onStagePlan: () => {} }).propose_changes as unknown as {
        inputSchema: { safeParse: (v: unknown) => { success: boolean } };
      }
    ).inputSchema;

    expect(
      proposeSchema.safeParse({
        update_tasks: [
          { ref: `#${task.seq_id}`, title: "Samples", date: "2027-01-08", time_window: "09:30" },
        ],
      }).success,
    ).toBe(false);
    expect(
      proposeSchema.safeParse({
        create_tasks: [{ title: "Bad", area_key: "life", time_window: "08:15" }],
      }).success,
    ).toBe(false);
    expect(
      proposeSchema.safeParse({
        create_tasks: [
          { title: "Bad", area_key: "life", checklist: [{ title: "X", checked: true }] },
        ],
      }).success,
    ).toBe(false);
    expect(
      proposeSchema.safeParse({
        create_tasks: [{ title: "Bad", area_key: "life", checklist: ["  "] }],
      }).success,
    ).toBe(false);

    const brokenIntake = join(dir, "broken-intake.yaml");
    writeFileSync(brokenIntake, "malformed: [\n", "utf8");
    const askRes = await runNaturalLanguageCli(db, config, "How many tasks?", {
      now,
      readOnly: true,
      intakeSpecFile: brokenIntake,
      explicitRoute: "local",
      modelFactory: () => textStreamModel(["One open task."]),
    });
    expect(askRes.text).toBe("One open task.");
    await expect(
      runNaturalLanguageCli(db, config, "Add a task", {
        now,
        readOnly: false,
        intakeSpecFile: brokenIntake,
        explicitRoute: "local",
        modelFactory: () => textStreamModel(["Unused"]),
      }),
    ).rejects.toThrow(/malformed|YAML|bracket|sequence/i);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI preview conflict on confirm or inbox preserves latest card and saves recoverable proposal in Inbox", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = ConfigSchema.parse({
      ai: {
        default_privacy: "private",
        default_private_profile: "local",
        profiles: {
          local: {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8080/v1",
            model: "mock-local",
          },
        },
      },
    });
    const now = new Date("2026-12-26T01:00:00.000Z");
    const task = createNode(db, { area_key: "life", node_type: "task", title: "Original1" });

    for (const action of ["yes", "inbox"] as const) {
      const currentTitle = `Parallel-${action}`;
      const res = await runNaturalLanguageCli(db, config, `Rename #1 to Draft-${action}`, {
        now,
        isTTY: true,
        writeMode: "confirm",
        explicitRoute: "local",
        modelFactory: () =>
          stageToolStream({ update_tasks: [{ ref: `#${task.seq_id}`, title: `Draft-${action}` }] })
            ? new MockLanguageModelV4({
                doStream: async () =>
                  stageToolStream({
                    update_tasks: [{ ref: `#${task.seq_id}`, title: `Draft-${action}` }],
                  }),
              })
            : new MockLanguageModelV4({ doStream: async () => stageToolStream({}) }),
        reviewPlan: async () => {
          updateNode(db, task.id, { title: currentTitle });
          return { action };
        },
      });
      expect(res.savedToInbox).toBe(true);
      expect(res.writeEffects.join("\n")).toContain(currentTitle);
      expect(res.writeEffects.join("\n")).toContain(`Draft-${action}`);
      expect(listBoardTasks(db)[0]?.title).toBe(currentTitle);
    }
    expect(listInboxDrafts(db, { status: "pending" })).toHaveLength(2);
  } finally {
    db.close();
  }
});

test("enableTerminalResults returns deterministic query_tasks output in one call and discards pre-tool text", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = ConfigSchema.parse({
      ai: {
        default_privacy: "private",
        default_private_profile: "local",
        profiles: {
          local: {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8080/v1",
            model: "mock-local",
          },
        },
      },
    });
    const t1 = createNode(db, { area_key: "life", node_type: "task", title: "Task 1" });
    const t2 = createNode(db, { area_key: "life", node_type: "task", title: "Task 2" });
    const emitted: string[] = [];
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        calls += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "p" },
              { type: "text-delta", id: "p", delta: "Guess: #9999" },
              { type: "text-end", id: "p" },
              {
                type: "tool-call",
                toolCallId: "q1",
                toolName: "query_tasks",
                input: JSON.stringify({ area_key: "life", result: "ids" }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: makeUsage(),
              },
            ],
          }),
        };
      },
    });
    const res = await runNaturalLanguageCli(db, config, "Only life IDs", {
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "local",
      onTextDelta: (d) => emitted.push(d),
      modelFactory: () => model,
    });
    expect(calls).toBe(1);
    expect(res.text).toBe(`#${t1.seq_id}, #${t2.seq_id}`);
    expect(emitted.join("")).toBe(`#${t1.seq_id}, #${t2.seq_id}`);
    expect(emitted.join("")).not.toContain("#9999");

    // Mixing a terminal query with a write tool in the same step fails with zero writes.
    const mixedModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: "tool-call",
              toolCallId: "q2",
              toolName: "query_tasks",
              input: JSON.stringify({ area_key: "life", result: "count" }),
            },
            {
              type: "tool-call",
              toolCallId: "w2",
              toolName: "submit_intake",
              input: JSON.stringify({
                shape: "single_card",
                archetype: "chore",
                items: [{ archetype: "chore", title: "Should not write", area: "life" }],
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: makeUsage(),
            },
          ],
        }),
      }),
    });
    await expect(
      runNaturalLanguageCli(db, config, "Count and add", {
        readOnly: false,
        enableTerminalResults: true,
        writeMode: "smart",
        explicitRoute: "local",
        modelFactory: () => mixedModel,
      }),
    ).rejects.toThrow(/terminal query_tasks/i);
    expect(listBoardTasks(db)).toHaveLength(2);

    // Earlier-step guessed text must be discarded if a later step returns a terminal query result.
    let multiStep = 0;
    const earlierEmitted: string[] = [];
    const earlierModel = new MockLanguageModelV4({
      doStream: async () => {
        multiStep += 1;
        return {
          stream: simulateReadableStream({
            chunks:
              multiStep === 1
                ? [
                    { type: "text-start", id: "e" },
                    { type: "text-delta", id: "e", delta: "My guess: #99999" },
                    { type: "text-end", id: "e" },
                    {
                      type: "tool-call",
                      toolCallId: "ov1",
                      toolName: "get_workspace_overview",
                      input: "{}",
                    },
                    {
                      type: "finish",
                      finishReason: { unified: "tool-calls", raw: "tool_calls" },
                      usage: makeUsage(),
                    },
                  ]
                : [
                    {
                      type: "tool-call",
                      toolCallId: "qc1",
                      toolName: "query_tasks",
                      input: JSON.stringify({ area_key: "life", result: "count" }),
                    },
                    {
                      type: "finish",
                      finishReason: { unified: "tool-calls", raw: "tool_calls" },
                      usage: makeUsage(),
                    },
                  ],
          }),
        };
      },
    });
    const earlierRes = await runNaturalLanguageCli(db, config, "Count only", {
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "local",
      onTextDelta: (d) => earlierEmitted.push(d),
      modelFactory: () => earlierModel,
    });
    expect(earlierRes.text).toBe("2");
    expect(earlierEmitted.join("")).toBe("2");

    // Invalid terminal query paired with a valid terminal query still fails on 1 HTTP call.
    let badPairCalls = 0;
    const badPairModel = new MockLanguageModelV4({
      doStream: async () => {
        badPairCalls += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "pq-0",
                toolName: "query_tasks",
                input: JSON.stringify({ area_key: "life", result: "count" }),
              },
              {
                type: "tool-call",
                toolCallId: "pq-1",
                toolName: "query_tasks",
                input: JSON.stringify({
                  time_field: "due",
                  before: "2027-02-31",
                  result: "ids",
                }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: makeUsage(),
              },
            ],
          }),
        };
      },
    });
    await expect(
      runNaturalLanguageCli(db, config, "Bad double query", {
        readOnly: true,
        enableTerminalResults: true,
        explicitRoute: "local",
        modelFactory: () => badPairModel,
      }),
    ).rejects.toThrow(/terminal query_tasks/i);
    expect(badPairCalls).toBe(1);

    // Terminal query mixed with ask_user in the same step fails on 1 HTTP call with zero writes.
    let askMixCalls = 0;
    const askMixModel = new MockLanguageModelV4({
      doStream: async () => {
        askMixCalls += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "qa-0",
                toolName: "query_tasks",
                input: JSON.stringify({ area_key: "life", result: "count" }),
              },
              {
                type: "tool-call",
                toolCallId: "qa-1",
                toolName: "ask_user",
                input: JSON.stringify({ questions: ["Which area?"] }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: makeUsage(),
              },
            ],
          }),
        };
      },
    });
    await expect(
      runNaturalLanguageCli(db, config, "Count and ask", {
        readOnly: false,
        isTTY: true,
        enableTerminalResults: true,
        explicitRoute: "local",
        askUser: async () => ({ action: "cancel" }),
        modelFactory: () => askMixModel,
      }),
    ).rejects.toThrow(/terminal query_tasks/i);
    expect(askMixCalls).toBe(1);
    expect(listBoardTasks(db)).toHaveLength(2);
  } finally {
    db.close();
  }
});

test("query_tasks hides result=list from schema, downgrades legacy list to bounded facts, and degrades multi-read terminal steps safely", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = ConfigSchema.parse({
      ai: {
        default_privacy: "private",
        default_private_profile: "local",
        profiles: {
          local: {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8080/v1",
            model: "mock-local",
          },
        },
      },
    });
    const t1 = createNode(db, {
      area_key: "life",
      node_type: "task",
      title: "Life Alpha",
      scheduled_at: "2027-01-02T09:00:00.000Z",
      due_at: "2027-01-03T18:00:00.000Z",
    });
    for (let i = 0; i < 29; i += 1) {
      createNode(db, { area_key: "oss", node_type: "task", title: `OSS ${i}` });
    }

    // 1. Model-visible schema omits legacy result="list", which downgrades to bounded facts.
    let legacyStep = 0;
    let advertisedEnum: string[] | undefined;
    let legacyToolOutput = "";
    const legacyModel = new MockLanguageModelV4({
      doStream: async (opts) => {
        legacyStep += 1;
        if (legacyStep === 1) {
          const qt = opts.tools?.find((t) => t.name === "query_tasks") as
            | { inputSchema?: { properties?: { result?: { enum?: string[] } } } }
            | undefined;
          advertisedEnum = qt?.inputSchema?.properties?.result?.enum;
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "leg-1",
                  toolName: "query_tasks",
                  input: JSON.stringify({ area_key: "oss", result: "list" }),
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
        legacyToolOutput = JSON.stringify(opts.prompt);
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "s" },
              { type: "text-delta", id: "s", delta: "Found 29 OSS tasks (showing first 25)." },
              { type: "text-end", id: "s" },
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
    const legacyRes = await runNaturalLanguageCli(db, config, "List OSS tasks", {
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "local",
      modelFactory: () => legacyModel,
    });
    expect(advertisedEnum).toEqual(["count", "ids", "id_time", "count_ids", "id_title"]);
    expect(legacyStep).toBe(2);
    expect(legacyToolOutput).toContain('"total":29');
    expect(legacyToolOutput).toContain('"next_offset":25');
    expect(legacyToolOutput).not.toContain('"OSS 28"');
    expect(legacyRes.text).toContain("29 OSS tasks");

    // 2. Two pure-read terminal calls in one step degrade cleanly, drop pre-tool guesses, and strip write tools on step 2.
    let multiStep = 0;
    let step2Prompt = "";
    let step2ToolNames: string[] = [];
    const multiEmitted: string[] = [];
    const multiModel = new MockLanguageModelV4({
      doStream: async (opts) => {
        multiStep += 1;
        if (multiStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "g" },
                { type: "text-delta", id: "g", delta: "Guess: 999 tasks" },
                { type: "text-end", id: "g" },
                {
                  type: "tool-call",
                  toolCallId: "m-1",
                  toolName: "query_tasks",
                  input: JSON.stringify({ area_key: "life", result: "ids" }),
                },
                {
                  type: "tool-call",
                  toolCallId: "m-2",
                  toolName: "query_tasks",
                  input: JSON.stringify({ area_key: "oss", result: "count" }),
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
        step2Prompt = JSON.stringify(opts.prompt);
        step2ToolNames = (opts.tools ?? []).map((t) => t.name);
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "a" },
              { type: "text-delta", id: "a", delta: `Life: #${t1.seq_id}; OSS: 29.` },
              { type: "text-end", id: "a" },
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
    const multiRes = await runNaturalLanguageCli(db, config, "Life ids and OSS count", {
      readOnly: false,
      isTTY: true,
      enableTerminalResults: true,
      explicitRoute: "local",
      askUser: async () => ({ action: "cancel" }),
      onTextDelta: (d) => multiEmitted.push(d),
      modelFactory: () => multiModel,
    });
    expect(multiStep).toBe(2);
    expect(step2Prompt).toContain("Life Alpha");
    expect(step2Prompt).toContain('"total":29');
    expect(step2Prompt).toContain("scheduled_at");
    expect(step2Prompt).toContain("due_at");
    expect(step2ToolNames).not.toContain("submit_intake");
    expect(step2ToolNames).not.toContain("propose_changes");
    expect(step2ToolNames).not.toContain("ask_user");
    expect(multiEmitted.join("")).toBe(`Life: #${t1.seq_id}; OSS: 29.`);
    expect(multiEmitted.join("")).not.toContain("999");
    expect(multiRes.text).toBe(`Life: #${t1.seq_id}; OSS: 29.`);
    expect(listBoardTasks(db)).toHaveLength(30);

    // 3. One terminal query + one get_task_detail in same step also degrades cleanly and suppresses later terminal hijack.
    let mixReadStep = 0;
    let mixReadStep2Prompt = "";
    const mixReadModel = new MockLanguageModelV4({
      doStream: async (opts) => {
        mixReadStep += 1;
        if (mixReadStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "mr-1",
                  toolName: "query_tasks",
                  input: JSON.stringify({ area_key: "life", result: "count" }),
                },
                {
                  type: "tool-call",
                  toolCallId: "mr-2",
                  toolName: "get_task_detail",
                  input: JSON.stringify({ ref: `#${t1.seq_id}` }),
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
        if (mixReadStep === 2) {
          mixReadStep2Prompt = JSON.stringify(opts.prompt);
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "mr-3",
                  toolName: "query_tasks",
                  input: JSON.stringify({ area_key: "oss", result: "count" }),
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
              { type: "text-start", id: "f" },
              { type: "text-delta", id: "f", delta: "Summary: 1 life (Life Alpha), 29 OSS." },
              { type: "text-end", id: "f" },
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
    const mixReadRes = await runNaturalLanguageCli(db, config, "Count life and inspect alpha", {
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "local",
      modelFactory: () => mixReadModel,
    });
    expect(mixReadStep).toBe(3);
    expect(mixReadStep2Prompt).toContain("Life Alpha");
    expect(mixReadStep2Prompt).toContain('"total":1');
    expect(mixReadRes.text).toBe("Summary: 1 life (Life Alpha), 29 OSS.");

    // 4. Two legacy result="list" calls with pre-tool guess drop the guess in both onTextDelta and returned text.
    let listPairStep = 0;
    const listPairEmitted: string[] = [];
    const listPairModel = new MockLanguageModelV4({
      doStream: async () => {
        listPairStep += 1;
        if (listPairStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "lg" },
                { type: "text-delta", id: "lg", delta: "猜测=99999。" },
                { type: "text-end", id: "lg" },
                {
                  type: "tool-call",
                  toolCallId: "lp-1",
                  toolName: "query_tasks",
                  input: JSON.stringify({ area_key: "life", result: "list" }),
                },
                {
                  type: "tool-call",
                  toolCallId: "lp-2",
                  toolName: "query_tasks",
                  input: JSON.stringify({ area_key: "oss", result: "list" }),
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
              { type: "text-start", id: "la" },
              { type: "text-delta", id: "la", delta: "生活 1 条，开源 29 条。" },
              { type: "text-end", id: "la" },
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
    const listPairRes = await runNaturalLanguageCli(db, config, "列出生活和开源", {
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "local",
      onTextDelta: (d) => listPairEmitted.push(d),
      modelFactory: () => listPairModel,
    });
    expect(listPairStep).toBe(2);
    expect(listPairEmitted.join("")).toBe("生活 1 条，开源 29 条。");
    expect(listPairRes.text).toBe("生活 1 条，开源 29 条。");

    // 5. Legacy result="list" mixed with a write tool still fails with zero writes.
    const listWriteModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: "tool-call",
              toolCallId: "lw-1",
              toolName: "query_tasks",
              input: JSON.stringify({ area_key: "life", result: "list" }),
            },
            {
              type: "tool-call",
              toolCallId: "lw-2",
              toolName: "submit_intake",
              input: JSON.stringify({
                shape: "single_card",
                archetype: "chore",
                items: [{ archetype: "chore", title: "Blocked", area: "life" }],
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: makeUsage(),
            },
          ],
        }),
      }),
    });
    await expect(
      runNaturalLanguageCli(db, config, "List and create", {
        readOnly: false,
        enableTerminalResults: true,
        writeMode: "smart",
        explicitRoute: "local",
        modelFactory: () => listWriteModel,
      }),
    ).rejects.toThrow(/terminal query_tasks/i);
    expect(listBoardTasks(db)).toHaveLength(30);

    // 6. Legacy single result="list" in writable smart session locks Step 2 to read-only (no submit_intake/propose_changes/ask_user).
    let listLockStep = 0;
    let listLockStep2Tools: string[] = [];
    const listLockModel = new MockLanguageModelV4({
      doStream: async (opts) => {
        listLockStep += 1;
        if (listLockStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "ll-1",
                  toolName: "query_tasks",
                  input: JSON.stringify({ area_key: "life", result: "list" }),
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
        listLockStep2Tools = (opts.tools ?? []).map((t) => t.name);
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "ll-a" },
              { type: "text-delta", id: "ll-a", delta: "Found 1 life task." },
              { type: "text-end", id: "ll-a" },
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
    await runNaturalLanguageCli(db, config, "List life tasks", {
      readOnly: false,
      isTTY: true,
      enableTerminalResults: true,
      writeMode: "smart",
      explicitRoute: "local",
      askUser: async () => ({ action: "cancel" }),
      modelFactory: () => listLockModel,
    });
    expect(listLockStep).toBe(2);
    expect(listLockStep2Tools).not.toContain("submit_intake");
    expect(listLockStep2Tools).not.toContain("propose_changes");
    expect(listLockStep2Tools).not.toContain("ask_user");

    // 7. Ordinary pre-write query_tasks (no result) paired with write still proceeds normally.
    const preWriteModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: "tool-call",
              toolCallId: "pw-1",
              toolName: "query_tasks",
              input: JSON.stringify({ area_key: "life" }),
            },
            {
              type: "tool-call",
              toolCallId: "pw-2",
              toolName: "submit_intake",
              input: JSON.stringify({
                shape: "single_card",
                archetype: "chore",
                items: [{ archetype: "chore", title: "Allowed write", area: "life" }],
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: makeUsage(),
            },
          ],
        }),
      }),
    });
    const preWriteRes = await runNaturalLanguageCli(db, config, "Check then add", {
      readOnly: false,
      isTTY: true,
      enableTerminalResults: true,
      writeMode: "smart",
      explicitRoute: "local",
      reviewPlan: async () => ({ action: "yes" }),
      modelFactory: () => preWriteModel,
    });
    expect(preWriteRes.cancelled).toBe(false);
    expect(listBoardTasks(db)).toHaveLength(31);
  } finally {
    db.close();
  }
});

test("enableTerminalResults suppresses model preambles on staged writes and receipts show persisted scheduled_at and due_at", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date(2026, 11, 26, 9, 0, 0);

    // 1. Same-step wrong date preamble + submit_intake (confirmed): hides preamble, preserves note, prints actual persisted times.
    const intakeEmitted: string[] = [];
    const intakeModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "pre" },
            { type: "text-delta", id: "pre", delta: "周四是 2027年1月1日，已为你记录。" },
            { type: "text-end", id: "pre" },
            {
              type: "tool-call",
              toolCallId: "si-1",
              toolName: "submit_intake",
              input: JSON.stringify({
                shape: "single_card",
                archetype: "event",
                note: "保留计划说明",
                items: [
                  {
                    archetype: "event",
                    title: "周四组会",
                    area: "research",
                    times: [
                      {
                        role: "scheduled",
                        date: "2027-01-01",
                        time_window: "11:30",
                        evidence: "周四",
                      },
                    ],
                  },
                ],
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: makeUsage(),
            },
          ],
        }),
      }),
    });
    const intakeRes = await runNaturalLanguageCli(db, config, "周四上午 11:30 组会", {
      now,
      isTTY: true,
      enableTerminalResults: true,
      writeMode: "confirm",
      explicitRoute: "local",
      onTextDelta: (d) => intakeEmitted.push(d),
      reviewPlan: async (plan) => {
        expect(plan.note).toBe("保留计划说明");
        return { action: "yes" };
      },
      modelFactory: () => intakeModel,
    });
    expect(intakeEmitted.join("")).toBe("");
    expect(intakeRes.text).toBe("");
    expect(intakeRes.writeEffects.join("\n")).toContain("日程:2026-12-31 (周四) 11:30");

    // 2. Same-step preamble + propose_changes (cancelled): hides false success claim and writes zero rows.
    const cancelEmitted: string[] = [];
    const cancelModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "cp" },
            { type: "text-delta", id: "cp", delta: "Done, task saved!" },
            { type: "text-end", id: "cp" },
            {
              type: "tool-call",
              toolCallId: "pc-c",
              toolName: "propose_changes",
              input: JSON.stringify({
                create_tasks: [
                  {
                    title: "Should cancel",
                    area_key: "oss",
                    due_at: "2027-01-05",
                  },
                ],
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: makeUsage(),
            },
          ],
        }),
      }),
    });
    const cancelRes = await runNaturalLanguageCli(db, config, "Add cancel task", {
      now,
      isTTY: true,
      enableTerminalResults: true,
      writeMode: "confirm",
      explicitRoute: "local",
      onTextDelta: (d) => cancelEmitted.push(d),
      reviewPlan: async () => ({ action: "no" }),
      modelFactory: () => cancelModel,
    });
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelEmitted.join("")).toBe("");
    expect(cancelRes.text).toBe("");
    expect(listBoardTasks(db)).toHaveLength(1);

    // 3. Date-only due receipt omits fake 23:59 clock time; scheduled+due both display when persisted.
    const enModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: "tool-call",
              toolCallId: "si-2",
              toolName: "submit_intake",
              input: JSON.stringify({
                shape: "single_card",
                archetype: "chore",
                items: [
                  {
                    archetype: "chore",
                    title: "Ship report",
                    area: "oss",
                    times: [
                      { role: "scheduled", date: "2027-01-02", time_window: "09:15" },
                      { role: "due", date: "2027-01-03" },
                    ],
                  },
                ],
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: makeUsage(),
            },
          ],
        }),
      }),
    });
    const enRes = await runNaturalLanguageCli(db, config, "Ship report", {
      now,
      isTTY: true,
      enableTerminalResults: true,
      writeMode: "smart",
      explicitRoute: "local",
      modelFactory: () => enModel,
    });
    const receipt = enRes.writeEffects.join("\n");
    expect(receipt).toContain("sched:2027-01-02 (Sat) 09:15");
    expect(receipt).toContain("due:2027-01-03 (Sun)");
    expect(receipt).not.toContain("23:59");
  } finally {
    db.close();
  }
});

function makeQueryLoopModel(
  inputs: ReadonlyArray<Record<string, unknown>>,
  opts: { onStep?: (step: number) => void; finalAnswer?: string; maxSteps?: number } = {},
) {
  let step = 0;
  let step3ToolCount = -1;
  const maxSteps = opts.maxSteps ?? 4;
  const model = new MockLanguageModelV4({
    doStream: async (call) => {
      step += 1;
      opts.onStep?.(step);
      const toolsAvailable = (call.tools ?? []).length;
      if (step === 3) step3ToolCount = toolsAvailable;
      if (toolsAvailable > 0 && step < maxSteps) {
        const input = inputs[Math.min(step - 1, inputs.length - 1)] ?? {};
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: `q-${step}`,
                toolName: "query_tasks",
                input: JSON.stringify(input),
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
            { type: "text-start", id: "sum" },
            { type: "text-delta", id: "sum", delta: opts.finalAnswer ?? "Done." },
            { type: "text-end", id: "sum" },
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
  return {
    model,
    getStep: () => step,
    getStep3ToolCount: () => step3ToolCount,
  };
}

test("query_tasks returns explicit sort and offset-aware global rank and filters has_due/has_scheduled", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date(2026, 11, 26, 9, 0, 0);
    const tUrgent = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Urgent both",
      priority: "urgent",
      scheduled_at: "2026-12-27T09:00:00.000Z",
      due_at: "2026-12-28T18:00:00.000Z",
    });
    const tHigh = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "High due only",
      priority: "high",
      due_at: "2026-12-29T18:00:00.000Z",
    });
    const tMed = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Med sched only",
      priority: "med",
      scheduled_at: "2026-12-30T09:00:00.000Z",
    });

    const { buildReadTools } = await import("../../src/ai/tools.ts");
    const tools = buildReadTools(db, config, now, workspaceScope(db, config, "oss", false), {
      enableTerminalResults: true,
    });
    const exec = tools.query_tasks?.execute as (inp: Record<string, unknown>) => Promise<{
      sort?: string;
      total: number;
      tasks: Array<{ seq_id: number; rank?: number }>;
    }>;

    const ranked = await exec({ area_key: "oss", sort: "priority", offset: 1, limit: 2 });
    expect(ranked.sort).toBe("priority");
    expect(ranked.tasks.map((t) => [t.seq_id, t.rank])).toEqual([
      [tHigh.seq_id, 2],
      [tMed.seq_id, 3],
    ]);

    const unranked = await exec({ area_key: "oss" });
    expect(unranked.sort).toBeUndefined();
    expect(unranked.tasks[0]?.rank).toBeUndefined();

    expect(
      (await exec({ area_key: "oss", has_due: true, has_scheduled: true })).tasks.map(
        (t) => t.seq_id,
      ),
    ).toEqual([tUrgent.seq_id]);
    expect(
      (await exec({ area_key: "oss", has_due: true, has_scheduled: false })).tasks.map(
        (t) => t.seq_id,
      ),
    ).toEqual([tHigh.seq_id]);
    expect(
      (await exec({ area_key: "oss", has_due: false, has_scheduled: true })).tasks.map(
        (t) => t.seq_id,
      ),
    ).toEqual([tMed.seq_id]);
  } finally {
    db.close();
  }
});

test("read-only ask converges consecutive identical query_tasks calls without caching or blocking retries/writes", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date(2026, 11, 26, 9, 0, 0);
    createNode(db, { area_key: "oss", node_type: "task", title: "Task A", priority: "urgent" });
    createNode(db, { area_key: "oss", node_type: "task", title: "Task B", priority: "high" });

    const cases: Array<{
      name: string;
      inputs: [Record<string, unknown>, Record<string, unknown>];
      readOnly: boolean;
      mutateOnStep2?: boolean;
      shouldConverge: boolean;
    }> = [
      {
        name: "identical with default offset/limit and different key order",
        inputs: [
          { area_key: "oss", sort: "priority" },
          { sort: "priority", offset: 0, limit: 25, include_deferred: false, area_key: "oss" },
        ],
        readOnly: true,
        shouldConverge: true,
      },
      {
        name: "different page offset",
        inputs: [
          { area_key: "oss", offset: 0 },
          { area_key: "oss", offset: 1 },
        ],
        readOnly: true,
        shouldConverge: false,
      },
      {
        name: "concurrent DB mutation changes returned facts",
        inputs: [{ area_key: "oss" }, { area_key: "oss" }],
        readOnly: true,
        mutateOnStep2: true,
        shouldConverge: false,
      },
      {
        name: "writable pre-check turn",
        inputs: [{ area_key: "oss" }, { area_key: "oss" }],
        readOnly: false,
        shouldConverge: false,
      },
      {
        name: "error retry",
        inputs: [{ project_ref: "@missing" }, { project_ref: "@missing" }],
        readOnly: true,
        shouldConverge: false,
      },
    ];

    for (const c of cases) {
      const h = makeQueryLoopModel(c.inputs, {
        onStep: (step) => {
          if (c.mutateOnStep2 && step === 2) {
            createNode(db, { area_key: "oss", node_type: "task", title: "Concurrent task" });
          }
        },
        finalAnswer: c.name,
      });
      const res = await runNaturalLanguageCli(db, config, c.name, {
        now,
        readOnly: c.readOnly,
        isTTY: true,
        explicitRoute: "local",
        modelFactory: () => h.model,
      });
      // Converged read-only duplicates stop at 3 total calls (tools stripped on step 3); all others keep tools and run to step 4.
      expect(h.getStep()).toBe(c.shouldConverge ? 3 : 4);
      expect(h.getStep3ToolCount() === 0).toBe(c.shouldConverge);
      expect(res.text).toBe(c.name);
    }
  } finally {
    db.close();
  }
});

test("query_tasks exposes terminal result contract on the field itself and supports one-query multi-field synthesis", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date(2026, 11, 26, 9, 0, 0);
    const project = createNode(db, {
      area_key: "oss",
      node_type: "project",
      title: "Alpha",
      slug: "alpha",
    });
    const task = createNode(db, {
      area_key: "oss",
      node_type: "task",
      parent_id: project.id,
      title: "Ship query docs",
      priority: "high",
    });
    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();
    const reply = `#${task.seq_id} Ship query docs (@alpha)`;
    const { model } = makeToolThenTextModel(
      "query_tasks",
      { area_key: "oss", sort: "priority" },
      reply,
    );

    const res = await runNaturalLanguageCli(
      db,
      config,
      "List #id, title, and project in oss by priority",
      {
        now,
        readOnly: true,
        enableTerminalResults: true,
        isTTY: true,
        explicitRoute: "local",
        modelFactory: () => model,
      },
    );

    expect(model.doStreamCalls.length).toBe(2);
    expect(res.text).toBe(reply);
    expect(totalChanges()).toBe(beforeChanges);

    const qt = model.doStreamCalls[0]?.tools?.find(
      (t) => t.type === "function" && t.name === "query_tasks",
    );
    const props =
      qt?.type === "function"
        ? (
            qt.inputSchema as {
              properties?: Record<string, { enum?: string[]; description?: string }>;
            }
          )?.properties
        : undefined;
    expect(props?.result?.enum).toEqual(["count", "ids", "id_time", "count_ids", "id_title"]);
    const fieldDesc = (name: string) => (props?.[name]?.description ?? "").toLowerCase();
    for (const token of [
      "count",
      "ids",
      "count_ids",
      "id_title",
      "id_time",
      "ends turn",
      "answer_fields",
    ]) {
      expect(fieldDesc("result")).toContain(token);
    }
    expect(fieldDesc("answer_fields")).toContain("unique");
    expect(fieldDesc("answer_fields")).toContain("time_field");
    expect(fieldDesc("answer_fields")).toContain("literal-search");
    expect(fieldDesc("sort")).toContain("ascending");
    expect(fieldDesc("sort")).toContain("newest");
    expect(fieldDesc("sort")).toContain("descending");
    expect(fieldDesc("precise_time_only")).toContain("explicit clock");

    const toolMsg = model.doStreamCalls[1]?.prompt.find((m) => m.role === "tool");
    const toolPart = toolMsg?.content.find((p) => p.type === "tool-result");
    expect(toolPart?.type === "tool-result" ? toolPart.output : undefined).toMatchObject({
      value: {
        total: 1,
        tasks: [
          {
            seq_id: task.seq_id,
            title: "Ship query docs",
            project: "@alpha",
          },
        ],
      },
    });
  } finally {
    db.close();
  }
});

test("count_ids and id_title return direct single-call output and reject mixing with writes", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date(2026, 11, 26, 9, 0, 0);
    const t1 = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Fix path /tmp/a.md\n#999 fake",
      privacy: "public",
    });
    const t2 = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "\u001b[32mGreen\u001b[0m task",
      privacy: "public",
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Secret",
      privacy: "private",
    });

    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();
    const baseOpts = {
      now,
      enableTerminalResults: true,
      explicitRoute: "cloud" as const,
      areaKey: "oss",
    };

    const countIdsModel = makeToolThenTextModel("query_tasks", {
      area_key: "oss",
      result: "count_ids",
      offset: 0,
      limit: 1,
    });
    const countIdsRes = await runNaturalLanguageCli(db, config, "oss 任务总数和第一个编号", {
      ...baseOpts,
      readOnly: true,
      modelFactory: () => countIdsModel.model,
    });
    expect(countIdsModel.model.doStreamCalls.length).toBe(1);
    expect(countIdsRes.text).toBe(`共 2 条\n#${t1.seq_id}`);

    const idTitleModel = makeToolThenTextModel("query_tasks", {
      area_key: "oss",
      result: "id_title",
    });
    const idTitleRes = await runNaturalLanguageCli(db, config, "List oss IDs and titles", {
      ...baseOpts,
      readOnly: true,
      modelFactory: () => idTitleModel.model,
    });
    expect(idTitleModel.model.doStreamCalls.length).toBe(1);
    expect(idTitleRes.text).toBe(
      `#${t1.seq_id} Fix path /tmp/a.md #999 fake\n#${t2.seq_id} Green task`,
    );

    const mixedModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: "tool-call",
              toolCallId: "q1",
              toolName: "query_tasks",
              input: JSON.stringify({ area_key: "oss", result: "count_ids" }),
            },
            {
              type: "tool-call",
              toolCallId: "w1",
              toolName: "propose_changes",
              input: JSON.stringify({
                create_tasks: [{ title: "Should not write", area_key: "oss" }],
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: makeUsage(),
            },
          ],
        }),
      }),
    });
    await expect(
      runNaturalLanguageCli(db, config, "Count oss and add a task", {
        ...baseOpts,
        isTTY: true,
        writeMode: "smart",
        modelFactory: () => mixedModel,
      }),
    ).rejects.toThrow(/combine|mix/i);
    expect(totalChanges()).toBe(beforeChanges);
  } finally {
    db.close();
  }
});

test("query_tasks self-corrects semantic plan errors and supports next_hours and exclude_status via SDK", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date("2026-12-31T10:00:00.000Z");
    const dueSoon = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Due soon",
      due_at: "2027-01-01T09:59:59.000Z",
      privacy: "public",
    });
    createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Waiting public",
      status: "waiting",
      privacy: "public",
    });
    createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Done public",
      status: "done",
      privacy: "public",
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Private due soon",
      due_at: "2027-01-01T08:00:00.000Z",
      privacy: "private",
    });

    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();

    let step = 0;
    const correctModel = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        const input =
          step === 1
            ? { area_key: "oss", time_field: "due", has_due: false, result: "count" }
            : {
                area_key: "oss",
                exclude_status: "waiting",
                unfinished_only: true,
                result: "count",
              };
        return stageToolStream(input, `q-${step}`, "query_tasks");
      },
    });
    const corrected = await runNaturalLanguageCli(
      db,
      config,
      "Remaining unfinished oss tasks excluding waiting",
      {
        now,
        readOnly: true,
        enableTerminalResults: true,
        explicitRoute: "cloud",
        areaKey: "oss",
        modelFactory: () => correctModel,
      },
    );
    expect(step).toBe(2);
    expect(corrected.text).toBe("1");
    expect(JSON.stringify(correctModel.doStreamCalls[1]?.prompt)).toContain("Conflicting filters");

    const qt = correctModel.doStreamCalls[0]?.tools?.find(
      (t) => t.type === "function" && t.name === "query_tasks",
    );
    const props =
      qt?.type === "function"
        ? (qt.inputSchema as { properties?: Record<string, { description?: string }> })?.properties
        : undefined;
    expect(props?.sort?.description?.toLowerCase()).toContain("due/scheduled: earliest first");
    expect(props?.sort?.description?.toLowerCase()).toContain(
      "priority_due: priority first, then due",
    );
    expect(props?.next_hours?.description).toContain("[now, now+N hours)");
    expect(props?.exclude_status).toBeDefined();
    expect(
      (props as Record<string, { description?: string }> | undefined)?.remaining_after?.description,
    ).toContain("unfinished_only=true");

    const hoursModel = makeToolThenTextModel("query_tasks", {
      time_field: "due",
      next_hours: 24,
      result: "ids",
    });
    const hoursRes = await runNaturalLanguageCli(db, config, "Public tasks due within 24h", {
      now,
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "cloud",
      areaKey: "oss",
      modelFactory: () => hoursModel.model,
    });
    expect(hoursModel.model.doStreamCalls.length).toBe(1);
    expect(hoursRes.text).toBe(`#${dueSoon.seq_id}`);
    expect(totalChanges()).toBe(beforeChanges);
  } finally {
    db.close();
  }
});

test("answer_fields enforces order-independent projections, id_status, remaining_after, and whole-turn read-only protection", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date("2026-12-31T10:00:00.000Z");
    const tProg = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Fix docs",
      status: "in_progress",
      privacy: "public",
    });
    const tWait = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Wait review",
      status: "waiting",
      privacy: "public",
    });
    createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Closed",
      status: "done",
      privacy: "public",
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Hidden private",
      status: "in_progress",
      privacy: "private",
    });

    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();
    const baseOpts = {
      now,
      enableTerminalResults: true,
      explicitRoute: "cloud" as const,
      areaKey: "oss",
    };

    // 1. answer_fields: ["status", "id"] produces localized id_status without exposing a 6th public result.
    const statusModel = makeToolThenTextModel("query_tasks", {
      area_key: "oss",
      unfinished_only: true,
      sort: "id",
      answer_fields: ["status", "id"],
    });
    const statusRes = await runNaturalLanguageCli(db, config, "列出开源未完成任务编号和状态", {
      ...baseOpts,
      readOnly: true,
      modelFactory: () => statusModel.model,
    });
    expect(statusModel.model.doStreamCalls.length).toBe(1);
    expect(statusRes.text).toBe(
      `#${tProg.seq_id} 进行中 (in_progress)\n#${tWait.seq_id} 等待中 (waiting)`,
    );
    const qtTools = statusModel.model.doStreamCalls[0]?.tools?.find(
      (t) => t.type === "function" && t.name === "query_tasks",
    );
    const qtProps =
      qtTools?.type === "function"
        ? (qtTools.inputSchema as { properties?: Record<string, { enum?: string[] }> })?.properties
        : undefined;
    expect(qtProps?.result?.enum).toEqual(["count", "ids", "id_time", "count_ids", "id_title"]);
    expect(qtProps?.answer_fields).toBeDefined();
    expect(qtProps?.sort?.enum).toContain("id");
    expect(qtProps?.remaining_after?.enum).toEqual(["waiting", "in_progress", "backlog"]);

    // 2. remaining_after + answer_fields: ["count"] stays scoped to public oss tasks.
    const remModel = makeToolThenTextModel("query_tasks", {
      area_key: "oss",
      remaining_after: "waiting",
      answer_fields: ["count"],
    });
    const remRes = await runNaturalLanguageCli(db, config, "Count oss after waiting finishes", {
      ...baseOpts,
      readOnly: true,
      modelFactory: () => remModel.model,
    });
    expect(remRes.text).toBe("1");

    // 3. Mismatch error -> retry stays read-only (no write tools on step 2) and yields full requested fields.
    let retryStep = 0;
    const retryModel = new MockLanguageModelV4({
      doStream: async () => {
        retryStep += 1;
        const input =
          retryStep === 1
            ? { area_key: "oss", answer_fields: ["id", "title"], result: "ids" }
            : { area_key: "oss", unfinished_only: true, answer_fields: ["title", "id"] };
        return stageToolStream(input, `r-${retryStep}`, "query_tasks");
      },
    });
    const retryRes = await runNaturalLanguageCli(db, config, "IDs and titles in oss", {
      ...baseOpts,
      isTTY: true,
      writeMode: "smart",
      modelFactory: () => retryModel,
    });
    expect(retryStep).toBe(2);
    expect(retryRes.text).toBe(`#${tProg.seq_id} Fix docs\n#${tWait.seq_id} Wait review`);
    const step2Names = (retryModel.doStreamCalls[1]?.tools ?? []).map((t) => t.name);
    expect(step2Names).not.toContain("propose_changes");
    expect(step2Names).not.toContain("submit_intake");
    expect(step2Names).not.toContain("ask_user");

    // 4. Invalid schema answer_fields: [] still locks step 2 read-only, and non-terminal combos synthesize read-only.
    let schemaStep = 0;
    const schemaModel = new MockLanguageModelV4({
      doStream: async () => {
        schemaStep += 1;
        if (schemaStep === 1) {
          return stageToolStream({ area_key: "oss", answer_fields: [] }, "bad-1", "query_tasks");
        }
        if (schemaStep === 2) {
          return stageToolStream(
            { area_key: "oss", answer_fields: ["title", "project"] },
            "ok-2",
            "query_tasks",
          );
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "s" },
              { type: "text-delta", id: "s", delta: "Fix docs" },
              { type: "text-end", id: "s" },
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
    const schemaRes = await runNaturalLanguageCli(db, config, "Titles and projects in oss", {
      ...baseOpts,
      isTTY: true,
      writeMode: "smart",
      modelFactory: () => schemaModel,
    });
    expect(schemaRes.text).toBe("Fix docs");
    expect((schemaModel.doStreamCalls[1]?.tools ?? []).map((t) => t.name)).not.toContain(
      "propose_changes",
    );
    expect((schemaModel.doStreamCalls[2]?.tools ?? []).map((t) => t.name)).not.toContain(
      "propose_changes",
    );

    // 5. Mixing non-terminal answer_fields with a write tool in the same step fails with zero writes.
    const mixModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: "tool-call",
              toolCallId: "af1",
              toolName: "query_tasks",
              input: JSON.stringify({ area_key: "oss", answer_fields: ["title", "project"] }),
            },
            {
              type: "tool-call",
              toolCallId: "w1",
              toolName: "propose_changes",
              input: JSON.stringify({ create_tasks: [{ title: "Blocked", area_key: "oss" }] }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: makeUsage(),
            },
          ],
        }),
      }),
    });
    await expect(
      runNaturalLanguageCli(db, config, "List and add", {
        ...baseOpts,
        isTTY: true,
        writeMode: "smart",
        modelFactory: () => mixModel,
      }),
    ).rejects.toThrow(/combine|mix/i);

    // 6. Non-terminal callers hide answer_fields from schema and reject it via strict validation.
    const nonTermModel = makeToolThenTextModel(
      "query_tasks",
      { area_key: "oss", answer_fields: ["id"] },
      "done",
    );
    const nonTermCheck = await runNaturalLanguageCli(db, config, "Internal check", {
      now,
      readOnly: true,
      enableTerminalResults: false,
      explicitRoute: "cloud",
      areaKey: "oss",
      modelFactory: () => nonTermModel.model,
    });
    expect(nonTermCheck.text).toBe("done");
    const ntTool = nonTermModel.model.doStreamCalls[0]?.tools?.find(
      (t) => t.type === "function" && t.name === "query_tasks",
    );
    const ntProps =
      ntTool?.type === "function"
        ? (ntTool.inputSchema as { properties?: Record<string, unknown> })?.properties
        : undefined;
    expect(ntProps?.answer_fields).toBeUndefined();
    expect(ntProps?.result).toBeUndefined();
    expect(JSON.stringify(nonTermModel.model.doStreamCalls[1]?.prompt)).toContain("answer_fields");
    expect(totalChanges()).toBe(beforeChanges);

    // 7. Empty search (miss) does not terminate and locks degradedTerminal so a later hit never drops project.
    const project = createNode(db, {
      area_key: "oss",
      node_type: "project",
      title: "Harbor",
      slug: "harbor",
      privacy: "public",
    });
    const a11yTask = createNode(db, {
      area_key: "oss",
      node_type: "task",
      parent_id: project.id,
      title: "A11y nav",
      due_at: new Date(2026, 11, 31, 23, 59, 59, 0).toISOString(),
      privacy: "public",
    });
    const afterSetupChanges = totalChanges();
    let degradeStep = 0;
    const degradeModel = new MockLanguageModelV4({
      doStream: async () => {
        degradeStep += 1;
        if (degradeStep === 1) {
          return stageToolStream(
            { area_key: "oss", search: "MissingEN", answer_fields: ["id", "title", "project"] },
            "d-1",
            "query_tasks",
          );
        }
        if (degradeStep === 2) {
          return stageToolStream(
            { area_key: "oss", search: "A11y", answer_fields: ["id", "title"] },
            "d-2",
            "query_tasks",
          );
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "fin" },
              { type: "text-delta", id: "fin", delta: "A11y nav @harbor" },
              { type: "text-end", id: "fin" },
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
    const degradeRes = await runNaturalLanguageCli(db, config, "Find A11y title and project", {
      ...baseOpts,
      readOnly: true,
      modelFactory: () => degradeModel,
    });
    expect(degradeStep).toBe(3);
    expect(degradeRes.text).toBe("A11y nav @harbor");

    // Direct unique literal-search hit ends in 1 call with complete formatted fields.
    const directHitModel = makeToolThenTextModel("query_tasks", {
      area_key: "oss",
      search: "A11y",
      answer_fields: ["id", "title", "project"],
    });
    const directHitRes = await runNaturalLanguageCli(db, config, "A11y 编号标题项目", {
      ...baseOpts,
      readOnly: true,
      modelFactory: () => directHitModel.model,
    });
    expect(directHitModel.model.doStreamCalls.length).toBe(1);
    expect(directHitRes.text).toBe(`#${a11yTask.seq_id} A11y nav (@harbor)`);

    const directTimeModel = makeToolThenTextModel("query_tasks", {
      area_key: "oss",
      search: "A11y",
      time_field: "due",
      answer_fields: ["id", "title", "time"],
    });
    const directTimeRes = await runNaturalLanguageCli(db, config, "A11y due", {
      ...baseOpts,
      readOnly: true,
      modelFactory: () => directTimeModel.model,
    });
    expect(directTimeModel.model.doStreamCalls.length).toBe(1);
    expect(directTimeRes.text).toBe(`#${a11yTask.seq_id} A11y nav 2026-12-31`);

    // 8. Schema-rejected query_tasks tool-error also clears pre-tool preamble from text and onTextDelta.
    const emitted: string[] = [];
    let bogusStep = 0;
    const bogusModel = new MockLanguageModelV4({
      doStream: async () => {
        bogusStep += 1;
        if (bogusStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "g" },
                { type: "text-delta", id: "g", delta: "Bogus matched #992." },
                { type: "text-end", id: "g" },
                {
                  type: "tool-call",
                  toolCallId: "b-1",
                  toolName: "query_tasks",
                  input: JSON.stringify({ area_key: "oss", answer_fields: [] }),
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
              { type: "text-start", id: "f" },
              { type: "text-delta", id: "f", delta: "Not enough evidence." },
              { type: "text-end", id: "f" },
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
    const bogusRes = await runNaturalLanguageCli(db, config, "Check bogus", {
      ...baseOpts,
      readOnly: true,
      onTextDelta: (d) => emitted.push(d),
      modelFactory: () => bogusModel,
    });
    expect(bogusRes.text).toBe("Not enough evidence.");
    expect(emitted.join("")).toBe("Not enough evidence.");
    expect(totalChanges()).toBe(afterSetupChanges);
  } finally {
    db.close();
  }
});

test("invalid explicit result locks the rest of the turn read-only while plain lookup stays writable", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig("smart");
    const now = new Date("2026-12-31T10:00:00.000Z");
    createNode(db, { area_key: "oss", node_type: "task", title: "Existing", privacy: "public" });
    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();

    for (const badResult of ["id_status", "summary", null, []] as const) {
      let step = 0;
      const model = new MockLanguageModelV4({
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return stageToolStream(
              { area_key: "oss", result: badResult },
              `br-${step}`,
              "query_tasks",
            );
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "ok" },
                { type: "text-delta", id: "ok", delta: "Read-only reply" },
                { type: "text-end", id: "ok" },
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
      const res = await runNaturalLanguageCli(db, config, "Check oss", {
        now,
        enableTerminalResults: true,
        isTTY: true,
        explicitRoute: "cloud",
        areaKey: "oss",
        writeMode: "smart",
        modelFactory: () => model,
      });
      expect(res.text).toBe("Read-only reply");
      const step2Tools = (model.doStreamCalls[1]?.tools ?? []).map((t) => t.name);
      expect(step2Tools).not.toContain("propose_changes");
      expect(step2Tools).not.toContain("submit_intake");
      expect(step2Tools).not.toContain("ask_user");
    }
    expect(totalChanges()).toBe(beforeChanges);

    // Plain query_tasks without result or answer_fields preserves write tools on the next step.
    const lookupModel = makeToolThenTextModel("query_tasks", { area_key: "oss" }, "Lookup done");
    await runNaturalLanguageCli(db, config, "Check before editing", {
      now,
      enableTerminalResults: true,
      isTTY: true,
      explicitRoute: "cloud",
      areaKey: "oss",
      writeMode: "smart",
      modelFactory: () => lookupModel.model,
    });
    expect((lookupModel.model.doStreamCalls[1]?.tools ?? []).map((t) => t.name)).toContain(
      "propose_changes",
    );
  } finally {
    db.close();
  }
});

test("ordered id+title+time without search exits in one SDK call while mismatched sort synthesizes", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date(2026, 11, 26, 9, 0, 0);
    const tLateUrgent = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Urgent late",
      priority: "urgent",
      due_at: new Date(2026, 11, 26, 23, 50, 0).toISOString(),
      privacy: "public",
    });
    const tEarlyMed = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Med early",
      priority: "med",
      due_at: new Date(2026, 11, 26, 15, 15, 0).toISOString(),
      privacy: "public",
    });
    const tDateOnly = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Date only",
      priority: "high",
      due_at: new Date(2026, 11, 26, 23, 59, 59, 0).toISOString(),
      privacy: "public",
    });
    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();

    const orderedModel = makeToolThenTextModel("query_tasks", {
      area_key: "oss",
      time_field: "due",
      sort: "due",
      answer_fields: ["time", "title", "id"],
    });
    const orderedRes = await runNaturalLanguageCli(db, config, "按截止时间列出编号标题和截止时间", {
      now,
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "cloud",
      areaKey: "oss",
      modelFactory: () => orderedModel.model,
    });
    expect(orderedModel.model.doStreamCalls.length).toBe(1);
    expect(orderedRes.text).toBe(
      [
        `#${tEarlyMed.seq_id} Med early 2026-12-26 15:15`,
        `#${tLateUrgent.seq_id} Urgent late 2026-12-26 23:50`,
        `#${tDateOnly.seq_id} Date only 2026-12-26`,
      ].join("\n"),
    );

    const qt = orderedModel.model.doStreamCalls[0]?.tools?.find(
      (t) => t.type === "function" && t.name === "query_tasks",
    );
    const props =
      qt?.type === "function"
        ? (qt.inputSchema as { properties?: Record<string, { description?: string }> })?.properties
        : undefined;
    expect(props?.sort?.description?.toLowerCase()).toContain("not due");
    expect(props?.sort?.description?.toLowerCase()).toContain(
      "priority_due: priority first, then due",
    );
    expect(props?.answer_fields?.description?.toLowerCase()).toContain("sort matches time_field");

    // Mismatched sort (priority_due != time_field "due") must NOT exit early.
    const synthModel = makeToolThenTextModel(
      "query_tasks",
      {
        area_key: "oss",
        time_field: "due",
        sort: "priority_due",
        answer_fields: ["id", "title", "time"],
      },
      "synthesized",
    );
    const synthRes = await runNaturalLanguageCli(db, config, "Priority then due list", {
      now,
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "cloud",
      areaKey: "oss",
      modelFactory: () => synthModel.model,
    });
    expect(synthModel.model.doStreamCalls.length).toBe(2);
    expect(synthRes.text).toBe("synthesized");
    expect(totalChanges()).toBe(beforeChanges);
  } finally {
    db.close();
  }
});

test("query_agenda/query_tasks descriptions distinguish mixed overview, status vs remaining_after retry, and relative vs absolute windows", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date("2026-12-26T10:51:18.045Z");
    const tSchedClock = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Scheduled noon",
      scheduled_at: new Date(2026, 11, 27, 12, 0, 0).toISOString(),
      privacy: "public",
    });
    const tSchedDay = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Scheduled day",
      scheduled_at: new Date(2026, 11, 27, 23, 59, 59, 0).toISOString(),
      privacy: "public",
    });
    const dueTailIso = "2026-12-27T10:51:05.000Z";
    const tDueTail = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Due only tail",
      status: "backlog",
      due_at: dueTailIso,
      privacy: "public",
    });
    createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Waiting task",
      status: "waiting",
      privacy: "public",
    });
    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();
    const baseOpts = {
      now,
      lang: "en" as const,
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "cloud" as const,
      areaKey: "oss",
    };

    // 1. status + remaining_after conflict explains both options clearly without guessing; retry succeeds read-only.
    const retryInputs = [
      {
        area_key: "oss",
        status: "waiting",
        remaining_after: "backlog",
        answer_fields: ["count"],
      },
      { area_key: "oss", remaining_after: "waiting", answer_fields: ["count"] },
    ];
    const retry = makeQueryLoopModel(retryInputs, { maxSteps: retryInputs.length + 1 });
    const retryRes = await runNaturalLanguageCli(db, config, "Remaining if waiting finishes", {
      ...baseOpts,
      modelFactory: () => retry.model,
    });
    expect(retry.getStep()).toBe(2);
    expect(retryRes.text).toBe("3");
    const errPrompt = JSON.stringify(retry.model.doStreamCalls[1]?.prompt);
    expect(errPrompt).toContain("omit remaining_after");
    expect(errPrompt).toContain("original status");

    const tools = retry.model.doStreamCalls[0]?.tools ?? [];
    const agendaTool = tools.find((t) => t.type === "function" && t.name === "query_agenda");
    const queryTool = tools.find((t) => t.type === "function" && t.name === "query_tasks");
    expect(agendaTool?.type === "function" ? agendaTool.description : "").toContain(
      "Mixed overview",
    );
    expect(queryTool?.type === "function" ? queryTool.description : "").toContain(
      "scheduled-only/due-only",
    );
    const agendaProps =
      agendaTool?.type === "function"
        ? (agendaTool.inputSchema as { properties?: Record<string, { description?: string }> })
            ?.properties
        : undefined;
    expect(agendaProps?.event_type?.description).toContain("omitting mixes all three");
    const qProps =
      queryTool?.type === "function"
        ? (queryTool.inputSchema as { properties?: Record<string, { description?: string }> })
            ?.properties
        : undefined;
    expect(qProps?.remaining_after?.description).toContain("original status");
    expect(qProps?.next_hours?.description).toContain("Exact relative");
    expect(qProps?.before?.description).toContain("exact local datetime");

    // 2. Scheduled-only query excludes due-only tasks and preserves clock-before-date-only order.
    const schedModel = makeToolThenTextModel("query_tasks", {
      area_key: "oss",
      time_field: "scheduled",
      sort: "scheduled",
      start: "2026-12-27",
      before: "2026-12-28",
      answer_fields: ["id", "title", "time"],
    });
    const schedRes = await runNaturalLanguageCli(db, config, "Scheduled Dec 27 only", {
      ...baseOpts,
      modelFactory: () => schedModel.model,
    });
    expect(schedModel.model.doStreamCalls.length).toBe(1);
    expect(schedRes.text).toBe(
      [
        `#${tSchedClock.seq_id} Scheduled noon 2026-12-27 12:00`,
        `#${tSchedDay.seq_id} Scheduled day 2026-12-27`,
      ].join("\n"),
    );

    // 3. Relative next_hours keeps final sub-minute tail while explicit absolute before stays unchanged.
    const dueWindowBase = {
      area_key: "oss",
      time_field: "due",
      sort: "due",
      answer_fields: ["id", "title", "time"],
    };
    const relModel = makeToolThenTextModel("query_tasks", {
      ...dueWindowBase,
      next_hours: 24,
    });
    const relRes = await runNaturalLanguageCli(db, config, "Due in next 24h", {
      ...baseOpts,
      modelFactory: () => relModel.model,
    });
    expect(relModel.model.doStreamCalls.length).toBe(1);
    expect(relRes.text).toBe(
      `#${tDueTail.seq_id} Due only tail ${formatQueryDisplayTime(dueTailIso)}`,
    );

    const absModel = makeToolThenTextModel("query_tasks", {
      ...dueWindowBase,
      start: "now",
      before: "2026-12-27T10:51:00.000Z",
    });
    const absRes = await runNaturalLanguageCli(db, config, "Due before rounded minute", {
      ...baseOpts,
      modelFactory: () => absModel.model,
    });
    expect(absModel.model.doStreamCalls.length).toBe(1);
    expect(absRes.text).toBe("No matching tasks.");
    expect(totalChanges()).toBe(beforeChanges);
  } finally {
    db.close();
  }
});

test("terminal status=X after successful remaining_after=X in the same scope degrades to read-only synthesis with labeled facts", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date("2026-12-26T10:00:00.000Z");
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Backlog A",
      status: "backlog",
      privacy: "private",
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Backlog B",
      status: "backlog",
      privacy: "private",
    });
    const tProg = createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Active card",
      status: "in_progress",
      privacy: "private",
    });
    const tWait = createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Waiting card",
      status: "waiting",
      privacy: "private",
    });
    createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "OSS backlog",
      status: "backlog",
      privacy: "public",
    });
    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();
    const baseOpts = {
      now,
      lang: "zh" as const,
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "local" as const,
    };

    // Reproduce 801: error -> remaining_after=backlog success -> same-scope status=backlog terminal attempt.
    const conflictInputs = [
      {
        area_key: "research",
        status: "backlog",
        remaining_after: "backlog",
        unfinished_only: true,
      },
      { area_key: "research", remaining_after: "backlog", unfinished_only: true },
      { area_key: "科研", status: "backlog", answer_fields: ["count", "id"] },
    ];
    const conflictAnswer = `剩余 2 张：#${tProg.seq_id}、#${tWait.seq_id}`;
    const conflict = makeQueryLoopModel(conflictInputs, {
      maxSteps: conflictInputs.length + 1,
      finalAnswer: conflictAnswer,
    });
    const conflictRes = await runNaturalLanguageCli(
      db,
      config,
      "科研区的待办（backlog）假如都清完，其他还没做完的有几张？",
      { ...baseOpts, modelFactory: () => conflict.model },
    );
    expect(conflict.getStep()).toBe(4);
    expect(conflictRes.text).toBe(conflictAnswer);
    const step4Prompt = JSON.stringify(conflict.model.doStreamCalls[3]?.prompt);
    expect(step4Prompt).toContain('"remaining_after":"backlog"');
    expect(step4Prompt).toContain('"status_filter":"backlog"');

    // Different scope (oss vs research) must NOT degrade a normal status=backlog terminal query.
    const diffInputs = [
      { area_key: "research", remaining_after: "backlog" },
      { area_key: "oss", status: "backlog", answer_fields: ["count"] },
    ];
    const diffScope = makeQueryLoopModel(diffInputs, { maxSteps: diffInputs.length + 1 });
    const diffRes = await runNaturalLanguageCli(db, config, "Check research then oss backlog", {
      ...baseOpts,
      modelFactory: () => diffScope.model,
    });
    expect(diffScope.getStep()).toBe(2);
    expect(diffRes.text).toBe("1");

    // Valid same-group remaining_after query after an error must still exit directly.
    const okRetryInputs = [
      { area_key: "research", status: "backlog", remaining_after: "backlog" },
      { area_key: "research", remaining_after: "backlog", answer_fields: ["count"] },
    ];
    const okRetry = makeQueryLoopModel(okRetryInputs, { maxSteps: okRetryInputs.length + 1 });
    const okRetryRes = await runNaturalLanguageCli(db, config, "Retry remaining count", {
      ...baseOpts,
      modelFactory: () => okRetry.model,
    });
    expect(okRetry.getStep()).toBe(2);
    expect(okRetryRes.text).toBe("2");
    expect(totalChanges()).toBe(beforeChanges);
  } finally {
    db.close();
  }
});

test("remaining_after=X followed by terminal status=X degrades across project ref aliases", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date("2026-12-26T10:00:00.000Z");
    const atlas = createNode(db, {
      area_key: "research",
      node_type: "project",
      title: "Atlas",
      slug: "atlas",
      privacy: "private",
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      parent_id: atlas.id,
      title: "Atlas backlog",
      status: "backlog",
      privacy: "private",
    });
    createNode(db, {
      area_key: "research",
      node_type: "task",
      parent_id: atlas.id,
      title: "Atlas waiting",
      status: "waiting",
      privacy: "private",
    });
    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();

    for (const altRef of ["atlas", `#${atlas.seq_id}`, atlas.id]) {
      const inputs = [
        { project_ref: "@atlas", remaining_after: "backlog" },
        { project_ref: altRef, status: "backlog", answer_fields: ["count"] },
      ];
      const alias = makeQueryLoopModel(inputs, {
        maxSteps: inputs.length + 1,
        finalAnswer: "USE_BOTH",
      });
      const aliasRes = await runNaturalLanguageCli(db, config, "Atlas remaining", {
        now,
        lang: "zh",
        readOnly: true,
        enableTerminalResults: true,
        explicitRoute: "local",
        modelFactory: () => alias.model,
      });
      expect(alias.getStep()).toBe(3);
      expect(aliasRes.text).toBe("USE_BOTH");
      const finalPrompt = JSON.stringify(alias.model.doStreamCalls[2]?.prompt);
      expect(finalPrompt).toContain('"remaining_after":"backlog"');
      expect(finalPrompt).toContain('"status_filter":"backlog"');
    }
    expect(totalChanges()).toBe(beforeChanges);
  } finally {
    db.close();
  }
});

test("snapshot Now header is lossless local ISO+offset and query_tasks emits search_hint and time_window only when applicable", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const now = new Date("2026-12-26T02:51:21.045Z");
    const pubScope = workspaceScope(db, config, "oss", true);
    const skeleton = buildWorkspaceContextSkeleton(db, config, now, pubScope);
    const firstLine = skeleton.split("\n")[0] ?? "";
    const nowMatch = /^Now: (\S+) \((Sun|Mon|Tue|Wed|Thu|Fri|Sat)\)$/.exec(firstLine);
    expect(nowMatch?.[1]).toBeTruthy();
    expect(parseQueryBound(nowMatch?.[1] ?? "", now, "start")).toBe(now.getTime());

    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Secret needle",
      privacy: "private",
    });
    const pubTask = createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "Public guide",
      due_at: new Date(now.getTime() + 24 * 3_600_000 - 1).toISOString(),
      privacy: "public",
    });

    const tools = buildReadTools(db, config, now, pubScope, { enableTerminalResults: true });
    const exec = tools.query_tasks?.execute as (inp: Record<string, unknown>) => Promise<{
      total: number;
      search_hint?: string;
      time_window?: {
        field: string;
        start: string | null;
        before: string | null;
        half_open: boolean;
      };
      tasks: Array<{ seq_id: number }>;
    }>;

    // Zero hit under restricted cloud scope emits non-echoing hint without leaking private task.
    const zeroHit = await exec({ search: "Secret needle" });
    expect(zeroHit.total).toBe(0);
    expect(zeroHit.search_hint).toContain("under these filters");
    expect(zeroHit.search_hint).not.toContain("Secret needle");
    expect(zeroHit.time_window).toBeUndefined();

    // Out-of-page, hit, and omitted/blank search must NOT emit search_hint.
    expect((await exec({ search: "Public", offset: 5 })).search_hint).toBeUndefined();
    expect((await exec({ search: "Public" })).search_hint).toBeUndefined();
    expect((await exec({ search: "   " })).search_hint).toBeUndefined();
    expect((await exec({})).search_hint).toBeUndefined();

    // Relative next_hours returns exact lossless bounds including the tail ms before +24h.
    const relWin = await exec({ time_field: "due", next_hours: 24 });
    expect(relWin.tasks.map((t) => t.seq_id)).toEqual([pubTask.seq_id]);
    expect(relWin.time_window?.field).toBe("due");
    expect(relWin.time_window?.half_open).toBe(true);
    expect(parseQueryBound(relWin.time_window?.start ?? "", now, "start")).toBe(now.getTime());
    expect(parseQueryBound(relWin.time_window?.before ?? "", now, "before")).toBe(
      now.getTime() + 24 * 3_600_000,
    );

    // Explicit rounded absolute before stays untouched.
    const absBeforeIso = "2026-12-27T02:51:00.000Z";
    const absWin = await exec({ time_field: "due", start: "now", before: absBeforeIso });
    expect(absWin.total).toBe(0);
    expect(parseQueryBound(absWin.time_window?.before ?? "", now, "before")).toBe(
      Date.parse(absBeforeIso),
    );

    // One-sided windows emit null for the omitted end; unbounded time_field omits time_window.
    const startOnly = await exec({ time_field: "due", start: "now" });
    expect(startOnly.time_window?.before).toBeNull();
    expect(parseQueryBound(startOnly.time_window?.start ?? "", now, "start")).toBe(now.getTime());
    const beforeOnly = await exec({ time_field: "due", before: absBeforeIso });
    expect(beforeOnly.time_window?.start).toBeNull();
    expect(parseQueryBound(beforeOnly.time_window?.before ?? "", now, "before")).toBe(
      Date.parse(absBeforeIso),
    );
    expect((await exec({ time_field: "due" })).time_window).toBeUndefined();
  } finally {
    db.close();
  }
});

test("zero-hit answer_fields search exposes search_hint on retry, stays read-only, and passes matched facts without hint", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig("smart");
    const now = new Date("2026-12-26T02:51:21.045Z");
    const proj = createNode(db, {
      area_key: "oss",
      node_type: "project",
      title: "Studio",
      slug: "studio",
      privacy: "public",
    });
    const target = createNode(db, {
      area_key: "oss",
      node_type: "task",
      parent_id: proj.id,
      title: "键位映射调整",
      privacy: "public",
    });
    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();

    const inputs = [
      { area_key: "oss", search: "keyboard layout", answer_fields: ["id", "title", "project"] },
      { area_key: "oss", search: "键位", answer_fields: ["id", "title", "project"] },
    ];
    const loop = makeQueryLoopModel(inputs, { maxSteps: inputs.length + 1 });
    await runNaturalLanguageCli(db, config, "Find the keyboard layout card and its project", {
      now,
      lang: "en",
      enableTerminalResults: true,
      isTTY: true,
      writeMode: "smart",
      explicitRoute: "cloud",
      areaKey: "oss",
      modelFactory: () => loop.model,
    });

    expect(loop.getStep()).toBe(3);
    const getLastToolValue = (stepIdx: number) => {
      const toolMsgs = (loop.model.doStreamCalls[stepIdx]?.prompt ?? []).filter(
        (m) => m.role === "tool",
      );
      const lastPart = toolMsgs.at(-1)?.content.find((p) => p.type === "tool-result");
      return lastPart?.type === "tool-result"
        ? (lastPart.output as { value?: Record<string, unknown> })?.value
        : undefined;
    };

    const step2ToolVal = getLastToolValue(1);
    expect(step2ToolVal?.total).toBe(0);
    expect(step2ToolVal?.search_hint).toContain("under these filters");
    expect(String(step2ToolVal?.search_hint)).not.toContain("keyboard layout");

    const step3ToolVal = getLastToolValue(2);
    expect(step3ToolVal?.search_hint).toBeUndefined();
    expect(step3ToolVal).toMatchObject({
      total: 1,
      tasks: [
        {
          seq_id: target.seq_id,
          title: "键位映射调整",
          project: "@studio",
        },
      ],
    });

    for (const stepIdx of [1, 2]) {
      const toolNames = (loop.model.doStreamCalls[stepIdx]?.tools ?? []).map((t) => t.name);
      expect(toolNames).not.toContain("propose_changes");
      expect(toolNames).not.toContain("submit_intake");
      expect(toolNames).not.toContain("ask_user");
    }
    expect(totalChanges()).toBe(beforeChanges);
  } finally {
    db.close();
  }
});

test("query_tasks rank_range preserves >25 rows up to 50, converges with offset/limit, and enforces strict read-only retry", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig("smart");
    const now = new Date("2026-12-26T02:51:21.045Z");
    const tasks = Array.from({ length: 35 }, (_, i) =>
      createNode(db, {
        area_key: "oss",
        node_type: "task",
        title: `Ranked ${i + 1}`,
        privacy: "public",
      }),
    );
    const totalChanges = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const beforeChanges = totalChanges();

    // >25 rows (1..30) must NOT be silently truncated at default 25.
    const tools = buildReadTools(db, config, now, workspaceScope(db, config, "oss", true), {
      enableTerminalResults: true,
    });
    const exec = tools.query_tasks?.execute as (inp: Record<string, unknown>) => Promise<{
      total: number;
      offset: number;
      next_offset: number | null;
      tasks: Array<{ rank?: number; seq_id: number }>;
    }>;
    const r30 = await exec({ area_key: "oss", sort: "id", rank_range: { first: 1, last: 30 } });
    expect(r30.total).toBe(35);
    expect(r30.offset).toBe(0);
    expect(r30.next_offset).toBe(30);
    expect(r30.tasks).toHaveLength(30);
    expect(r30.tasks[29]).toMatchObject({ rank: 30, seq_id: tasks[29]?.seq_id });

    // Equivalent rank_range and offset/limit converge in read-only mode (3 calls instead of 4).
    const sameInputs = [
      { area_key: "oss", sort: "id", rank_range: { first: 2, last: 5 } },
      { area_key: "oss", sort: "id", offset: 1, limit: 4 },
    ];
    const sameLoop = makeQueryLoopModel(sameInputs, { maxSteps: 4 });
    await runNaturalLanguageCli(db, config, "Ranks 2 to 5", {
      now,
      lang: "en",
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "cloud",
      areaKey: "oss",
      modelFactory: () => sameLoop.model,
    });
    expect(sameLoop.getStep()).toBe(3);
    expect(sameLoop.getStep3ToolCount()).toBe(0);

    // Distinct rank_range pages must NOT converge.
    const diffInputs = [
      { area_key: "oss", sort: "id", rank_range: { first: 1, last: 5 } },
      { area_key: "oss", sort: "id", rank_range: { first: 6, last: 10 } },
    ];
    const diffLoop = makeQueryLoopModel(diffInputs, { maxSteps: 4 });
    await runNaturalLanguageCli(db, config, "Pages 1 and 2", {
      now,
      lang: "en",
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "cloud",
      areaKey: "oss",
      modelFactory: () => diffLoop.model,
    });
    expect(diffLoop.getStep()).toBe(4);

    // Mixing rank_range with offset + answer_fields errors and locks retry read-only.
    const retryInputs = [
      {
        area_key: "oss",
        sort: "id",
        rank_range: { first: 2, last: 3 },
        offset: 1,
        answer_fields: ["id"],
      },
      { area_key: "oss", sort: "id", rank_range: { first: 2, last: 3 }, answer_fields: ["id"] },
    ];
    const retryLoop = makeQueryLoopModel(retryInputs, { maxSteps: 3 });
    const retryRes = await runNaturalLanguageCli(db, config, "IDs ranked 2 to 3", {
      now,
      lang: "en",
      enableTerminalResults: true,
      isTTY: true,
      writeMode: "smart",
      explicitRoute: "cloud",
      areaKey: "oss",
      modelFactory: () => retryLoop.model,
    });
    expect(retryLoop.getStep()).toBe(2);
    expect(retryRes.text).toBe(`#${tasks[1]?.seq_id}, #${tasks[2]?.seq_id}`);
    expect((retryLoop.model.doStreamCalls[1]?.tools ?? []).map((t) => t.name)).not.toContain(
      "propose_changes",
    );
    expect(totalChanges()).toBe(beforeChanges);
  } finally {
    db.close();
  }
});

test("terminal Q&A conservatively unwraps one outer <answer> wrapper and gates emission on empty/fake-receipt checks", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig("smart");
    const now = new Date("2026-12-26T02:51:21.045Z");
    const streamChunks = (chunks: string[]) =>
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "a" },
              ...chunks.map((delta) => ({ type: "text-delta" as const, id: "a", delta })),
              { type: "text-end", id: "a" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: makeUsage(),
              },
            ],
          }),
        }),
      });

    // Split <answer> and <think> tags unwrap cleanly with identical onTextDelta and text.
    const emitted: string[] = [];
    const wrapped = await runNaturalLanguageCli(db, config, "Say hi", {
      now,
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "local",
      onTextDelta: (d) => emitted.push(d),
      modelFactory: () =>
        streamChunks(["<th", "ink>draft</thi", "nk>\n<an", "swer>Hello ", "world</ans", "wer>"]),
    });
    expect(wrapped.text).toBe("Hello world");
    expect(emitted.join("")).toBe("Hello world");

    // Nested, embedded, code, quoted, multi-block, attr, and unclosed tags stay untouched.
    const preserveCases: Array<[string, string]> = [
      ["<answer><answer>inner</answer></answer>", "<answer><answer>inner</answer></answer>"],
      ["Here: <answer>ok</answer>", "Here: <answer>ok</answer>"],
      ["<answer>a</answer><answer>b</answer>", "<answer>a</answer><answer>b</answer>"],
      ["```xml\n<answer>demo</answer>\n```", "```xml\n<answer>demo</answer>\n```"],
      ["> <answer>quoted</answer>", "> <answer>quoted</answer>"],
      ['<answer attr="1">ok</answer>', '<answer attr="1">ok</answer>'],
      ["<answer>unclosed", "<answer>unclosed"],
    ];
    for (const [raw, want] of preserveCases) {
      const seen: string[] = [];
      const res = await runNaturalLanguageCli(db, config, "Check wrapper", {
        now,
        readOnly: true,
        enableTerminalResults: true,
        explicitRoute: "local",
        onTextDelta: (d) => seen.push(d),
        modelFactory: () => streamChunks([raw]),
      });
      expect(res.text).toBe(want);
      expect(seen.join("")).toBe(want);
    }

    // Verbatim <answer> literal from user prompt is preserved.
    const promptSeen: string[] = [];
    const promptLit = await runNaturalLanguageCli(
      db,
      config,
      "Echo <answer>data</answer> verbatim.",
      {
        now,
        readOnly: true,
        enableTerminalResults: true,
        explicitRoute: "local",
        onTextDelta: (d) => promptSeen.push(d),
        modelFactory: () => streamChunks(["<answer>data</answer>"]),
      },
    );
    expect(promptLit.text).toBe("<answer>data</answer>");
    expect(promptSeen.join("")).toBe("<answer>data</answer>");

    // Verbatim <answer> title visible in workspace snapshot is preserved without tool calls.
    createNode(db, {
      area_key: "oss",
      node_type: "task",
      title: "<answer>SnapTitle42</answer>",
      privacy: "public",
    });
    const snapSeen: string[] = [];
    const snapLit = await runNaturalLanguageCli(db, config, "What is that task title?", {
      now,
      readOnly: true,
      enableTerminalResults: true,
      explicitRoute: "local",
      onTextDelta: (d) => snapSeen.push(d),
      modelFactory: () => streamChunks(["<answer>SnapTitle42</answer>"]),
    });
    expect(snapLit.text).toBe("<answer>SnapTitle42</answer>");
    expect(snapSeen.join("")).toBe("<answer>SnapTitle42</answer>");

    // Empty wrapped answer throws with zero emitted deltas.
    const emptySeen: string[] = [];
    await expect(
      runNaturalLanguageCli(db, config, "Empty", {
        now,
        readOnly: true,
        enableTerminalResults: true,
        explicitRoute: "local",
        onTextDelta: (d) => emptySeen.push(d),
        modelFactory: () => streamChunks(["<answer>   </answer>"]),
      }),
    ).rejects.toThrow(/no answer/i);
    expect(emptySeen.join("")).toBe("");

    // Both plain and wrapped fake success claims throw BEFORE emitting any text delta.
    for (const body of [
      "I saved the task.",
      "<answer>I saved the task.</answer>",
      "已创建任务。",
      "<answer>好的，已记录「洗羽绒服」。</answer>",
    ]) {
      const fakeSeen: string[] = [];
      await expect(
        runNaturalLanguageCli(db, config, "洗羽绒服。", {
          now,
          readOnly: false,
          enableTerminalResults: true,
          isTTY: true,
          writeMode: "confirm",
          explicitRoute: "local",
          onTextDelta: (d) => fakeSeen.push(d),
          modelFactory: () => streamChunks([body]),
        }),
      ).rejects.toThrow(/no changes were applied/i);
      expect(fakeSeen.join("")).toBe("");
    }

    // Unbuffered callers (enableTerminalResults: false) stay untouched.
    const rawSeen: string[] = [];
    const rawRes = await runNaturalLanguageCli(db, config, "Unbuffered", {
      now,
      readOnly: true,
      enableTerminalResults: false,
      explicitRoute: "local",
      onTextDelta: (d) => rawSeen.push(d),
      modelFactory: () => streamChunks(["<answer>Raw</answer>"]),
    });
    expect(rawRes.text).toBe("<answer>Raw</answer>");
    expect(rawSeen.join("")).toBe("<answer>Raw</answer>");
  } finally {
    db.close();
  }
});

test("two-turn conference planning verifies dates read-only, preserves record across clarification, derives milestones, and rejects forged ids", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = ConfigSchema.parse({
      sync: {
        ccfddl_url: "https://ccfddl.invalid/allconf.yml",
        ai_conference_lookup: true,
        auto_sync_interval_hours: 24,
      },
      ai: {
        default_privacy: "private",
        default_private_profile: "local",
        cli_write_mode: "confirm",
        max_tool_steps: 4,
        profiles: {
          local: {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8080/v1",
            model: "local-test",
          },
        },
      },
    });
    const now = new Date("2026-12-26T10:00:00.000Z");
    const ccfYaml = `
- title: ISSTA
  description: ACM SIGSOFT International Symposium on Software Testing and Analysis
  sub: SE
  rank:
    ccf: A
  confs:
    - year: 2027
      id: issta27
      link: https://conf.researchr.org/home/issta-2027
      timeline:
        - abstract_deadline: '2027-01-08 23:59:59'
          deadline: '2027-01-11 23:59:59'
          rebuttal_deadline: '2027-03-25 23:59:59'
          decision_deadline: '2027-06-17 23:59:59'
      timezone: AoE
      date: September 7-10, 2027
      place: Singapore
`;

    let callIdx = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const idx = callIdx++;
        if (idx === 0) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "q1",
                  toolName: "query_conferences",
                  input: JSON.stringify({ query: "ISSTA 2027" }),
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
        if (idx === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "a1",
                  toolName: "ask_user",
                  input: JSON.stringify({
                    reason: "已查到 ISSTA 2027 截止节点",
                    questions: ["请补充你想拆分的交付物任务"],
                  }),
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
        if (idx === 2) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "bad-intake",
                  toolName: "submit_intake",
                  input: JSON.stringify({
                    shape: "tree",
                    archetype: "plan",
                    project: {
                      slug: "issta-2027",
                      title: "ISSTA 2027",
                      area: "research",
                      conference_id: "forged:issta27",
                    },
                    items: [{ archetype: "deliverable", title: "论文" }],
                  }),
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
              {
                type: "tool-call",
                toolCallId: "ok-intake",
                toolName: "submit_intake",
                input: JSON.stringify({
                  shape: "tree",
                  archetype: "plan",
                  project: {
                    slug: "issta-2027",
                    title: "ISSTA 2027",
                    area: "research",
                    conference_id: "ccfddl:issta27:main",
                  },
                  items: [
                    { archetype: "deliverable", title: "实验", kind: "exp" },
                    { archetype: "deliverable", title: "论文", kind: "paper" },
                    { archetype: "deliverable", title: "给导师的 slide", kind: "doc" },
                  ],
                }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: makeUsage(),
              },
            ],
          }),
        };
      },
    });

    let capturedPreview = "";
    const res = await runNaturalLanguageCli(db, config, "我在冲击 ISSTA 2027", {
      now,
      lang: "zh",
      isTTY: true,
      writeMode: "confirm",
      explicitRoute: "local",
      lookupFetchImpl: async () => new Response(ccfYaml, { status: 200 }),
      modelFactory: () => model,
      askUser: async () => ({
        action: "answer",
        text: "实验、论文，包括给导师的 slide；截至日期你应该查询 ISSTA 2027 的截止时间",
      }),
      reviewPlan: async (_plan, preview) => {
        capturedPreview = preview;
        return { action: "yes" };
      },
    });

    // Step 1 tool output pre-renders explicit local TZ + source TZ + distinct countdowns.
    const step2Prompt = JSON.stringify(model.doStreamCalls[1]?.prompt ?? []);
    expect(step2Prompt).toContain("原时区 AoE");
    expect(step2Prompt).toContain("abstract_countdown");
    expect(step2Prompt).toContain("full_paper_countdown");
    // Turn 2 system carries the verified conference block across clarification.
    const turn2System = JSON.stringify(model.doStreamCalls[2]?.prompt ?? []);
    expect(turn2System).toContain("ccfddl:issta27:main");
    expect(turn2System).toContain("原时区 AoE");
    // Forged conference_id returned an error before valid retry succeeded.
    const step4Prompt = JSON.stringify(model.doStreamCalls[3]?.prompt ?? []);
    expect(step4Prompt).toContain("not verified in this conversation");

    // Preview shows accurate local offset, source TZ, rebuttal="作者回复", and provenance.
    expect(capturedPreview).toContain("摘要");
    expect(capturedPreview).toContain("全文");
    expect(capturedPreview).toContain("作者回复");
    expect(capturedPreview).toContain("结果");
    expect(capturedPreview).toContain("原时区 AoE");
    expect(capturedPreview.match(/ccf-ddl/gi)).toHaveLength(1);
    expect(capturedPreview).toContain("https://conf.researchr.org/home/issta-2027");

    // Write receipt distinguishes each milestone phase.
    expect(res.writeEffects.some((e) => e.includes("(摘要)"))).toBe(true);
    expect(res.writeEffects.some((e) => e.includes("(全文)"))).toBe(true);
    expect(res.writeEffects.some((e) => e.includes("(作者回复)"))).toBe(true);
    expect(res.writeEffects.some((e) => e.includes("(结果)"))).toBe(true);

    // DB has 1 project, 3 tasks with NO copied deadline, 4 exact milestones, and ZERO catalog writes.
    const projects = db
      .query<{ id: string }, []>("SELECT id FROM nodes WHERE node_type = 'project'")
      .all();
    expect(projects).toHaveLength(1);
    const tasks = db
      .query<{ title: string; due_at: string | null }, []>(
        "SELECT title, due_at FROM nodes WHERE node_type = 'task'",
      )
      .all();
    expect(tasks.map((t) => t.title).sort()).toEqual(["实验", "给导师的 slide", "论文"]);
    expect(tasks.every((t) => t.due_at === null)).toBe(true);
    const msRows = db
      .query<Pick<MilestoneRecord, "phase" | "deadline_at" | "timezone">, []>(
        "SELECT phase, deadline_at, timezone FROM milestones ORDER BY deadline_at ASC",
      )
      .all();
    expect(msRows).toEqual([
      { phase: "abstract", deadline_at: "2027-01-09T11:59:59.000Z", timezone: "AoE" },
      { phase: "full", deadline_at: "2027-01-12T11:59:59.000Z", timezone: "AoE" },
      { phase: "rebuttal", deadline_at: "2027-03-26T11:59:59.000Z", timezone: "AoE" },
      { phase: "decision", deadline_at: "2027-06-18T11:59:59.000Z", timezone: "AoE" },
    ]);
    const receipts = res.effectEntries?.flatMap((entry) => {
      if (entry.kind !== "milestone") return [];
      const { phase, deadline_at, timezone } = entry.milestone;
      return [{ phase, deadline_at, timezone }];
    });
    expect(receipts).toEqual(msRows);
    expect(db.query("SELECT COUNT(*) AS n FROM conference_catalog").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

test("unique verified conference suppresses ask_user preamble and replaces reason with program summary", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = ConfigSchema.parse({
      sync: {
        ccfddl_url: "https://ccfddl.invalid/allconf.yml",
        ai_conference_lookup: true,
        auto_sync_interval_hours: 24,
      },
      ai: {
        default_privacy: "private",
        default_private_profile: "local",
        cli_write_mode: "confirm",
        max_tool_steps: 4,
        profiles: {
          local: {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8080/v1",
            model: "local-test",
          },
        },
      },
    });
    const now = new Date("2026-12-26T10:00:00.000Z");
    const ccfYaml = `
- title: ISSTA
  description: ACM SIGSOFT International Symposium on Software Testing and Analysis
  sub: SE
  rank:
    ccf: A
  confs:
    - year: 2027
      id: issta27
      link: https://conf.researchr.org/home/issta-2027
      timeline:
        - abstract_deadline: '2027-01-08 23:59:59'
          deadline: '2027-01-11 23:59:59'
          rebuttal_deadline: '2027-03-25 23:59:59'
          decision_deadline: '2027-06-17 23:59:59'
      timezone: AoE
      date: September 7-10, 2027
      place: Singapore
`;

    // Case 1: Unique verified conference replaces forged preamble & reason while keeping questions.
    let step = 0;
    const emitted: string[] = [];
    const askedReqs: ClarificationRequest[] = [];
    const res = await runNaturalLanguageCli(db, config, "我在冲击 ISSTA 2027", {
      now,
      lang: "zh",
      enableTerminalResults: true,
      isTTY: true,
      writeMode: "confirm",
      explicitRoute: "local",
      lookupFetchImpl: async () => new Response(ccfYaml, { status: 200 }),
      onTextDelta: (d) => emitted.push(d),
      modelFactory: () =>
        new MockLanguageModelV4({
          doStream: async () => {
            const idx = step++;
            if (idx === 0) {
              return {
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: "tool-call",
                      toolCallId: "qc",
                      toolName: "query_conferences",
                      input: JSON.stringify({ query: "ISSTA 2027" }),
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
                  { type: "text-start", id: "t1" },
                  {
                    type: "text-delta",
                    id: "t1",
                    delta: "模型错算：2027-01-12 19:59 AoE（多加一天），来源官网",
                  },
                  { type: "text-end", id: "t1" },
                  {
                    type: "tool-call",
                    toolCallId: "au",
                    toolName: "ask_user",
                    input: JSON.stringify({
                      reason: "错误的模型 reason：19:59 AoE",
                      questions: ["请补充你的交付物任务"],
                    }),
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage: makeUsage(),
                  },
                ],
              }),
            };
          },
        }),
      askUser: async (req) => {
        askedReqs.push(req);
        return { action: "cancel" };
      },
    });
    expect(res.cancelled).toBe(true);
    expect(emitted.join("")).toBe("");
    const askedReq = askedReqs[0];
    expect(askedReq?.conference?.id).toBe("ccfddl:issta27:main");
    expect(askedReq?.conference?.deadline_at).toBe("2027-01-12T11:59:59.000Z");
    expect(askedReq?.reason).toContain("ISSTA 2027 · CCF-DDL");
    expect(askedReq?.reason).toContain("原时区 AoE 2027-01-11 23:59:59");
    expect(askedReq?.reason).toContain("作者回复");
    expect(askedReq?.reason).not.toContain("19:59 AoE");
    expect(askedReq?.reason).not.toContain("来源官网");
    expect(askedReq?.questions).toEqual(["请补充你的交付物任务"]);

    // Case 2: Mixed read tool (query_tasks + query_conferences) preserves model preamble/reason.
    let mixedStep = 0;
    const mixedEmitted: string[] = [];
    const mixedReqs: ClarificationRequest[] = [];
    await runNaturalLanguageCli(db, config, "查任务和 ISSTA 2027", {
      now,
      lang: "zh",
      enableTerminalResults: true,
      isTTY: true,
      writeMode: "confirm",
      explicitRoute: "local",
      lookupFetchImpl: async () => new Response(ccfYaml, { status: 200 }),
      onTextDelta: (d) => mixedEmitted.push(d),
      modelFactory: () =>
        new MockLanguageModelV4({
          doStream: async () => {
            const idx = mixedStep++;
            if (idx === 0) {
              return {
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: "tool-call",
                      toolCallId: "qt",
                      toolName: "query_tasks",
                      input: JSON.stringify({ area_key: "research" }),
                    },
                    {
                      type: "tool-call",
                      toolCallId: "qc2",
                      toolName: "query_conferences",
                      input: JSON.stringify({ query: "ISSTA 2027" }),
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
                  { type: "text-delta", id: "t2", delta: "混合读取前言" },
                  { type: "text-end", id: "t2" },
                  {
                    type: "tool-call",
                    toolCallId: "au2",
                    toolName: "ask_user",
                    input: JSON.stringify({
                      reason: "原始 reason",
                      questions: ["要新建哪些任务？"],
                    }),
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage: makeUsage(),
                  },
                ],
              }),
            };
          },
        }),
      askUser: async (req) => {
        mixedReqs.push(req);
        return { action: "cancel" };
      },
    });
    expect(mixedEmitted.join("")).toBe("混合读取前言");
    expect(mixedReqs[0]?.conference).toBeUndefined();
    expect(mixedReqs[0]?.reason).toBeNull();
    expect(mixedReqs[0]?.questions).toEqual(["要新建哪些任务？"]);
  } finally {
    db.close();
  }
});
