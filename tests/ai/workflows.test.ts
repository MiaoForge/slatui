import { describe, expect, test } from "bun:test";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import {
  runChecklistSplit,
  runDailyTriage,
  runIngest,
  runNaturalLanguageCli,
  runReportPolish,
} from "../../src/ai/workflows.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { listInboxDrafts } from "../../src/core/repos/inbox.ts";
import { createNode, listBoardTasks, undoLastActivity } from "../../src/core/repos/nodes.ts";
import { buildReport } from "../../src/core/services/report.ts";

function makeConfig() {
  return ConfigSchema.parse({
    ai: {
      default_privacy: "private",
      default_private_profile: "local_qwen",
      default_cloud_profile: "cloud_fast",
      cli_write_mode: "smart",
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

describe("AI workflows", () => {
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
      expect(seenToolNames.some((n) => n.startsWith("propose_"))).toBe(false);
    } finally {
      db.close();
    }
  });

  test("smart mode auto-commits small TTY task write and supports undo; non-TTY saves to inbox", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();

    const makeToolModel = () => {
      let step = 0;
      return new MockLanguageModelV4({
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: "tool-call",
                    toolCallId: "tc-1",
                    toolName: "propose_create_tasks",
                    input: JSON.stringify({
                      tasks: [{ title: "Run ablation", area_key: "research", kind: "exp" }],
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
                { type: "text-start", id: "t2" },
                { type: "text-delta", id: "t2", delta: "Done." },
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
    };

    try {
      const ttyRes = await runNaturalLanguageCli(db, config, "add ablation task", {
        writeMode: "smart",
        isTTY: true,
        modelFactory: () => makeToolModel(),
      });
      expect(ttyRes.writeEffects.length).toBe(1);
      expect(listBoardTasks(db)).toHaveLength(1);

      const undone = undoLastActivity(db);
      expect(undone?.action).toBe("create");
      expect(listBoardTasks(db)).toHaveLength(0);

      await runNaturalLanguageCli(db, config, "add ablation task", {
        writeMode: "smart",
        isTTY: false,
        modelFactory: () => makeToolModel(),
      });
      expect(listBoardTasks(db)).toHaveLength(0);
      const drafts = listInboxDrafts(db, { status: "pending" });
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.parse_state).toBe("parsed");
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
      const first = await runDailyTriage(db, config, { now, modelFactory: () => model });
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
              tasks: [
                {
                  title: "Check ablations",
                  area_key: "research",
                },
              ],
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

  test("smart mode cumulative writes across multiple tool steps trigger confirm at >= 3", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    const config = makeConfig();
    const confirmPrompts: string[] = [];
    let step = 0;

    const multiStepModel = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "tc-1",
                  toolName: "propose_create_tasks",
                  input: JSON.stringify({
                    tasks: [
                      { title: "Task A", area_key: "research" },
                      { title: "Task B", area_key: "research" },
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
        }
        if (step === 2) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "tc-2",
                  toolName: "propose_create_tasks",
                  input: JSON.stringify({
                    tasks: [
                      { title: "Task C", area_key: "research" },
                      { title: "Task D", area_key: "research" },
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
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t3" },
              { type: "text-delta", id: "t3", delta: "Finished." },
              { type: "text-end", id: "t3" },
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
      await runNaturalLanguageCli(db, config, "add 4 tasks in 2 batches", {
        writeMode: "smart",
        isTTY: true,
        confirmWrite: async (summary) => {
          confirmPrompts.push(summary);
          return "inbox";
        },
        modelFactory: () => multiStepModel,
      });

      expect(confirmPrompts).toHaveLength(1);
      expect(confirmPrompts[0]).toContain("Task C");
      expect(listBoardTasks(db)).toHaveLength(2);
      expect(listInboxDrafts(db, { status: "pending" })).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
