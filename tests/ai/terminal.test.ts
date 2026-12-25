import { expect, test } from "bun:test";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { buildStagingTool, formatPreviewTime } from "../../src/ai/tools.ts";
import { runNaturalLanguageCli } from "../../src/ai/workflows.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { addChecklistItem } from "../../src/core/repos/checklists.ts";
import { acceptInboxDraft, listInboxDrafts } from "../../src/core/repos/inbox.ts";
import { createNode, listBoardTasks } from "../../src/core/repos/nodes.ts";

const config = ConfigSchema.parse({
  ai: {
    default_cloud_profile: "fixture",
    profiles: { fixture: { model: "fixture", trust: "cloud" } },
  },
});
const now = new Date("2026-12-26T01:00:00Z");
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
};

function turn(calls: [string, unknown][], answer: string | Error = "OK") {
  let i = 0;
  const results: unknown[] = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      if (i++ === 0 && calls.length) {
        return {
          stream: simulateReadableStream({
            chunks: [
              ...calls.map(([toolName, input], j) => ({
                type: "tool-call" as const,
                toolCallId: `call-${j}`,
                toolName,
                input: JSON.stringify(input),
              })),
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
            ],
          }),
        };
      }
      for (const message of prompt) {
        if (message.role !== "tool") continue;
        for (const part of message.content) {
          if (part.type === "tool-result" && "value" in part.output)
            results.push(part.output.value);
        }
      }
      if (answer instanceof Error) throw answer;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "reply" },
            { type: "text-delta", id: "reply", delta: answer },
            { type: "text-end", id: "reply" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
          ],
        }),
      };
    },
  });
  const opts = { now, isTTY: true, explicitRoute: "cloud" as const, modelFactory: () => model };
  return { model, results, opts };
}

test("the last tool step gets a final answer without another round of tools", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const one = { ...config, ai: { ...config.ai, max_tool_steps: 1 } };
    const { model, opts } = turn([["query_tasks", {}]], "Which meeting?");
    const result = await runNaturalLanguageCli(db, one, "Two meetings conflict", opts);
    expect(result.text).toBe("Which meeting?");
    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[1]?.tools ?? []).toHaveLength(0);
    expect(model.doStreamCalls[1]?.prompt.at(-1)?.role).toBe("user");
  } finally {
    db.close();
  }
});

test("provider errors surface and staged plans never commit partial writes mid-stream", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const failed = turn([], new Error("Provider unavailable"));
    await expect(runNaturalLanguageCli(db, config, "Any news?", turn([], "").opts)).rejects.toThrow(
      "no answer",
    );
    await expect(runNaturalLanguageCli(db, config, "What's next?", failed.opts)).rejects.toThrow(
      "Provider unavailable",
    );
    const midTurnFail = turn([["query_tasks", {}]], new Error("Connection lost"));
    await expect(runNaturalLanguageCli(db, config, "Review PR", midTurnFail.opts)).rejects.toThrow(
      "Connection lost",
    );
    const streamErrorAfterStage = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: "tool-call" as const,
              toolCallId: "call-0",
              toolName: "propose_changes",
              input: JSON.stringify({ create_tasks: [{ area_key: "oss", title: "Review PR" }] }),
            },
            { type: "error" as const, error: new Error("Connection lost") },
          ],
        }),
      }),
    });
    await expect(
      runNaturalLanguageCli(db, config, "Review PR", {
        now,
        isTTY: true,
        writeMode: "smart",
        explicitRoute: "cloud",
        modelFactory: () => streamErrorAfterStage,
      }),
    ).rejects.toThrow("Connection lost");
    // Atomic staged plans never commit partial rows when streaming fails mid-turn.
    expect(listBoardTasks(db)).toHaveLength(0);
  } finally {
    db.close();
  }
});

test("an Inbox review tomorrow preserves today's original schedule and deadline", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const task = { area_key: "oss", title: "Release meeting", scheduled_at: "2h", due_at: "3h" };
    const { opts } = turn([["propose_changes", { create_tasks: [task] }]]);
    await runNaturalLanguageCli(db, config, "Meeting in two hours", { ...opts, isTTY: false });
    const draft = listInboxDrafts(db)[0];
    if (!draft) throw new Error("Expected a pending proposal");
    const result = acceptInboxDraft(db, draft.id, config, { now: new Date("2026-12-27T01:00Z") });
    expect(result.tasks[0]).toMatchObject({
      scheduled_at: "2026-12-26T03:00:00.000Z",
      due_at: "2026-12-26T04:00:00.000Z",
    });
  } finally {
    db.close();
  }
});

test("day-only suggestions keep the date in notes without a late-night appointment", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const item = {
      title: "Pottery",
      area_key: "oss",
      scheduled_at: "2026-12-27",
      notes: "Afternoon, time TBD",
      due_at: "2026-12-28",
    };
    for (const isTTY of [true, false]) {
      const { opts } = turn([["propose_changes", { create_tasks: [item] }]]);
      await runNaturalLanguageCli(db, config, "Pottery tomorrow afternoon", {
        ...opts,
        isTTY,
        reviewPlan: async () => ({ action: "yes" }),
      });
      const draft = listInboxDrafts(db)[0];
      const card = isTTY
        ? listBoardTasks(db)[0]
        : draft &&
          acceptInboxDraft(db, draft.id, config, { now: new Date("2026-12-29T01:00Z") }).tasks[0];
      expect(card?.scheduled_at).toBeNull();
      expect(card?.notes).toContain("2026-12-27");
      expect(card?.notes).toContain("Afternoon, time TBD");
      expect(card?.due_at).toBe(new Date(2026, 11, 28, 23, 59, 59).toISOString());
    }
  } finally {
    db.close();
  }
});

test("a recurring task without a start time does not promise a scheduled reminder", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const task = { title: "Water plants", area_key: "oss", recurrence: "weekly", notes: "Fridays" };
    const tools = buildStagingTool(db, config, { now, onStagePlan: () => {} });
    const exec = (
      tools.propose_changes as unknown as {
        execute: (input: unknown) => Promise<{ status: string; warnings?: string[] }>;
      }
    ).execute;
    const toolResult = await exec({ create_tasks: [task] });
    expect(JSON.stringify(toolResult)).toContain("no scheduled reminder");
    const { opts } = turn([["propose_changes", { create_tasks: [task] }]]);
    const result = await runNaturalLanguageCli(db, config, "Water plants on Fridays", {
      ...opts,
      reviewPlan: async () => ({ action: "yes" }),
    });
    expect(result.writeEffects.join(" ")).toContain("no scheduled reminder");
    expect(listBoardTasks(db)[0]).toMatchObject({ scheduled_at: null, recurrence: "weekly" });
  } finally {
    db.close();
  }
});

test("invalid times never silently turn a batch into unscheduled tasks", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const tasks = [
      { title: "Draft", area_key: "oss" },
      { title: "Release", area_key: "oss", due_at: "2027-02-30" },
    ];
    const { opts, results } = turn([["propose_changes", { create_tasks: tasks }]]);
    await runNaturalLanguageCli(db, config, "Draft and release", opts);
    expect(listBoardTasks(db)).toHaveLength(0);
    expect(JSON.stringify(results)).toContain("2027-02-30");
  } finally {
    db.close();
  }
});

test("smart mode asks before overwriting a card inferred from a vague instruction", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    createNode(db, {
      title: "Send resume",
      area_key: "oss",
      node_type: "task",
      privacy: "public",
      due_at: "2026-12-26T12:00:00Z",
    });
    const calls: [string, unknown][] = [
      ["propose_changes", { update_tasks: [{ ref: "#1", due_at: "2026-12-27T02:00:00Z" }] }],
    ];
    const prompts: string[] = [];
    const reviewPlan = async (_plan: unknown, summary: string) => {
      prompts.push(summary);
      return { action: "no" as const };
    };
    const refused = await runNaturalLanguageCli(db, config, "Send it to him tomorrow at ten", {
      ...turn(calls).opts,
      reviewPlan,
    });
    expect(prompts[0]).toContain("#1");
    expect(refused.writeEffects).toEqual([]);
    expect(listBoardTasks(db)[0]?.due_at).toBe("2026-12-26T12:00:00Z");
    await runNaturalLanguageCli(db, config, "把#1推迟到明天上午十点", {
      ...turn(calls).opts,
      reviewPlan,
    });
    expect(prompts).toHaveLength(2);
    expect(listBoardTasks(db)[0]?.due_at).toBe("2026-12-26T12:00:00Z");
    const dateOnly = turn([
      [
        "propose_changes",
        { update_tasks: [{ ref: "#1", scheduled_at: "tomorrow", priority: "low" }] },
      ],
    ]);
    await runNaturalLanguageCli(db, config, "明天改#1的预约", dateOnly.opts);
    expect(JSON.stringify(dateOnly.results)).toContain("Specify a time");
    expect(listBoardTasks(db)[0]).toMatchObject({ scheduled_at: null, priority: "med" });
  } finally {
    db.close();
  }
});

test("parallel task proposals cannot bypass the smart confirmation threshold", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const parallelCalls: [string, unknown][] = ["One", "Two", "Three"].map((title) => [
      "propose_changes",
      { create_tasks: [{ title, area_key: "oss" }] },
    ]);
    const prompts: string[] = [];
    await runNaturalLanguageCli(db, config, "Create three tasks", {
      ...turn(parallelCalls).opts,
      writeMode: "smart",
      reviewPlan: async (_plan, s) => {
        prompts.push(s);
        return { action: "no" };
      },
    });
    expect(prompts).toHaveLength(1);
    expect(listBoardTasks(db)).toHaveLength(0);
  } finally {
    db.close();
  }
});

test("Chinese text adjacent to a private reference is refused before sending a prompt", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    createNode(db, {
      node_type: "project",
      area_key: "oss",
      title: "Hidden project",
      slug: "secret",
      privacy: "private",
    });
    const { model, opts } = turn([]);
    for (const text of ["帮我把@secret的稿件放进去", "请看一下（#1）的进度"]) {
      await expect(runNaturalLanguageCli(db, config, text, opts)).rejects.toThrow(
        "Scope unavailable",
      );
    }
    expect(model.doStreamCalls).toHaveLength(0);
  } finally {
    db.close();
  }
});

test("cloud queries filter, order and paginate before returning visible cards", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    for (let i = 0; i < 55; i++) {
      const item = createNode(db, {
        title: `Card ${i}`,
        node_type: "task",
        area_key: "oss",
        privacy: i === 52 ? "private" : "public",
        priority: i >= 51 ? "high" : "low",
        scheduled_at: i === 54 ? "2026-12-26T02:00:00Z" : null,
        due_at: i === 54 ? "2026-12-26T03:00:00Z" : null,
        recurrence: i === 54 ? "weekly" : null,
      });
      if (i === 54) addChecklistItem(db, item.id, "Clean PDF metadata");
    }
    const { opts, results } = turn([
      ["query_tasks", { priority: "high", sort: "newest", offset: 1, limit: 1 }],
      ["query_tasks", { search: "PDF" }],
      ["query_agenda", { days: 1 }],
      ["get_workspace_overview", {}],
    ]);
    await runNaturalLanguageCli(db, config, "Find the matching cards", { ...opts, readOnly: true });
    expect(results[0]).toMatchObject({ total: 3, tasks: [{ title: "Card 53" }], next_offset: 2 });
    expect(results[1]).toMatchObject({
      total: 1,
      tasks: [
        {
          title: "Card 54",
          recurrence: "weekly",
          scheduled_at: formatPreviewTime("2026-12-26T02:00:00Z"),
        },
      ],
    });
    expect(results[2]).toMatchObject({
      items: [{ event_type: "scheduled" }, { event_type: "due" }],
    });
    expect(results[3]).toMatchObject({ total: 54, area_counts: { oss: 54 } });
    expect(JSON.stringify(results)).not.toContain("Card 52");
  } finally {
    db.close();
  }
});

test("query_agenda uses half-open local calendar days [today 00:00, day N+1 00:00)", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const morning = new Date(2026, 11, 26, 6, 0, 0);
    const addTask = (title: string, fields: Partial<Parameters<typeof createNode>[1]>) =>
      createNode(db, {
        title,
        node_type: "task",
        area_key: "oss",
        privacy: "public",
        ...fields,
      });

    addTask("Last year schedule", { scheduled_at: new Date(2025, 11, 26, 9, 0, 0).toISOString() });
    addTask("Yesterday late", { due_at: new Date(2026, 11, 25, 23, 59, 59).toISOString() });
    addTask("Earlier today", { scheduled_at: new Date(2026, 11, 26, 1, 0, 0).toISOString() });
    addTask("Past defer today", { defer_until: new Date(2026, 11, 26, 1, 0, 0).toISOString() });
    addTask("Day 6 evening", { scheduled_at: new Date(2027, 0, 1, 23, 59, 59).toISOString() });
    addTask("Day 6 defer", { defer_until: new Date(2027, 0, 1, 23, 0, 0).toISOString() });
    addTask("Day 7 midnight", { scheduled_at: new Date(2027, 0, 2, 0, 0, 0).toISOString() });

    const { opts, results } = turn([["query_agenda", { days: 6 }]]);
    await runNaturalLanguageCli(db, config, "Show agenda through Jan 1", {
      ...opts,
      now: morning,
      readOnly: true,
    });
    const titles = (results[0] as { items: Array<{ title: string }> }).items.map((it) => it.title);
    expect(titles).toEqual(["Earlier today", "Day 6 defer", "Day 6 evening"]);

    // Verify calendar-day end boundary across DST spring-forward when run in America/New_York.
    const dstDb = openDatabase({ dbPath: ":memory:" });
    try {
      const dstMorning = new Date(2026, 2, 8, 6, 0, 0);
      createNode(dstDb, {
        title: "DST end-of-day",
        node_type: "task",
        area_key: "oss",
        privacy: "public",
        scheduled_at: new Date(2026, 2, 9, 23, 59, 59).toISOString(),
      });
      createNode(dstDb, {
        title: "DST excluded midnight",
        node_type: "task",
        area_key: "oss",
        privacy: "public",
        scheduled_at: new Date(2026, 2, 10, 0, 0, 0).toISOString(),
      });
      const dstTurn = turn([["query_agenda", { days: 1 }]]);
      await runNaturalLanguageCli(dstDb, config, "Show next-day agenda", {
        ...dstTurn.opts,
        now: dstMorning,
        readOnly: true,
      });
      const dstTitles = (dstTurn.results[0] as { items: Array<{ title: string }> }).items.map(
        (it) => it.title,
      );
      expect(dstTitles).toEqual(["DST end-of-day"]);
    } finally {
      dstDb.close();
    }
  } finally {
    db.close();
  }
});
