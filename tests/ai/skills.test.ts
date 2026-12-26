import { describe, expect, test } from "bun:test";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import {
  buildIntakeSchemaPrompt,
  IntakeItemWireSchema,
  mergeIntakeReply,
  normalizeIntakeWireState,
} from "../../src/ai/intake.ts";
import {
  captureItemCheckRule,
  composeIntakeMergePrompt,
  composeSkillPrompt,
  queryAccountingRule,
} from "../../src/ai/skills.ts";
import { buildStagingTool } from "../../src/ai/tools.ts";
import {
  runChecklistSplit,
  runDailyTriage,
  runDecompose,
  runNaturalLanguageCli,
  runReportPolish,
} from "../../src/ai/workflows.ts";
import { DEFAULT_INTAKE_YAML, parseIntakeYaml } from "../../src/config/intake.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { createNode } from "../../src/core/repos/nodes.ts";

import { buildReport } from "../../src/core/services/report.ts";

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
  test("legacy wire fields retain source-zone guidance", () => {
    expect(IntakeItemWireSchema.shape.date.description).toContain("source-zone date");
    expect(IntakeItemWireSchema.shape.time_window.description).toContain("HH:mm GMT±HH:mm");
  });

  for (const lang of ["zh", "en"] as const) {
    test(`${lang} separates structured output and dynamic intake instructions`, () => {
      const merge = composeIntakeMergePrompt(lang, { itemTimes: true });
      for (const text of [
        merge,
        ...(["decompose_ingest", "checklist_split", "daily_triage", "report_polish"] as const).map(
          (skill) => composeSkillPrompt(skill, { lang }),
        ),
      ]) {
        expect(text).not.toMatch(
          /ZTE|submit_intake|propose_changes|ask_user|slt undo|query_tasks|query_conferences|answer_fields|id_time/,
        );
      }
      for (const prompt of [merge, composeSkillPrompt("decompose_ingest", { lang })])
        expect(prompt).toContain(lang === "zh" ? "所有输出" : "Write all outputs");
      expect(merge).toContain(lang === "zh" ? "原时区日期" : "source-zone calendar date");
      expect(merge).toContain(lang === "zh" ? "无指定时区时" : "Default to local dates");
      expect(merge).toContain(lang === "zh" ? "勿只把时区写入" : "Never keep zones only");
      expect(merge).toContain("HH:mm UTC");
      expect(merge).toContain("HH:mm GMT±HH:mm");
      const spec = buildIntakeSchemaPrompt(parseIntakeYaml(DEFAULT_INTAKE_YAML, "default"), lang);
      for (const field of [
        "items[].times[]",
        "scheduled",
        "due",
        "time_window",
        "before",
        "evidence",
      ])
        expect(spec).toContain(field);
    });
    test(`${lang} keeps sorted positions distinct from card IDs and top N`, () => {
      for (const terminalResults of [false, true]) {
        const rules = queryAccountingRule(lang, { terminalResults });
        for (const term of lang === "zh"
          ? [
              "非卡号",
              "从 1 起含首尾",
              "单名次 A=B",
              "勿换算",
              "勿并用 offset 或 limit",
              "前 N 用 sort 和 limit=N",
              "全量不设范围",
            ]
          : [
              "card IDs",
              "1-based, inclusive",
              "one rank A=B",
              "without conversion",
              "omit offset and limit",
              "Top N: sort and limit=N",
              "All rows: omit range",
            ])
          expect(rules).toContain(term);
        expect(rules).toContain("rank_range={first:A,last:B}");
        expect(rules).not.toContain("offset=A-1");
      }
    });
    test(`${lang} verifies public submission facts before clarifying private goals`, () => {
      const read = composeSkillPrompt("read_query", { lang });
      const write = composeSkillPrompt("capture_and_revise", { lang, allowClarification: true });
      const quiet = composeSkillPrompt("capture_and_revise", { lang });
      for (const prompt of [read, write, quiet]) {
        expect(prompt).toContain("query_conferences({query, year})");
        expect(prompt).toContain("verify_official=true");
        for (const term of lang === "zh"
          ? [
              "仅传公开会议名和届次",
              "勿传私有文本",
              "注明来源和年份",
              "目录勿称官网",
              "照引工具时间及对应时区",
              "勿重算或换标",
              "倒计时按阶段引用",
              "摘要与全文",
              "回复与最终通知",
              "仅查询不写入",
            ]
          : [
              "only public venue and edition",
              "never private text",
              "Cite source and year",
              "Never call a catalog official",
              "Quote tool times with their matching zones",
              "Never recalculate or relabel",
              "Quote each countdown with its own phase",
              "abstract from full paper",
              "rebuttal from final notification",
              "Queries never write",
            ])
          expect(prompt).toContain(term);
      }
      expect(read).not.toContain("project.conference_id");
      expect(write.indexOf("query_conferences")).toBeLessThan(write.indexOf("ask_user"));
      expect(write).toContain(lang === "zh" ? "勿重复问" : "Never ask again");
      for (const prompt of [write, quiet]) {
        expect(prompt).toContain(
          lang === "zh"
            ? "本次会话中工具已查证的记录，包括补问前的记录"
            : "records verified by the tool in this session, including before clarification",
        );
        expect(prompt).toContain("project.conference_id");
        expect(prompt).toContain(lang === "zh" ? "勿抄日期" : "Never transcribe dates");
        expect(prompt).toContain(lang === "zh" ? "投稿项目" : "submission project");
      }
    });
    test(`${lang} isolates terminal reads, mixed proposals and clarification`, () => {
      const read = composeSkillPrompt("read_query", {
        lang,
        allowClarification: true,
        intakeSchemaPrompt: "WRITE_ONLY",
      });
      const write = composeSkillPrompt("capture_and_revise", {
        lang,
        allowClarification: true,
        intakeSchemaPrompt: "WRITE_ONLY",
      });
      const quiet = composeSkillPrompt("capture_and_revise", { lang });
      for (const prompt of [read, write, quiet]) {
        expect(prompt).not.toMatch(/ZTE|2026-12-22|所有输出|Write all outputs/);
        expect(prompt).toContain(lang === "zh" ? "勿用 XML 包裹" : "No XML wrappers");
        expect(prompt).toContain(
          lang === "zh"
            ? "区分日程、截止和优先级"
            : "Distinguish schedules, deadlines and priority",
        );
        expect(prompt).toContain(
          lang === "zh" ? "新写的说明和内容" : "new explanations and content",
        );
        expect(prompt).toContain(
          lang === "zh"
            ? "已有标题和直接引文逐字保留。检索词可用工作区语言"
            : "existing titles and direct quotes verbatim. Search terms may use the workspace language",
        );
      }
      expect(read).toContain('sort="priority"');
      expect(write).toContain(lang === "zh" ? "仅用 ask_user" : "without proposing changes");
      expect(quiet).toContain(lang === "zh" ? "本轮不反问" : "Do not ask");
      expect(read).not.toMatch(/WRITE_ONLY|submit_intake|propose_changes|ask_user/);
      expect(write.split("WRITE_ONLY")).toHaveLength(2);
      expect(write).toContain("ask_user");
      expect(quiet).not.toContain("ask_user");
      for (const prompt of [write, quiet]) {
        expect(prompt).toContain("items[].archetype");
        expect(prompt).toContain(lang === "zh" ? "不猜测" : "Never guess");
        expect(prompt).toContain("create_tasks");
        expect(prompt).toContain("update_tasks");
        expect(prompt).toContain(lang === "zh" ? "一个最终动作" : "one final action");
      }
      for (const prompt of [read, write]) {
        expect(prompt).toContain(lang === "zh" ? "快照不完整" : "snapshot is partial");
        expect(prompt).toContain(lang === "zh" ? "权限" : "permissions");
        expect(prompt).toContain('priority="high"');
        expect(prompt).toContain("sort=due");
        expect(prompt).toMatch(
          lang === "zh"
            ? /sort="priority"[^。]*同级默认按编号升序[^。]*仅[^。]*截止[^。]*priority_due/
            : /sort="priority"[^.]*ascending ID by default\. Use priority_due only[^.]*deadline/,
        );
      }
      for (const rule of [
        queryAccountingRule(lang),
        queryAccountingRule(lang, { terminalResults: false }),
      ]) {
        for (const key of [
          "answer_fields",
          "id_time",
          "count_ids",
          "id_title",
          "exclude_project_ref",
          "time_field",
          "precise_time_only",
          "next_hours",
          "result",
        ])
          expect(rule).not.toContain(key);
      }
      const terminal = queryAccountingRule(lang, { terminalResults: true });
      for (const key of [
        "query_tasks",
        "answer_fields",
        "result",
        "time_field",
        "precise_time_only",
        "scheduled",
        "due",
        "start",
        "before",
        "exclude_project_ref",
      ])
        expect(terminal).toContain(key);
      expect(terminal).toContain(lang === "zh" ? "省略 result" : "omit result");
      expect(terminal).not.toMatch(/\blist\b|id_status/);
      expect(terminal).toMatch(/answer_fields[^。\n.]*(?:勿同传|never alongside) result/);
      expect(terminal).not.toMatch(/\[id,|id_title|count_ids|id_time/);
      expect(terminal).toContain(lang === "zh" ? "仅作筛选或排序" : "only to filter or sort");
      for (const field of ["include_deferred=true", "time_field=defer", "start=now"])
        expect(terminal).toContain(field);
      for (const term of lang === "zh"
        ? ["优先", "一次", "普通列表", "写前", "列全所求字段"]
        : ["prefer", "one call", "ordinary lists", "pre-write", "all requested fields"])
        expect(terminal).toContain(term);
      expect(terminal).toMatch(/(?:一次|one call)[^。\n.]*query_tasks[^。\n.]*answer_fields/);
      expect(terminal).not.toMatch(/(?:answer_fields|ids)[^。\n.]*(?:前 N|top N)/i);
      expect(terminal).toMatch(/(?:前 N|top N)[^。\n.]*sort[^。\n.]*limit/i);
      expect(terminal).toMatch(/next_hours=N[^。\n.]*time_field[^。\n.]*start[^。\n.]*before/);
      expect(terminal).toContain("[start,before)");
      expect(terminal).toContain(
        lang === "zh" ? "勿用快照时间推算" : "Never calculate from snapshot time",
      );
      expect(terminal).toContain(lang === "zh" ? "固定时刻" : "Fixed times");
      expect(terminal).toContain(
        lang === "zh"
          ? "日程选 scheduled，截止选 due"
          : "scheduled for appointments, due for deadlines",
      );
      expect(terminal).toMatch(/start\/before[^。\n.]*now/);
      expect(terminal).toContain(lang === "zh" ? "中间步骤" : "intermediate steps");
      expect(terminal).toMatch(/\btime (?:必配|requires) time_field/);
      expect(terminal).toContain(
        lang === "zh" ? "sort 与 time_field 同值" : "match sort to time_field",
      );
      expect(terminal).toContain(lang === "zh" ? "仅 due 或 scheduled" : "due or scheduled only");
      expect(terminal).toContain(lang === "zh" ? "仅列有时间的卡" : "Only for dated entries");
      expect(terminal).toMatch(
        lang === "zh"
          ? /保留无时间项[^。]*只设 sort[^。]*勿传 time_field/
          : /keep undated tasks[^.]*sort alone[^.]*omit time_field/i,
      );
      expect(terminal).toContain(lang === "zh" ? "勿加前言、汇总" : "without preamble, summary");
      expect(terminal).toMatch(
        lang === "zh"
          ? /全局 rank[^。]*仅日期[^。]*同日[^。]*钟点后/
          : /global rank[^.]*date-only placeholders last each day/,
      );
      for (const name of ["ask_user", "submit_intake", "propose_changes"])
        expect(terminal).not.toContain(name);
      for (const rule of [
        captureItemCheckRule(lang),
        captureItemCheckRule(lang, { itemTimes: true }),
      ]) {
        expect(rule).toContain("items[].project_ref");
        expect(rule).not.toContain("item.project_ref");
        expect(rule).toContain(lang === "zh" ? "默认截止日" : "Never default the due date");
      }
      for (const rule of [captureItemCheckRule(lang), composeIntakeMergePrompt(lang)])
        expect(rule).not.toContain("times[]");
      for (const text of [
        captureItemCheckRule(lang, { itemTimes: true }),
        composeIntakeMergePrompt(lang, { itemTimes: true }),
      ]) {
        for (const key of ["items[].times[]", "scheduled", "due", "before", "time_window"])
          expect(text).toContain(key);
        for (const key of ["evidence", "role", "YYYY-MM-DD", "before=true", "12:00", "tbd"])
          expect(text).toContain(key);
        expect(text).toContain(lang === "zh" ? "连续原文" : "contiguous quote");
        expect(text).toContain(lang === "zh" ? "勿减日" : "Never subtract");
        expect(text).toContain(lang === "zh" ? "月底含末日" : "Month end includes the last day");
        expect(text).not.toContain("query_tasks");
        expect(text).not.toContain("submit_intake");
      }
    });
  }

  test("a staging-only caller must not advertise intake", () => {
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const tools = buildStagingTool(db, makeConfig(), {
        allowClarification: true,
        onStagePlan: () => {},
        onAskUser: () => {},
      });
      expect(tools.ask_user?.description).not.toContain("submit_intake");
      expect(tools.ask_user?.description).toContain("propose_changes");
    } finally {
      db.close();
    }
  });
});

type Request = MockLanguageModelV4["doStreamCalls"][number];

function systemText(req: Request) {
  return req.prompt
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
}

function streamModel(askFirst = false) {
  let first = askFirst;
  return new MockLanguageModelV4({
    doStream: async () => {
      const ask = first;
      first = false;
      return {
        stream: simulateReadableStream({
          chunks: [
            ...(ask
              ? [
                  {
                    type: "tool-call" as const,
                    toolCallId: "q",
                    toolName: "ask_user",
                    input: JSON.stringify({ questions: ["Which card?"] }),
                  },
                ]
              : [
                  { type: "text-start" as const, id: "r" },
                  { type: "text-delta" as const, id: "r", delta: "OK" },
                  { type: "text-end" as const, id: "r" },
                ]),
            {
              type: "finish" as const,
              finishReason: {
                unified: ask ? ("tool-calls" as const) : ("stop" as const),
                raw: "stop",
              },
              usage: makeUsage(),
            },
          ],
        }),
      };
    },
  });
}

function checkTurn(req: Request, write: boolean, ask: boolean, terminal: boolean) {
  const system = systemText(req);
  const tools = new Map(req.tools?.map((t) => [t.name, t]));
  const tool = (name: string) => {
    const t = tools.get(name);
    if (t?.type !== "function") throw Error(`Missing function ${name}`);
    return t;
  };
  expect(system.split("Workspace snapshot:")).toHaveLength(2);
  expect(system).toContain("get_workspace_overview");
  expect(system).toContain("unassigned_by_area");
  expect(system).toContain("priority_due");
  expect(system).toContain('sort="priority"');
  expect(tools.has("get_task_detail")).toBe(true);
  expect(tools.has("query_conferences")).toBe(true);
  expect(system).toContain("query_conferences");
  expect(tools.has("ask_user")).toBe(ask);
  expect(system.includes("ask_user")).toBe(ask);
  for (const name of ["submit_intake", "propose_changes"]) {
    expect(tools.has(name)).toBe(write);
    expect(system.includes(name)).toBe(write);
  }
  for (const key of ["intake.yaml", "items[].times[]", "items[].project_ref"])
    expect(system.includes(key)).toBe(write);
  expect(JSON.stringify([req.tools, req.prompt])).not.toMatch(
    /expected_revision|target_id|target_seq_id|client_id|schema_version/,
  );
  const query = tool("query_tasks");
  expect(query.inputSchema).toMatchObject({
    properties: {
      remaining_after: { enum: expect.arrayContaining(["waiting", "in_progress", "backlog"]) },
      next_hours: { type: "integer" },
      exclude_status: { enum: ["backlog", "in_progress", "waiting", "done"] },
      has_due: { type: "boolean" },
      has_scheduled: { type: "boolean" },
      sort: { enum: expect.arrayContaining(["id", "newest"]) },
      rank_range: {
        type: "object",
        properties: { first: { type: "integer" }, last: { type: "integer" } },
        required: expect.arrayContaining(["first", "last"]),
      },
      offset: { type: "integer" },
      limit: { type: "integer" },
    },
  });
  expect(system.includes("answer_fields")).toBe(terminal);
  if (terminal) {
    expect(query.inputSchema).toMatchObject({
      properties: {
        answer_fields: {
          type: "array",
          items: { enum: ["count", "id", "title", "status", "time", "project"] },
        },
        result: { enum: ["count", "ids", "id_time", "count_ids", "id_title"] },
        time_field: { enum: ["due", "scheduled", "defer"] },
        exclude_project_ref: {},
        start: {},
        before: {},
        precise_time_only: {},
        has_open_steps: {},
      },
    });
    expect(query.inputSchema).toMatchObject({
      properties: {
        precise_time_only: { description: expect.stringContaining("date-only placeholders") },
      },
    });
    const { properties } = query.inputSchema as {
      properties: { result: { description: string }; answer_fields: { description: string } };
    };
    for (const mode of ["count", "ids", "id_time", "count_ids", "id_title"])
      expect(properties.result.description).toContain(mode);
    for (const fields of ["id+status", "title+project", "id+title+project", "id+title+time"])
      expect(properties.answer_fields.description).toContain(fields);
    expect(JSON.stringify(query)).not.toContain("id_status");
    expect(query.description).not.toMatch(/['"`]list['"`]/);
    expect(system).toContain("exclude_project_ref");
  } else {
    expect(query.inputSchema).not.toHaveProperty("properties.result");
    expect(query.inputSchema).not.toHaveProperty("properties.answer_fields");
    expect(query.description).not.toMatch(/answer_fields|id_time|count_ids|id_title/);
  }
  if (!write) return;
  const submit = tool("submit_intake");
  expect(submit.inputSchema).toMatchObject({
    properties: {
      items: {
        items: {
          required: expect.arrayContaining(["archetype"]),
          properties: {
            project_ref: {},
            times: {
              maxItems: 2,
              items: {
                properties: {
                  role: { enum: ["scheduled", "due"] },
                  date: {},
                  time_window: {},
                  before: {},
                  evidence: {},
                },
              },
            },
          },
        },
      },
    },
  });
  for (const term of ["source-zone date", "HH:mm UTC", "GMT±HH:mm"])
    expect(JSON.stringify(submit.inputSchema)).toContain(term);
  expect(submit.description).toContain("standalone_list");
  expect(submit.description).toMatch(/each item.*archetype/i);
  expect(tool("propose_changes").description).toMatch(/mixed/i);
  for (const term of ["create_tasks", "update_tasks", "items[].archetype"])
    expect(system).toContain(term);
  if (ask) {
    const desc = tool("ask_user").description;
    expect(desc).toContain("submit_intake");
    expect(desc).toContain("propose_changes");
  }
}

for (const lang of ["zh", "en"] as const) {
  for (const { entry, readOnly, isTTY, skip, enableTerminalResults } of [
    { entry: "ask", readOnly: true, isTTY: true, skip: false, enableTerminalResults: true },
    { entry: "non-TTY", readOnly: false, isTTY: false, skip: false, enableTerminalResults: true },
    { entry: "free + skip", readOnly: false, isTTY: true, skip: true, enableTerminalResults: true },
    {
      entry: "read-only without renderer",
      readOnly: true,
      isTTY: false,
      skip: false,
      enableTerminalResults: false,
    },
    {
      entry: "no terminal renderer",
      readOnly: false,
      isTTY: true,
      skip: false,
      enableTerminalResults: false,
    },
  ]) {
    test(`SDK ${lang} ${entry} exposes only applicable tools and instructions`, async () => {
      const db = openDatabase({ dbPath: ":memory:" });
      try {
        const model = streamModel(skip);
        const input = readOnly
          ? lang === "zh"
            ? "还有多少待办？"
            : "How many tasks remain?"
          : lang === "zh"
            ? "整理书架"
            : "Organize the bookshelf";
        await runNaturalLanguageCli(db, makeConfig(), input, {
          readOnly,
          isTTY,
          enableTerminalResults,
          explicitRoute: "local",
          askUser: async () => ({ action: "skip" }),
          modelFactory: () => model,
        });
        expect(model.doStreamCalls).toHaveLength(skip ? 2 : 1);
        for (const [index, req] of model.doStreamCalls.entries()) {
          const ask = !readOnly && isTTY && index === 0;
          checkTurn(req, !readOnly, ask, enableTerminalResults);

          const sys = systemText(req);
          expect(sys).toContain(lang === "zh" ? "快照不完整" : "snapshot is partial");
          for (const term of lang === "zh"
            ? ["证据足即答", "缺备注或步骤", "空集", "延期后果"]
            : ["sufficient evidence", "missing notes or steps", "empty", "consequences of delay"])
            expect(sys).toContain(term);
          expect(sys).toContain("get_task_detail");
          expect(sys).toContain(lang === "zh" ? "指定卡直接" : "specific card");
          expect(sys).toContain(
            lang === "zh" ? "筛选计数用 query_tasks" : "query_tasks for filtered counts",
          );
          expect(sys).toContain("rank_range={first:A,last:B}");
          expect(sys).toContain(lang === "zh" ? "跨组汇总" : "cross-group summaries");
          expect(sys).not.toMatch(/汇总用 get_workspace_overview，按|overview for totals/);
          for (const field of ["rank", "sort", "limit", "has_due", "has_scheduled"])
            expect(sys).toContain(field);
          for (const term of lang === "zh"
            ? [
                "快照卡片语言",
                "有区分度的短词",
                "未命中换词",
                "原文、代码、路径和编号",
                "译名不能作证",
              ]
            : [
                "snapshot cards",
                "short distinctive",
                "Retry misses",
                "quotes, code, paths and IDs",
                "Translations are not evidence",
              ])
            expect(sys).toContain(term);
          expect(sys).toContain(lang === "zh" ? "不重复" : "Do not repeat");
          expect(sys).toContain(
            lang === "zh" ? "日历总览用 query_agenda" : "query_agenda for calendar overviews",
          );
          expect(sys).toContain(
            lang === "zh" ? "排序或分页用 query_tasks" : "Use query_tasks for time ranges",
          );
          expect(sys).toContain(lang === "zh" ? "排他上界" : "exclusive bounds");
          expect(sys.includes("precise_time_only")).toBe(enableTerminalResults);
          expect(sys.includes("next_hours")).toBe(enableTerminalResults);
          expect(sys).toContain("sort=id");
          expect(sys).toContain("newest");
          expect(sys).toContain("remaining_after=X");
          expect(sys).toContain(lang === "zh" ? "完成前的原状态" : "original status");
          expect(sys).toContain(lang === "zh" ? "勿同传 status" : "omit status");
          expect(sys).toContain(
            lang === "zh" ? "跨类别日历总览" : "calendar overviews across categories",
          );
          expect(sys).toContain(lang === "zh" ? "指定日期" : "specific date");
          expect(sys).toContain(
            lang === "zh"
              ? "默认含仅日期项，要求明确钟点时除外"
              : "include date-only entries unless exact clocks are required",
          );
          expect(sys).not.toContain("id_status");
          expect(sys).toContain("exclude_status");
          expect(sys).toContain("unfinished_only=true");
          expect(sys).toContain(lang === "zh" ? "筛选条件" : "filters as search");
          expect(sys).not.toMatch(
            /日程用 query_agenda|query_agenda.*for schedules|换算相对日期|Convert relative dates/,
          );

          for (const clause of lang === "zh"
            ? ["所求字段", "直接结束", "编号和标题"]
            : ["all requested fields", "ends the turn", "IDs and titles"])
            expect(sys.includes(clause)).toBe(enableTerminalResults);
          expect(sys).toContain(lang === "zh" ? "未要求的日期" : "unsolicited dates");
          expect(sys.includes("before=true")).toBe(!readOnly);
          if (lang === "en") expect(sys).toContain("date-only placeholders");
          if (!readOnly && !ask) expect(sys).toContain(lang === "zh" ? "本轮不反问" : "Do not ask");
          if (index === 1) {
            const feedback = JSON.stringify(req.prompt.filter((m) => m.role === "user").at(-1));
            expect(feedback).toMatch(/skip|declin|跳过/i);
            expect(feedback).not.toMatch(
              /only for explicit edits|(?:pure creation|new tasks?)\s+(?:via|use|with)\s+propose_changes/i,
            );
          }
        }
        for (const tool of model.doStreamCalls[0]?.tools ?? []) {
          if ("description" in tool)
            expect(tool.description ?? "").not.toMatch(/only for explicit edits|仅限修改/);
          if (tool.name === "query_tasks" && "inputSchema" in tool) {
            const props = (
              tool.inputSchema as { properties?: Record<string, { description?: string }> }
            ).properties;
            expect(props?.offset?.description).toContain("offset=A-1, limit=B-A+1");
            const range = props?.rank_range?.description;
            expect(range).toContain("1-based inclusive");
            expect(range).toMatch(/\bmax 50\b/);
            expect(range).toContain("Do not combine with offset/limit");
            expect(props?.before?.description).toContain("exact local datetime");
            expect(props?.time_field?.description).toContain("start, before");
            expect(props?.time_field?.description?.includes("id_time")).toBe(enableTerminalResults);
            expect(Boolean(props?.result)).toBe(enableTerminalResults);
          }
        }
      } finally {
        db.close();
      }
    });
  }
}

function structuredModel(value: unknown) {
  return new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "text", text: JSON.stringify(value) }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: makeUsage(),
      warnings: [],
    },
  });
}

function standaloneSystem(model: MockLanguageModelV4) {
  const calls = [...model.doStreamCalls, ...model.doGenerateCalls];
  expect(calls).toHaveLength(1);
  const req = calls[0];
  if (!req) throw Error("Missing SDK request");
  expect(req.tools ?? []).toHaveLength(0);
  const system = systemText(req);
  expect(system).not.toMatch(
    /submit_intake|propose_changes|ask_user|query_tasks|answer_fields|id_time|unassigned_by_area|items\[\]\.project_ref/,
  );
  return system;
}

test("SDK merge preserves independent scheduled and due entries without exposing action tools", async () => {
  const scheduled = { role: "scheduled" as const, date: "2027-03-14", time_window: "15:20 UTC" };
  const item = { archetype: "event" as const, title: "Demo", area: "research" };
  const initial = {
    shape: "single_card" as const,
    archetype: item.archetype,
    items: [{ ...item, times: [scheduled] }],
  };
  for (const lang of ["zh", "en"] as const) {
    const due = {
      role: "due" as const,
      date: lang === "zh" ? "三月十八日" : "March 18",
      before: true,
      evidence: lang === "zh" ? "三月十八日之前" : "before March 18",
    };
    const model = structuredModel({ ...initial, items: [{ ...item, times: [scheduled, due] }] });
    const revised = await mergeIntakeReply({
      model,
      lang,
      currentIntake: normalizeIntakeWireState(initial),
      askedQuestions: [],
      userReply: lang === "zh" ? "三月十八日之前交" : "Due before March 18",
      spec: parseIntakeYaml(DEFAULT_INTAKE_YAML, "default"),
      config: makeConfig(),
      now: new Date("2027-03-01T00:00:00Z"),
      skeleton: "",
    });
    expect(revised.items[0]?.times).toEqual([scheduled, due]);
    const sys = standaloneSystem(model);
    expect(sys).toContain("items[].times[]");
    expect(sys).toContain("evidence");
    expect(sys).toContain("before=true");
    expect(sys).toContain("HH:mm GMT±HH:mm");
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain(scheduled.time_window);
  }
});

test("SDK draft, checklist, focus and report prompts stay scoped to their output", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  try {
    const config = makeConfig();
    const task = createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Write method section",
    });
    const opts = (model: MockLanguageModelV4) => ({
      explicitRoute: "local" as const,
      modelFactory: () => model,
    });
    const draft = structuredModel({
      summary: task.title,
      suggested_area: "research",
      create_project: null,
      tasks: [{ title: task.title, area_key: "research" }],
      milestones: [],
    });
    await runDecompose(db, config, task.title, opts(draft));
    expect(standaloneSystem(draft)).toContain("target_project_ref");
    const split = structuredModel({ items: ["Draft outline"] });
    await runChecklistSplit(db, config, task.id, opts(split));
    expect(standaloneSystem(split)).toContain("never claim a write");
    const focus = structuredModel({ top_focus: [], warnings: [] });
    await runDailyTriage(db, config, opts(focus));
    expect(standaloneSystem(focus)).toContain("top_focus");
    const report = streamModel();
    await runReportPolish(config, buildReport(db, config, { areaKey: "research" }), opts(report));
    expect(standaloneSystem(report)).toContain("Markdown");
  } finally {
    db.close();
  }
});
