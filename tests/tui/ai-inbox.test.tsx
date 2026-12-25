import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import type { ResolvedAiRoute } from "../../src/ai/router.ts";
import { PrivacyRouteError } from "../../src/ai/router.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { openDatabase } from "../../src/core/db.ts";
import { listChecklists } from "../../src/core/repos/checklists.ts";
import {
  createInboxDraft,
  getInboxDraftById,
  listInboxDrafts,
  updateInboxDraft,
} from "../../src/core/repos/inbox.ts";
import { createNode, getNodeById, listBoardTasks } from "../../src/core/repos/nodes.ts";
import type { DecomposeDraft } from "../../src/core/schemas/draft.ts";
import { App } from "../../src/tui/App.tsx";
import { type AiTuiRunners, defaultAiTuiRunners } from "../../src/tui/state/ai-runners.ts";

function fakeRoute(trust: "private" | "cloud", model = "qwen4-35b"): ResolvedAiRoute {
  return {
    profileName: trust === "private" ? "local_qwen" : "cloud_fast",
    profile: {
      protocol: trust === "private" ? "openai-compatible" : "openai",
      trust,
      model,
      base_url: "http://127.0.0.1:8184/v1",
    },
    requiredPrivacy: trust === "private" ? "private" : "public",
    trust,
    reason: "test",
  };
}

function sampleDraft(summary: string, taskTitle: string, areaKey = "research"): DecomposeDraft {
  return {
    summary,
    suggested_area: areaKey,
    create_project: null,
    tasks: [
      {
        title: taskTitle,
        area_key: areaKey,
        target_project_ref: null,
        target_stage_title: null,
        kind: "exp",
        priority: "high",
        status: "backlog",
        due_at: null,
        scheduled_at: null,
        defer_until: null,
        external_ref: null,
        recurrence: null,
        blocker_note: null,
        notes: "",
        checklist: ["Step one"],
        blocked_by_refs: [],
      },
    ],
    milestones: [],
  };
}

function makeMockRunners(overrides: Partial<AiTuiRunners> = {}): AiTuiRunners {
  return {
    async ask() {
      return "Read-only result";
    },
    async decompose(_db, _config, rawText, opts) {
      return {
        draft: sampleDraft(`Parsed: ${rawText}`, "Decomposed task", opts?.areaKey ?? "research"),
        route: fakeRoute(opts?.explicitRoute === "cloud" ? "cloud" : "private"),
        layer: 1,
      };
    },
    async parseDraft(db, _config, draftId) {
      const payload = sampleDraft("Parsed via p", "Task from unparsed draft", "research");
      return updateInboxDraft(db, draftId, {
        area_key: "research",
        route_used: "private",
        model_used: "qwen4-35b",
        parse_state: "parsed",
        parsed_payload: payload as unknown as Record<string, unknown>,
      });
    },
    async checklistSplit() {
      return {
        result: { items: ["Prepare script", "Run benchmark"] },
        route: fakeRoute("private"),
        layer: 1,
      };
    },
    async dailyTriage() {
      return {
        triage: {
          top_focus: [{ seq_id: 1, reason: "Top deadline", next_action: "Finish eval" }],
          warnings: [
            { severity: "critical", area_key: "research", message: "DDL soon", seq_id: 1 },
          ],
        },
        cached: false,
        route: fakeRoute("private"),
      };
    },
    ...overrides,
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("tui/AI & Inbox headless interactions", () => {
  test("[4] Inbox renders wide/narrow, toggles raw, edits area, parses, accepts decompose & update_task, discards last item cleanly", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const existing = createNode(db, {
        area_key: "research",
        node_type: "task",
        title: "Existing task",
        status: "backlog",
        priority: "low",
      });

      const d1 = createInboxDraft(db, {
        area_key: "research",
        source: "pipe",
        route_used: "private",
        model_used: "qwen4-35b",
        parse_state: "unparsed",
        raw_text: "raw email body line 1\nsecond line detail",
      });
      const d2 = createInboxDraft(db, {
        area_key: "research",
        source: "manual",
        route_used: "private",
        model_used: "qwen4-35b",
        parse_state: "parsed",
        raw_text: `update #${existing.seq_id}`,
        parsed_payload: {
          proposal_type: "update_task",
          ref: `#${existing.seq_id}`,
          patch: { status: "in_progress", priority: "urgent", add_checklist: ["Verify"] },
        },
      });
      const d3 = createInboxDraft(db, {
        area_key: "life",
        source: "clipboard",
        route_used: "private",
        parse_state: "unparsed",
        raw_text: "discard me",
      });

      const wide = await testRender(
        <App
          db={db}
          dbPath=":memory:"
          config={config}
          aiRunners={makeMockRunners()}
          onQuit={() => {}}
        />,
        { width: 140, height: 40, kittyKeyboard: true },
      );
      try {
        const step = async (fn: () => void) => {
          await act(async () => {
            fn();
          });
          await wide.renderOnce();
        };

        await step(() => wide.mockInput.pressKey("4"));
        const inboxFrame = wide.captureCharFrame();
        expect(inboxFrame).toContain("Inbox Drafts (3 pending)");
        expect(inboxFrame).toContain("Preview");

        // Top pending item is d3 (newest); discard last item scenario: navigate to index 2 (d1)
        await step(() => wide.mockInput.pressKey("k"));
        await step(() => wide.mockInput.pressKey("k"));
        // Toggle raw view
        await step(() => wide.mockInput.pressKey("r"));
        expect(wide.captureCharFrame()).toContain("Raw Input");
        await step(() => wide.mockInput.pressKey("r"));

        // Edit area on d1
        await step(() => wide.mockInput.pressKey("e"));
        await step(() => wide.mockInput.typeText("oss"));
        await step(() => wide.mockInput.pressEnter());
        expect(getInboxDraftById(db, d1.id)?.area_key).toBe("oss");

        // Parse d1 via p
        await step(() => wide.mockInput.pressKey("p"));
        await flushMicrotasks();
        await wide.renderOnce();
        expect(getInboxDraftById(db, d1.id)?.parse_state).toBe("parsed");
        expect(wide.captureCharFrame()).toContain("Parsed via p");

        // Accept parsed decompose draft d1
        await step(() => wide.mockInput.pressKey("y"));
        expect(getInboxDraftById(db, d1.id)?.status).toBe("accepted");
        expect(listBoardTasks(db).some((t) => t.title === "Task from unparsed draft")).toBe(true);

        // After accepting last item (index 2 -> length 2), i (up) must move up cleanly to index 0 (d3)
        await step(() => wide.mockInput.pressKey("i"));
        await step(() => wide.mockInput.pressKey("d"));
        expect(getInboxDraftById(db, d3.id)?.status).toBe("discarded");

        // Remaining pending draft is d2 (update_task proposal); accept with y
        await step(() => wide.mockInput.pressKey("y"));
        expect(getInboxDraftById(db, d2.id)?.status).toBe("accepted");
        const updatedExisting = getNodeById(db, existing.id);
        expect(updatedExisting?.status).toBe("in_progress");
        expect(updatedExisting?.priority).toBe("urgent");
        expect(listChecklists(db, existing.id)).toHaveLength(1);
        expect(listInboxDrafts(db, { status: "pending" })).toHaveLength(0);
      } finally {
        wide.renderer.destroy();
      }

      // Narrow layout smoke
      createInboxDraft(db, {
        area_key: "research",
        source: "pipe",
        parse_state: "unparsed",
        raw_text: "narrow draft",
      });
      const narrow = await testRender(
        <App
          db={db}
          dbPath=":memory:"
          config={config}
          aiRunners={makeMockRunners()}
          onQuit={() => {}}
        />,
        { width: 85, height: 30, kittyKeyboard: true },
      );
      try {
        await act(async () => narrow.mockInput.pressKey("4"));
        await narrow.renderOnce();
        expect(narrow.captureCharFrame()).toContain("narrow draft");
        await act(async () => narrow.mockInput.pressTab());
        await narrow.renderOnce();
        expect(narrow.captureCharFrame()).toContain("Unparsed draft");
      } finally {
        narrow.renderer.destroy();
      }
    } finally {
      db.close();
    }
  });

  test("AI Decompose overlay supports Tab route toggle, apply, save to Inbox, PrivacyRouteError fail-closed, and Esc abort", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    let capturedAbort: AbortSignal | undefined;
    let rejectPending: ((err: Error) => void) | null = null;
    let mode: "ok" | "privacy" | "hang" = "ok";

    const runners = makeMockRunners({
      async decompose(_db, _cfg, rawText, opts) {
        capturedAbort = opts?.abortSignal;
        if (mode === "privacy") {
          throw new PrivacyRouteError(
            "Fail-closed privacy guard: no private profile available. Refusing to route to cloud.",
          );
        }
        if (mode === "hang") {
          return new Promise((_, reject) => {
            rejectPending = reject;
            opts?.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return {
          draft: sampleDraft(`Summary: ${rawText}`, "Generated task", "research"),
          route: fakeRoute(opts?.explicitRoute === "cloud" ? "cloud" : "private"),
          layer: 1,
        };
      },
    });

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} aiRunners={runners} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void) => {
        await act(async () => {
          fn();
        });
        await setup.renderOnce();
      };

      // Open with Ctrl+K, toggle route LOCAL -> CLOUD -> LOCAL
      await step(() => setup.mockInput.pressKey("k", { ctrl: true }));
      expect(setup.captureCharFrame()).toContain("[LOCAL · PRIVATE]");
      await step(() => setup.mockInput.pressTab());
      expect(setup.captureCharFrame()).toContain("[CLOUD · PUBLIC]");
      await step(() => setup.mockInput.pressTab());
      expect(setup.captureCharFrame()).toContain("[LOCAL · PRIVATE]");

      // Decompose and apply directly to Board; Tab in preview must not flip route badge
      await step(() => setup.mockInput.typeText("run cvpr ablations"));
      await step(() => setup.mockInput.pressEnter());
      await flushMicrotasks();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Generated task");
      await step(() => setup.mockInput.pressTab());
      expect(setup.captureCharFrame()).toContain("[LOCAL · PRIVATE]");
      await step(() => setup.mockInput.pressEnter());
      expect(listBoardTasks(db).some((t) => t.title === "Generated task")).toBe(true);

      // Save to Inbox via Ctrl+I
      await step(() => setup.mockInput.pressKey("k", { ctrl: true }));
      await step(() => setup.mockInput.typeText("draft to inbox"));
      await step(() => setup.mockInput.pressEnter());
      await flushMicrotasks();
      await setup.renderOnce();
      await step(() => setup.mockInput.pressKey("i", { ctrl: true }));
      expect(listInboxDrafts(db, { status: "pending" })).toHaveLength(1);

      // PrivacyRouteError stays fail-closed on LOCAL
      mode = "privacy";
      await step(() => setup.mockInput.pressKey("k", { ctrl: true }));
      await step(() => setup.mockInput.typeText("secret notes"));
      await step(() => setup.mockInput.pressEnter());
      await flushMicrotasks();
      await setup.renderOnce();
      const errFrame = setup.captureCharFrame();
      expect(errFrame).toContain("[LOCAL · PRIVATE]");
      expect(errFrame).toContain("Fail-closed");
      await step(() => setup.mockInput.pressEscape());
      await step(() => setup.mockInput.pressEscape());

      // Esc during loading aborts signal
      mode = "hang";
      await step(() => setup.mockInput.pressKey("k", { ctrl: true }));
      await step(() => setup.mockInput.typeText("slow request"));
      await step(() => setup.mockInput.pressEnter());
      expect(capturedAbort?.aborted).toBe(false);
      await step(() => setup.mockInput.pressEscape());
      expect(capturedAbort?.aborted).toBe(true);
      if (rejectPending) {
        await flushMicrotasks();
      }
      expect(setup.captureCharFrame()).toContain("Enter:decompose");
    } finally {
      setup.renderer.destroy();
      db.close();
    }
  });

  test("DetailOverlay C splits checklist and y appends items; Radar t opens Triage, r refreshes, Enter jumps to Board", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    let triageRefreshCalls = 0;

    const runners = makeMockRunners({
      async dailyTriage(_db, _cfg, opts) {
        if (opts?.refresh) triageRefreshCalls += 1;
        return {
          triage: {
            top_focus: [{ seq_id: target.seq_id, reason: "Urgent paper", next_action: "Run eval" }],
            warnings: [
              {
                severity: "warning",
                area_key: "research",
                message: "Check GPU quota",
                seq_id: target.seq_id,
              },
            ],
          },
          cached: !opts?.refresh,
          route: opts?.refresh ? fakeRoute("private") : null,
        };
      },
    });

    createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Other card",
      priority: "urgent",
    });
    const target = createNode(db, {
      area_key: "research",
      node_type: "task",
      title: "Target triage task",
      priority: "low",
    });

    const setup = await testRender(
      <App db={db} dbPath=":memory:" config={config} aiRunners={runners} onQuit={() => {}} />,
      { width: 140, height: 40, kittyKeyboard: true },
    );

    try {
      const step = async (fn: () => void) => {
        await act(async () => {
          fn();
        });
        await setup.renderOnce();
      };

      await setup.renderOnce();
      // Open DetailOverlay on first card, press C to AI split, y to append
      await step(() => setup.mockInput.pressEnter());
      await step(() => setup.mockInput.pressKey("C", { shift: true }));
      await flushMicrotasks();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Prepare script");
      await step(() => setup.mockInput.pressKey("y"));
      await step(() => setup.mockInput.pressEscape());

      const firstCard = listBoardTasks(db).find((t) => t.title === "Other card");
      expect(firstCard).toBeDefined();
      if (firstCard) {
        expect(listChecklists(db, firstCard.id).map((c) => c.title)).toEqual([
          "Prepare script",
          "Run benchmark",
        ]);
        await step(() => setup.mockInput.pressKey("u"));
        expect(listChecklists(db, firstCard.id)).toHaveLength(0);
        expect(getNodeById(db, firstCard.id)?.title).toBe("Other card");
      }

      // Radar -> t (Triage) -> r (refresh) -> Enter (jump to Target triage task)
      await step(() => setup.mockInput.pressKey("3"));
      await step(() => setup.mockInput.pressKey("t"));
      await flushMicrotasks();
      await setup.renderOnce();
      const triageFrame = setup.captureCharFrame();
      expect(triageFrame).toContain("Daily Triage");
      expect(triageFrame).toContain("Urgent paper");
      expect(triageFrame).toContain("Check GPU quota");

      await step(() => setup.mockInput.pressKey("r"));
      await flushMicrotasks();
      await setup.renderOnce();
      expect(triageRefreshCalls).toBe(1);

      await step(() => setup.mockInput.pressEnter());
      // Pressing Enter right after jump should open DetailOverlay for the focused target task
      await step(() => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain(`#${target.seq_id} Target triage task`);
    } finally {
      setup.renderer.destroy();
      db.close();
    }
  });

  test("editing area on parsed draft updates preview & accepted area; failed reparse preserves valid payload", async () => {
    const config = ConfigSchema.parse({});
    const db = openDatabase({ dbPath: ":memory:" });
    try {
      const payload = sampleDraft("Cross-area candidate", "Moved task", "research");
      const draft = createInboxDraft(db, {
        area_key: "research",
        source: "manual",
        route_used: "private",
        model_used: "qwen4-35b",
        parse_state: "parsed",
        raw_text: "move to oss",
        parsed_payload: payload as unknown as Record<string, unknown>,
      });

      const setup = await testRender(
        <App
          db={db}
          dbPath=":memory:"
          config={config}
          aiRunners={makeMockRunners()}
          onQuit={() => {}}
        />,
        { width: 140, height: 40, kittyKeyboard: true },
      );
      try {
        const step = async (fn: () => void) => {
          await act(async () => {
            fn();
          });
          await setup.renderOnce();
        };

        await step(() => setup.mockInput.pressKey("4"));
        expect(setup.captureCharFrame()).toContain("[RES]");
        await step(() => setup.mockInput.pressKey("e"));
        await step(() => setup.mockInput.typeText("oss"));
        await step(() => setup.mockInput.pressEnter());
        expect(setup.captureCharFrame()).toContain("[OSS]");
        await step(() => setup.mockInput.pressKey("y"));

        const created = listBoardTasks(db).find((t) => t.title === "Moved task");
        expect(created?.area_key).toBe("oss");
      } finally {
        setup.renderer.destroy();
      }

      // Reparse failure on an already-parsed draft must keep parse_state='parsed' and payload intact.
      const brokenConfig = ConfigSchema.parse({
        ai: {
          default_privacy: "private",
          default_private_profile: "missing_profile",
          profiles: {},
        },
      });
      const stillParsed = createInboxDraft(db, {
        area_key: "research",
        source: "manual",
        route_used: "private",
        model_used: "qwen4-35b",
        parse_state: "parsed",
        raw_text: "keep me intact",
        parsed_payload: payload as unknown as Record<string, unknown>,
      });
      await expect(
        defaultAiTuiRunners.parseDraft(db, brokenConfig, stillParsed.id),
      ).rejects.toThrow(/No private AI profile/);
      const reloaded = getInboxDraftById(db, stillParsed.id);
      expect(reloaded?.parse_state).toBe("parsed");
      expect(reloaded?.parsed_payload.summary).toBe("Cross-area candidate");

      // Sanity check unused draft var kept clear
      expect(getInboxDraftById(db, draft.id)?.status).toBe("accepted");
    } finally {
      db.close();
    }
  });
});

test("narrow Enter reviews first, v edits selection, undo restores draft, Ctrl+S saves multiline input offline", async () => {
  const db = openDatabase({ dbPath: ":memory:" });
  const payload = sampleDraft("Review", "First");
  payload.tasks.push(...sampleDraft("Review", "Second").tasks);
  const original = createInboxDraft(db, {
    source: "manual",
    parse_state: "parsed",
    raw_text: "original",
    parsed_payload: payload,
  });
  const setup = await testRender(
    <App
      db={db}
      dbPath=":memory:"
      config={ConfigSchema.parse({})}
      aiRunners={makeMockRunners()}
      onQuit={() => {}}
    />,
    { width: 80, height: 24, kittyKeyboard: true },
  );
  const key = async (name: string, mods = {}) => {
    await act(async () =>
      name === "return" ? setup.mockInput.pressEnter(mods) : setup.mockInput.pressKey(name, mods),
    );
    await setup.renderOnce();
  };
  try {
    await key("4");
    await key("return");
    expect(getInboxDraftById(db, original.id)?.status).toBe("pending");
    expect(setup.captureCharFrame()).toContain("First");
    await key("v");
    await key(" ");
    await key("j");
    await key("e");
    await key("x");
    await key("return");
    await key("s");
    await key("return");
    expect(listBoardTasks(db).map((t) => t.title)).toEqual(["Secondx"]);
    await key("u");
    expect(getInboxDraftById(db, original.id)?.status).toBe("pending");
    await key("k", { ctrl: true });
    await key("a");
    await key("return", { shift: true });
    await key("b");
    await key("s", { ctrl: true });
    expect(listInboxDrafts(db).map((d) => d.raw_text)).toContain("a\nb");
    await key("k", { ctrl: true });
    await key("r", { ctrl: true });
    await key("a");
    await key("return");
    await flushMicrotasks();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Read-only result");
    expect(listBoardTasks(db)).toHaveLength(0);
  } finally {
    await setup.dispose();
    db.close();
  }
});
