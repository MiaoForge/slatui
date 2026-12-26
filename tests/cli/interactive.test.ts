import { describe, expect, test } from "bun:test";
import {
  applyDeterministicSlotAnswers,
  buildClarificationItems,
  evaluateIntakeState,
  IntakeStateSchema,
} from "../../src/ai/intake.ts";
import type { StagedWritePlan } from "../../src/ai/tools.ts";
import {
  formatConferenceScheduleLines,
  formatGroupedMilestoneLines,
  shouldUseAnsi,
} from "../../src/cli/ai-display.ts";
import { createThinkingIndicator, formatReceiptEffectLines } from "../../src/cli/commands/ai.ts";
import {
  applyReviewEditsToPlan,
  countVisualRows,
  createReviewState,
  getNavigableReviewRows,
  parseRawKeyChunk,
  parseRawKeyChunks,
  reduceReviewState,
  renderReviewLines,
  stripAnsi,
} from "../../src/cli/interactive.ts";
import { DEFAULT_INTAKE_YAML, parseIntakeYaml } from "../../src/config/intake.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import type { VerifiedConferenceEntry } from "../../src/core/repos/conferences.ts";

describe("cli/interactive inline navigation & review state", () => {
  const config = ConfigSchema.parse({});
  const spec = parseIntakeYaml(DEFAULT_INTAKE_YAML);
  const now = new Date("2026-12-20T09:00:00.000+08:00");

  test("parseRawKeyChunk handles arrows, tab, space, enter, backspace, delete, esc, ctrl+c/d, and CJK text", () => {
    expect(parseRawKeyChunk("\x1b[A")).toEqual({ kind: "up" });
    expect(parseRawKeyChunk("\x1bOA")).toEqual({ kind: "up" });
    expect(parseRawKeyChunk("\x1b[B")).toEqual({ kind: "down" });
    expect(parseRawKeyChunk("\x1bOB")).toEqual({ kind: "down" });
    expect(parseRawKeyChunk("\x1b[C")).toEqual({ kind: "right" });
    expect(parseRawKeyChunk("\x1b[D")).toEqual({ kind: "left" });
    expect(parseRawKeyChunk("\t")).toEqual({ kind: "tab" });
    expect(parseRawKeyChunk("\x1b[Z")).toEqual({ kind: "shift_tab" });
    expect(parseRawKeyChunk(" ")).toEqual({ kind: "space" });
    expect(parseRawKeyChunk("\r")).toEqual({ kind: "enter" });
    expect(parseRawKeyChunk("\n")).toEqual({ kind: "enter" });
    expect(parseRawKeyChunk("\x7f")).toEqual({ kind: "backspace" });
    expect(parseRawKeyChunk("\b")).toEqual({ kind: "backspace" });
    expect(parseRawKeyChunk("\x1b[3~")).toEqual({ kind: "delete" });
    expect(parseRawKeyChunk("\x1b")).toEqual({ kind: "escape" });
    expect(parseRawKeyChunk("\x03")).toEqual({ kind: "ctrl_c" });
    expect(parseRawKeyChunk("\x04")).toEqual({ kind: "ctrl_d" });
    expect(parseRawKeyChunk("d")).toEqual({ kind: "char", char: "d" });
    expect(parseRawKeyChunk(Buffer.from("展开成项目树\r", "utf8"))).toEqual({
      kind: "text",
      text: "展开成项目树",
      submitted: true,
    });
    expect(parseRawKeyChunk(Buffer.from("下午三点", "utf8"))).toEqual({
      kind: "text",
      text: "下午三点",
      submitted: false,
    });
  });

  test("parseRawKeyChunks tokenizes multi-key chunks and ignores unhandled CSI/SS3 sequences", () => {
    expect(parseRawKeyChunks("y\n")).toEqual([{ kind: "char", char: "y" }, { kind: "enter" }]);
    expect(parseRawKeyChunks("\x1b[B\x1b[B ")).toEqual([
      { kind: "down" },
      { kind: "down" },
      { kind: "space" },
    ]);
    expect(parseRawKeyChunks("\x1b[5~")).toEqual([]);
    expect(parseRawKeyChunks("\x1b[<35;10;5M")).toEqual([]);
    expect(parseRawKeyChunks("\x1b[5~\x1b[A\x1b[<35;10;5M")).toEqual([{ kind: "up" }]);
    expect(parseRawKeyChunks("展开成项目树\n")).toEqual([
      { kind: "text", text: "展开成项目树", submitted: true },
    ]);
  });

  test("countVisualRows accounts for ANSI escapes and wide CJK characters", () => {
    const line = "\x1b[1m\x1b[36m❯ \x1b[0m[ ] 准备验收 slides 和项目介绍";
    expect(stripAnsi(line)).toBe("❯ [ ] 准备验收 slides 和项目介绍");
    expect(countVisualRows([line], 80)).toBe(1);
    expect(countVisualRows([line], 20)).toBe(2);
  });

  test("review state focuses first checklist item, toggles [x] and excludes/restores with dynamic counts", () => {
    const updatePlan: StagedWritePlan = {
      note: null,
      create_project: null,
      create_tasks: [],
      update_tasks: [
        {
          ref: "#5",
          target_id: "id-5",
          target_seq_id: 5,
          target_title: "ZTE 第一期验收",
          target_area_key: "research",
          current_status: "waiting",
          add_checklist: [
            { title: "准备验收 slides", done: false },
            { title: "准备项目介绍", done: false },
          ],
          add_blocked_by_refs: [],
        },
      ],
      create_milestones: [],
    };

    let state = createReviewState(updatePlan);
    const nav = getNavigableReviewRows(state.plan);
    expect(nav[state.cursor]?.kind).toBe("update_checklist");

    // Space toggles first checklist item done: true
    state = reduceReviewState(state, "toggle_done");
    expect(applyReviewEditsToPlan(state).update_tasks[0]?.add_checklist[0]?.done).toBe(true);

    // Move to second checklist item and exclude it -> live count drops to 1
    state = reduceReviewState(state, "down");
    state = reduceReviewState(state, "toggle_exclude");
    const rendered = renderReviewLines(state, config, now, "zh").map(stripAnsi).join("\n");
    expect(rendered).toContain("新增 1 项子步骤");
    expect(rendered).toContain("      ❯ [-] 准备项目介绍 (已剔除)");
    expect(rendered).not.toMatch(/❯\s+❯/);
    expect(applyReviewEditsToPlan(state).update_tasks[0]?.add_checklist).toEqual([
      { title: "准备验收 slides", done: true },
    ]);

    // Space on an excluded checklist restores it first
    state = reduceReviewState(state, "toggle_done");
    expect(applyReviewEditsToPlan(state).update_tasks[0]?.add_checklist).toHaveLength(2);
    expect(applyReviewEditsToPlan(state).update_tasks[0]?.add_checklist[1]?.done).toBe(false);

    // Exclude entire update_task row -> pruned to empty plan
    state = reduceReviewState(state, "up");
    state = reduceReviewState(state, "up");
    expect(getNavigableReviewRows(state.plan)[state.cursor]?.kind).toBe("update_task");
    state = reduceReviewState(state, "toggle_exclude");
    const empty = applyReviewEditsToPlan(state);
    expect(empty.update_tasks).toHaveLength(0);
  });

  test("tree review renders ASCII tree, toggles stage checklists, and prunes orphan project", () => {
    const treePlan: StagedWritePlan = {
      note: null,
      create_project: {
        slug: "zte-v1",
        title: "ZTE 第一期验收",
        area_key: "research",
        notes: "",
        existing_seq_id: null,
      },
      create_tasks: [
        {
          title: "准备验收材料",
          area_key: "research",
          target_project_ref: "@zte-v1",
          target_stage_title: "准备阶段",
          kind: "doc",
          priority: "high",
          status: "backlog",
          due_at: "2026-12-21T15:59:59.000Z",
          scheduled_at: null,
          defer_until: null,
          external_ref: null,
          blocker_note: null,
          recurrence: null,
          notes: "",
          checklist: [{ title: "写项目介绍", done: false }],
          blocked_by_refs: [],
        },
      ],
      update_tasks: [],
      create_milestones: [
        {
          area_key: "research",
          target_project_ref: "@zte-v1",
          venue: "ZTE 验收日",
          phase: "deadline",
          deadline_at: "2026-12-22T15:59:59.000Z",
          timezone: "local",
        },
      ],
    };

    let state = createReviewState(treePlan);
    const lines = renderReviewLines(state, config, now, "zh").map(stripAnsi).join("\n");
    expect(lines).toContain("树形");
    expect(lines).toContain("阶段：准备阶段");
    expect(lines).toContain("写项目介绍");

    // Toggle checklist item inside stage
    state = reduceReviewState(state, "toggle_done");
    expect(applyReviewEditsToPlan(state).create_tasks[0]?.checklist[0]?.done).toBe(true);

    // Exclude the task AND milestone -> orphan create_project is pruned cleanly
    state = reduceReviewState(state, "up"); // create_task
    state = reduceReviewState(state, "toggle_exclude");
    state = reduceReviewState(state, "down"); // checklist
    state = reduceReviewState(state, "down"); // milestone
    state = reduceReviewState(state, "toggle_exclude");
    const pruned = applyReviewEditsToPlan(state);
    expect(pruned.create_tasks).toHaveLength(0);
    expect(pruned.create_milestones).toHaveLength(0);
    expect(pruned.create_project).toBeNull();
  });

  test("tree mode navigation order matches visual top-to-bottom display order across interleaved entries", () => {
    const interleavedPlan: StagedWritePlan = {
      note: null,
      create_project: null,
      create_tasks: [
        {
          title: "独立杂项任务",
          area_key: "life",
          target_project_ref: null,
          target_stage_title: null,
          kind: "errand",
          priority: "low",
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
        {
          title: "项目直属任务",
          area_key: "research",
          target_project_ref: "@cvpr-2027",
          target_stage_title: null,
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
          blocked_by_refs: [],
        },
        {
          title: "阶段 A 任务",
          area_key: "research",
          target_project_ref: "@cvpr-2027",
          target_stage_title: "实验阶段",
          kind: "exp",
          priority: "high",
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
      update_tasks: [],
      create_milestones: [
        {
          area_key: "research",
          target_project_ref: "@cvpr-2027",
          venue: "CVPR Full",
          phase: "full",
          deadline_at: "2026-12-28T15:59:59.000Z",
          timezone: "AoE",
        },
      ],
    };

    const nav = getNavigableReviewRows(interleavedPlan);
    // Visual order: Stage A task (ct:2) -> direct task (ct:1) -> project milestone (ms:0) -> standalone task (ct:0)
    expect(nav.map((r) => r.key)).toEqual(["ct:2", "ct:1", "ms:0", "ct:0"]);

    const rendered = renderReviewLines(createReviewState(interleavedPlan), config, now, "zh")
      .map(stripAnsi)
      .join("\n");
    const posStageTask = rendered.indexOf("阶段 A 任务");
    const posDirectTask = rendered.indexOf("项目直属任务");
    const posMilestone = rendered.indexOf("CVPR Full");
    const posStandalone = rendered.indexOf("独立杂项任务");
    expect(posStageTask).toBeGreaterThan(-1);
    expect(posDirectTask).toBeGreaterThan(posStageTask);
    expect(posMilestone).toBeGreaterThan(posDirectTask);
    expect(posStandalone).toBeGreaterThan(posMilestone);

    // Column-0 gutter alignment: `├─ 阶段：` and `└─ ◆ 里程碑` start at the exact same column.
    const renderedLines = rendered.split("\n");
    const stageLine = renderedLines.find((line) => line.includes("├─ 阶段："));
    const milestoneLine = renderedLines.find((line) => line.includes("└─ ◆ 里程碑"));
    const pipeLine = renderedLines.find((line) => line.includes("阶段 A 任务"));
    expect(stageLine).toBeDefined();
    expect(milestoneLine).toBeDefined();
    expect(pipeLine).toBeDefined();
    expect(stageLine?.indexOf("├─ 阶段：")).toBe(2);
    expect(milestoneLine?.indexOf("└─ ◆ 里程碑")).toBe(2);
    expect(pipeLine?.indexOf("│")).toBe(2);

    // Check focused milestone also keeps `└─ ◆ 里程碑` at column 2 with `❯ ` at column 0.
    const focusedMilestoneState = { ...createReviewState(interleavedPlan), cursor: 2 };
    const focusedLines = renderReviewLines(focusedMilestoneState, config, now, "zh").map(stripAnsi);
    const focusedMsLine = focusedLines.find((line) => line.includes("└─ ◆ 里程碑"));
    expect(focusedMsLine?.startsWith("❯ └─ ◆ 里程碑")).toBe(true);
    expect(focusedMsLine?.indexOf("└─ ◆ 里程碑")).toBe(2);
    expect(focusedMsLine).not.toMatch(/❯\s+❯/);

    const staticLines = renderReviewLines(focusedMilestoneState, config, now, "zh", {
      finalStatic: true,
    }).map(stripAnsi);
    expect(staticLines.find((line) => line.includes("├─ 阶段："))?.indexOf("├─ 阶段：")).toBe(2);
    expect(staticLines.find((line) => line.includes("└─ ◆ 里程碑"))?.indexOf("└─ ◆ 里程碑")).toBe(
      2,
    );
  });

  test("renderReviewLines finalStatic omits cursor, warning, and shortcut hint line", () => {
    const plan: StagedWritePlan = {
      note: null,
      create_project: null,
      create_tasks: [
        {
          title: "整理实验日志",
          area_key: "research",
          target_project_ref: null,
          target_stage_title: null,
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
          checklist: [{ title: "核对图表数据", done: true }],
          blocked_by_refs: [],
        },
      ],
      update_tasks: [],
      create_milestones: [],
    };

    const state = {
      ...createReviewState(plan),
      warning: "请至少保留一项再确认。",
    };

    const activeRendered = renderReviewLines(state, config, now, "zh").map(stripAnsi).join("\n");
    expect(activeRendered).toContain("❯");
    expect(activeRendered).toContain("请至少保留一项再确认。");
    expect(activeRendered).toContain("↑/↓ 移动");

    const staticRendered = renderReviewLines(state, config, now, "zh", { finalStatic: true })
      .map(stripAnsi)
      .join("\n");
    expect(staticRendered).not.toContain("❯");
    expect(staticRendered).not.toContain("请至少保留一项再确认。");
    expect(staticRendered).not.toContain("↑/↓ 移动");
    expect(staticRendered).toContain("整理实验日志");
    expect(staticRendered).toContain("核对图表数据");
  });

  test("buildClarificationItems and applyDeterministicSlotAnswers update slots cleanly without LLM", () => {
    const partial = IntakeStateSchema.parse({
      shape: "single_card",
      archetype: "event",
      items: [
        {
          archetype: "event",
          kind: "meet",
          slots: {
            title: { state: "known", value: "组会" },
            area: { state: "missing", value: null },
            date: { state: "missing", value: null },
            time_window: { state: "missing", value: null },
          },
        },
      ],
    });

    const evalRes = evaluateIntakeState(partial, spec, config, "zh", 0, new Set());
    const items = buildClarificationItems(evalRes.questions, config, now, "zh");
    expect(items[0]?.slotKey).toBe("area");
    expect(items[0]?.options?.map((o) => o.slotValue)).toEqual(["research", "oss", "life"]);
    expect(items[1]?.slotKey).toBe("date");
    expect(items[1]?.options?.some((o) => o.slotValue === "2026-12-20")).toBe(true);
    expect(items[1]?.options?.some((o) => o.slotValue === "tbd")).toBe(true);
    expect(items[2]?.slotKey).toBe("time_window");
    expect(items[2]?.options?.map((o) => o.label)).toEqual(["上午", "下午", "晚上", "待定"]);

    const updated = applyDeterministicSlotAnswers(
      partial,
      {
        area: "research",
        date: "2026-12-21",
        time_window: "tbd",
      },
      spec,
    );
    expect(updated.items[0]?.slots.area).toEqual({ state: "known", value: "research" });
    expect(updated.items[0]?.slots.date).toEqual({ state: "known", value: "2026-12-21" });
    expect(updated.items[0]?.slots.time_window).toEqual({ state: "tbd", value: null });

    const nextEval = evaluateIntakeState(
      updated,
      spec,
      config,
      "zh",
      1,
      new Set(["area", "date", "time_window"]),
    );
    expect(nextEval.ready).toBe(true);
  });

  test("shouldUseAnsi honors TTY, NO_COLOR, and TERM=dumb", () => {
    const tty = { isTTY: true };
    const pipe = { isTTY: false };
    expect(shouldUseAnsi(tty, {})).toBe(true);
    expect(shouldUseAnsi(tty, { NO_COLOR: "1" })).toBe(false);
    expect(shouldUseAnsi(tty, { TERM: "dumb" })).toBe(false);
    expect(shouldUseAnsi(pipe, {})).toBe(false);
  });

  test("conference schedule & grouped milestones align CJK columns, keep seconds/link, and handle narrow width", () => {
    const issta: VerifiedConferenceEntry = {
      id: "ccfddl:issta27:main",
      source: "ccfddl_live",
      conf_key: "ISSTA",
      title: "ISSTA",
      description: "",
      sub: "SE",
      rank_ccf: "A",
      year: 2027,
      edition_id: "issta27",
      round_key: "main",
      round_label: "",
      timezone: "AoE",
      abstract_at: "2027-01-09T11:59:59.000Z",
      deadline_at: "2027-01-12T11:59:59.000Z",
      rebuttal_at: "2027-03-26T11:59:59.000Z",
      decision_at: "2027-06-18T11:59:59.000Z",
      is_tbd: false,
      date_text: "September 7-10, 2027",
      place: "Singapore",
      link: "https://conf.researchr.org/home/issta-2027",
      source_url: "https://conf.researchr.org/home/issta-2027",
    };

    const wideLines = formatConferenceScheduleLines(issta, "zh", { columns: 80, useColor: false });
    expect(wideLines[0]).toContain(
      "ISSTA 2027 · CCF-DDL · https://conf.researchr.org/home/issta-2027",
    );
    expect(wideLines[1]).toContain("原时区 (AoE)");
    expect(wideLines.some((l) => l.includes("2027-01-08 23:59:59"))).toBe(true);
    expect(wideLines.some((l) => l.includes("作者回复") && l.includes("2027-03-25 23:59:59"))).toBe(
      true,
    );
    expect(wideLines.every((l) => l === stripAnsi(l))).toBe(true);
    expect(wideLines.every((l) => Bun.stringWidth(l) <= 80)).toBe(true);

    const narrowLines = formatConferenceScheduleLines(issta, "zh", {
      columns: 52,
      useColor: false,
    });
    expect(narrowLines.some((l) => l === "https://conf.researchr.org/home/issta-2027")).toBe(true);
    expect(narrowLines.some((l) => l.includes("原时区 AoE"))).toBe(true);
    expect(narrowLines.every((l) => Bun.stringWidth(l) <= 52)).toBe(true);

    // Real ISSTA tree groups 4 milestones under one header while keeping per-row focus & exclude.
    const isstaPlan: StagedWritePlan = {
      note: "ISSTA '27 日程来源：ccf-ddl",
      create_project: {
        slug: "issta-2027",
        title: "ISSTA 2027",
        area_key: "research",
        notes: "",
        existing_seq_id: null,
      },
      create_tasks: [
        {
          title: "实验",
          area_key: "research",
          target_project_ref: "@issta-2027",
          target_stage_title: null,
          kind: "exp",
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
      update_tasks: [],
      create_milestones: [
        {
          area_key: "research",
          target_project_ref: "@issta-2027",
          venue: "ISSTA '27",
          phase: "abstract",
          deadline_at: "2027-01-09T11:59:59.000Z",
          timezone: "AoE",
        },
        {
          area_key: "research",
          target_project_ref: "@issta-2027",
          venue: "ISSTA '27",
          phase: "full",
          deadline_at: "2027-01-12T11:59:59.000Z",
          timezone: "AoE",
        },
        {
          area_key: "research",
          target_project_ref: "@issta-2027",
          venue: "ISSTA '27",
          phase: "rebuttal",
          deadline_at: "2027-03-26T11:59:59.000Z",
          timezone: "AoE",
        },
        {
          area_key: "research",
          target_project_ref: "@issta-2027",
          venue: "ISSTA '27",
          phase: "decision",
          deadline_at: "2027-06-18T11:59:59.000Z",
          timezone: "AoE",
        },
      ],
    };

    let state = createReviewState(isstaPlan);
    state = reduceReviewState(state, "down"); // focus abstract milestone
    state = reduceReviewState(state, "toggle_exclude");
    state = reduceReviewState(state, "down"); // focus full milestone
    const rendered = renderReviewLines(state, config, now, "zh", {
      columns: 80,
      useColor: false,
    });
    const joined = rendered.join("\n");
    expect(joined).toContain("◆ 里程碑 ISSTA '27");
    expect(joined.match(/ISSTA '27（/g)?.length).toBe(1);
    expect(joined).toContain("[×] 摘要");
    expect(joined).toContain("(已剔除)");
    expect(joined).toContain("❯ ");
    expect(joined).toContain("作者回复");
    expect(applyReviewEditsToPlan(state).create_milestones).toHaveLength(3);

    // Grouped receipt lines stay compact within 80 cols.
    const receipt = formatGroupedMilestoneLines(isstaPlan.create_milestones, "zh", {
      columns: 80,
      useColor: false,
    });
    expect(receipt[0]).toContain("ISSTA '27");
    expect(receipt.some((l) => l.includes("2027-01-11 23:59:59"))).toBe(true);
    expect(receipt.every((l) => Bun.stringWidth(l) <= 80)).toBe(true);
  });

  test("createThinkingIndicator keeps profile/privacy once and never overwrites tool traces", () => {
    const route = { profileName: "qwen-local", trust: "private" } as const;
    const stream = (isTTY: boolean) => {
      const chunks: string[] = [];
      return {
        isTTY,
        write(text: string) {
          chunks.push(text);
          return true;
        },
        text: () => chunks.join(""),
      };
    };
    const err = stream(false);
    const out = stream(false);
    const ind = createThinkingIndicator("zh", {
      stderr: err,
      stdout: out,
      traceTools: true,
      env: {},
    });
    ind.onStartRoute(route);
    ind.onToolCall("query_conferences");
    ind.onComplete(420, "clarify");
    ind.onStatus("正在整理方案...");
    ind.onComplete(310, "plan");
    ind.finish();
    expect(err.text()).toContain("[qwen-local · private] 思考中...");
    expect(err.text()).toContain("[tool] query_conferences");
    expect(err.text()).toContain("0.4s");
    expect(err.text()).toContain("0.3s");
    expect(err.text()).not.toContain("\x1b[");
    expect(err.text().match(/qwen-local/g)).toHaveLength(1);
    expect(out.text()).toBe("");

    const tty = stream(true);
    const answer = stream(true);
    const ask = createThinkingIndicator("zh", { stderr: tty, stdout: answer, env: {} });
    ask.onStartRoute(route);
    ask.onTextDelta("Answer");
    ask.finish();
    expect(stripAnsi(tty.text().split("\r").at(-1) ?? "")).toContain("[qwen-local · private]");
    expect(answer.text()).toBe("Answer\n");
  });

  test("receipt keeps distinct venue/timezone/area milestones separate and 40-col preview stacks dates", () => {
    const mkMs = (
      id: string,
      venue: string,
      timezone: string,
      area_key: string,
      deadline_at: string,
    ) => ({
      id,
      area_key,
      project_id: "p1",
      submission_id: null,
      venue,
      phase: "full" as const,
      label: "",
      deadline_at,
      timezone,
      source: "custom" as const,
      locked: false,
      status: "upcoming" as const,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    });
    const receipt = formatReceiptEffectLines(
      [
        {
          kind: "milestone",
          milestone: mkMs("m1", "ISSTA '27", "AoE", "research", "2027-01-12T11:59:59.000Z"),
        },
        {
          kind: "milestone",
          milestone: mkMs("m2", "FSE '27", "UTC", "research", "2027-02-15T23:59:59.000Z"),
        },
      ],
      config,
      "zh",
      { columns: 40, useColor: false },
    );
    const joined = receipt.join("\n");
    expect(joined).toContain("ISSTA '27 [科研]");
    expect(joined).toContain("原时区 AoE");
    expect(joined).toContain("FSE '27 [科研]");
    expect(joined).toContain("原时区 UTC");
    expect(joined).toContain("2027-02-15 23:59:59");
    expect(receipt.every((l) => Bun.stringWidth(l) <= 40)).toBe(true);

    // 40-col tree preview stacks local and source lines instead of putting them on one `local / source` line.
    const narrowState = createReviewState({
      note: null,
      create_project: {
        slug: "issta-2027",
        title: "ISSTA 2027",
        area_key: "research",
        notes: "",
        existing_seq_id: null,
      },
      create_tasks: [],
      update_tasks: [],
      create_milestones: [
        {
          area_key: "research",
          target_project_ref: "@issta-2027",
          venue: "ISSTA '27",
          phase: "abstract",
          deadline_at: "2027-01-09T11:59:59.000Z",
          timezone: "AoE",
        },
        {
          area_key: "research",
          target_project_ref: "@issta-2027",
          venue: "ISSTA '27",
          phase: "full",
          deadline_at: "2027-01-12T11:59:59.000Z",
          timezone: "AoE",
        },
      ],
    });
    for (const columns of [38, 40, 48, 60, 80]) {
      const narrowTree = renderReviewLines(narrowState, config, now, "zh", {
        columns,
        useColor: true,
      }).map(stripAnsi);
      expect(narrowTree.some((line) => line.includes("2027-01-08 23:59:59"))).toBe(true);
      expect(narrowTree.some((line) => line.includes("2027-01-11 23:59:59"))).toBe(true);
      expect(narrowTree.some((line) => line.includes("Enter 确认"))).toBe(true);
      expect(narrowTree.filter((line) => Bun.stringWidth(line) > columns)).toEqual([]);
    }
  });
});
