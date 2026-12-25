import { describe, expect, test } from "bun:test";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { buildIntakeSchemaPrompt, IntakeItemWireSchema } from "../../src/ai/intake.ts";
import { composeIntakeMergePrompt, composeSkillPrompt } from "../../src/ai/skills.ts";
import { buildStagingTool } from "../../src/ai/tools.ts";
import { runChecklistSplit, runNaturalLanguageCli } from "../../src/ai/workflows.ts";
import { DEFAULT_INTAKE_YAML, parseIntakeYaml } from "../../src/config/intake.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { createNode } from "../../src/core/repos/nodes.ts";

function makeUsage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 10, text: 10, reasoning: 0 },
  };
}

function makeConfig() {
  return ConfigSchema.parse({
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
}

describe("ai/skills built-in prompt composition", () => {
  test("read_query excludes write/capture tools and clarifies priority tie-breaks", () => {
    for (const lang of ["zh", "en"] as const) {
      const prompt = composeSkillPrompt("read_query", { lang });
      expect(prompt).not.toContain("submit_intake");
      expect(prompt).not.toContain("propose_changes");
      expect(prompt).not.toContain("ask_user");
      expect(prompt).not.toContain("ZTE");
      expect(prompt).not.toContain("2026-12-22");
      expect(prompt).toContain('sort="priority"');
      expect(prompt).toContain("priority_due");
    }
  });

  test("capture_and_revise gates ask_user instructions by capability and never hardcodes sample dates", () => {
    const withClarify = composeSkillPrompt("capture_and_revise", {
      lang: "en",
      allowClarification: true,
    });
    expect(withClarify).toContain("call `ask_user` once");
    expect(withClarify).not.toContain("ZTE");
    expect(withClarify).not.toContain("2026-12-22");

    const withoutClarify = composeSkillPrompt("capture_and_revise", {
      lang: "en",
      allowClarification: false,
    });
    expect(withoutClarify).toContain("Do not call `ask_user`");
    expect(withoutClarify).not.toContain("call `ask_user` once");
  });

  test("composeIntakeMergePrompt and structured draft skills expose no unavailable tools", () => {
    const mergeEn = composeIntakeMergePrompt("en");
    expect(mergeEn).not.toContain("submit_intake");
    expect(mergeEn).not.toContain("propose_changes");
    expect(mergeEn).not.toContain("ask_user");
    expect(mergeEn).not.toContain("slt undo");
    expect(mergeEn).toContain("HH:mm");
    expect(mergeEn).toContain("source-zone calendar date");
    expect(mergeEn).toContain("HH:mm UTC");
    expect(mergeEn).toContain("HH:mm GMT±HH:mm");

    const mergeZh = composeIntakeMergePrompt("zh");
    expect(mergeZh).toContain("无指定时区时");
    expect(mergeZh).toContain("原时区日期");
    expect(mergeZh).toContain("HH:mm UTC");
    expect(mergeZh).toContain("HH:mm GMT±HH:mm");
    expect(mergeZh).toContain("勿只把时区写入 `notes`");

    const spec = parseIntakeYaml(DEFAULT_INTAKE_YAML, "default");
    for (const [lang, expected] of [
      ["zh", "HH:mm GMT±HH:mm"],
      ["en", "source-zone date"],
    ] as const) {
      const cap = composeSkillPrompt("capture_and_revise", {
        lang,
        intakeSchemaPrompt: buildIntakeSchemaPrompt(spec, lang),
      });
      expect(cap).toContain(expected);
      expect(cap).toContain("HH:mm UTC");
    }
    expect(IntakeItemWireSchema.shape.date.description).toContain("source-zone date");
    expect(IntakeItemWireSchema.shape.time_window.description).toContain("HH:mm GMT±HH:mm");

    for (const skill of [
      "decompose_ingest",
      "checklist_split",
      "daily_triage",
      "report_polish",
    ] as const) {
      const prompt = composeSkillPrompt(skill, { lang: "en" });
      expect(prompt).not.toContain("submit_intake");
      expect(prompt).not.toContain("propose_changes");
      expect(prompt).not.toContain("ask_user");
      expect(prompt).not.toContain("ZTE");
    }
  });

  test("SDK requests receive read_query in slt ask, non-clarify capture in non-TTY, and checklist_split skill", async () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const config = makeConfig();
      const task = createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Write method section",
      });

      const captureSystem = async (opts: {
        readOnly?: boolean;
        isTTY?: boolean;
        askUser?: () => Promise<{ action: "skip" }>;
      }) => {
        let seenSystem = "";
        let seenTools: Array<{ name: string; description: string }> = [];
        const model = new MockLanguageModelV4({
          doStream: async (o) => {
            const sys = o.prompt.find((m) => m.role === "system");
            seenSystem = typeof sys?.content === "string" ? sys.content : "";
            seenTools = (o.tools ?? []).map((t) => ({
              name: t.name,
              description:
                "description" in t && typeof t.description === "string" ? t.description : "",
            }));
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: "text-start", id: "r" },
                  { type: "text-delta", id: "r", delta: "There is 1 task." },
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
        await runNaturalLanguageCli(db, config, "How many tasks are open?", {
          ...opts,
          explicitRoute: "local",
          modelFactory: () => model,
        });
        return { seenSystem, seenTools };
      };

      const readRes = await captureSystem({ readOnly: true, isTTY: true });
      const readToolNames = readRes.seenTools.map((t) => t.name);
      expect(readToolNames).not.toContain("submit_intake");
      expect(readToolNames).not.toContain("propose_changes");
      expect(readToolNames).not.toContain("ask_user");
      expect(readRes.seenSystem).not.toContain("submit_intake");
      expect(readRes.seenSystem).not.toContain("item.project_ref");
      expect(readRes.seenSystem).toContain('sort="priority"');
      expect(readRes.seenSystem).toContain("get_workspace_overview");
      expect(readRes.seenSystem.indexOf("unassigned_by_area")).toBeGreaterThan(
        readRes.seenSystem.indexOf("Workspace snapshot:"),
      );
      expect(readRes.seenSystem).toContain("date-only placeholders");

      const ttyRes = await captureSystem({
        readOnly: false,
        isTTY: true,
        askUser: async () => ({ action: "skip" }),
      });
      const snapIdx = ttyRes.seenSystem.indexOf("Workspace snapshot:");
      const ruleBIdx = ttyRes.seenSystem.indexOf("item.project_ref");
      const ruleCIdx = ttyRes.seenSystem.indexOf("unassigned_by_area");
      expect(snapIdx).toBeGreaterThanOrEqual(0);
      expect(ruleCIdx).toBeGreaterThan(snapIdx);
      expect(ruleBIdx).toBeGreaterThan(ruleCIdx);
      const ttySubmitDesc =
        ttyRes.seenTools.find((t) => t.name === "submit_intake")?.description ?? "";
      const ttyAskDesc = ttyRes.seenTools.find((t) => t.name === "ask_user")?.description ?? "";
      expect(ttySubmitDesc).toContain("EACH item MUST repeat its own archetype");
      expect(ttySubmitDesc).toContain("standalone_list");
      expect(ttyAskDesc).toContain("submit_intake");
      expect(ttyAskDesc).toContain("propose_changes");

      const nonTtyRes = await captureSystem({ readOnly: false, isTTY: false });
      expect(nonTtyRes.seenTools.map((t) => t.name)).not.toContain("ask_user");
      expect(nonTtyRes.seenSystem).toContain("Do not call `ask_user`");
      expect(nonTtyRes.seenSystem).not.toContain("avoid unnecessary read-tool calls");

      // Without onSubmitIntake, ask_user must not point to an unavailable submit_intake tool.
      const withoutIntake = buildStagingTool(db, config, {
        allowClarification: true,
        onStagePlan: () => {},
        onAskUser: () => {},
      });
      expect(withoutIntake.ask_user?.description).not.toContain("submit_intake");
      expect(withoutIntake.ask_user?.description).toContain("propose_changes");

      // Continuation after ask_user skip must preserve submit_intake option and disable ask_user in prompt.
      let contStep = 0;
      let contSystem = "";
      let contUser = "";
      const contModel = new MockLanguageModelV4({
        doStream: async (o) => {
          contStep += 1;
          if (contStep === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: "tool-call" as const,
                    toolCallId: "q1",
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
          }
          const sys = o.prompt.find((m) => m.role === "system");
          contSystem = typeof sys?.content === "string" ? sys.content : "";
          const lastUser = [...o.prompt].reverse().find((m) => m.role === "user");
          contUser =
            typeof lastUser?.content === "string"
              ? lastUser.content
              : JSON.stringify(lastUser?.content ?? "");
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "r" },
                { type: "text-delta", id: "r", delta: "Nothing changed yet." },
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
      await runNaturalLanguageCli(db, config, "Plan a task", {
        isTTY: true,
        explicitRoute: "local",
        askUser: async () => ({ action: "skip" }),
        modelFactory: () => contModel,
      });
      expect(contSystem).toContain("Do not call `ask_user`");
      expect(contUser).toContain("use submit_intake for new tasks");
      expect(contUser).not.toContain("via propose_changes");

      let splitSystem = "";
      const splitModel = new MockLanguageModelV4({
        doGenerate: async (o) => {
          const sys = o.prompt.find((m) => m.role === "system");
          splitSystem = typeof sys?.content === "string" ? sys.content : "";
          return {
            content: [{ type: "text", text: JSON.stringify({ items: ["Draft outline"] }) }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: makeUsage(),
            warnings: [],
          };
        },
      });
      await runChecklistSplit(db, config, task.id, {
        explicitRoute: "local",
        modelFactory: () => splitModel,
      });
      expect(splitSystem).toContain("never claim a write");
      expect(splitSystem).not.toContain("submit_intake");
      expect(splitSystem).not.toContain("item.project_ref");
      expect(splitSystem).not.toContain("unassigned_by_area");
    } finally {
      db.close();
    }
  });
});
