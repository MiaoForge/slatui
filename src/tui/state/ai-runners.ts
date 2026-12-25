import type { Database } from "bun:sqlite";
import type { ExplicitRouteChoice } from "../../ai/schemas.ts";
import type {
  ChecklistSplitResult,
  DailyTriageResult,
  DecomposeResult,
} from "../../ai/workflows.ts";
import type { SlatuiConfig } from "../../config/schema.ts";
import {
  getInboxDraftById,
  type InboxDraftRecord,
  updateInboxDraft,
} from "../../core/repos/inbox.ts";

export interface AiTuiRunners {
  ask: (
    db: Database,
    config: SlatuiConfig,
    question: string,
    opts: {
      areaKey?: string;
      scopeNodeId?: string;
      explicitRoute: ExplicitRouteChoice;
      abortSignal: AbortSignal;
    },
  ) => Promise<string>;
  decompose: (
    db: Database,
    config: SlatuiConfig,
    rawText: string,
    opts?: {
      explicitRoute?: ExplicitRouteChoice;
      areaKey?: string;
      scopeNodeId?: string;
      abortSignal?: AbortSignal;
    },
  ) => Promise<DecomposeResult>;
  parseDraft: (
    db: Database,
    config: SlatuiConfig,
    draftId: string,
    opts?: {
      explicitRoute?: ExplicitRouteChoice;
      abortSignal?: AbortSignal;
    },
  ) => Promise<InboxDraftRecord>;
  checklistSplit: (
    db: Database,
    config: SlatuiConfig,
    nodeId: string,
    opts?: {
      explicitRoute?: ExplicitRouteChoice;
      abortSignal?: AbortSignal;
    },
  ) => Promise<ChecklistSplitResult>;
  dailyTriage: (
    db: Database,
    config: SlatuiConfig,
    opts?: {
      refresh?: boolean;
      areaKey?: string;
      explicitRoute?: ExplicitRouteChoice;
      abortSignal?: AbortSignal;
    },
  ) => Promise<DailyTriageResult>;
}

/**
 * Lazy-loading default AI runners so `src/tui/` never statically imports
 * `ai` / `@ai-sdk/*` at TUI startup.
 */
export const defaultAiTuiRunners: AiTuiRunners = {
  async ask(db, config, question, opts) {
    const { runNaturalLanguageCli } = await import("../../ai/workflows.ts");
    return (
      await runNaturalLanguageCli(db, config, question, {
        ...opts,
        readOnly: true,
        enableTerminalResults: true,
      })
    ).text;
  },
  async decompose(db, config, rawText, opts = {}) {
    const { runDecompose } = await import("../../ai/workflows.ts");
    return runDecompose(db, config, rawText, {
      task: "decompose",
      explicitRoute: opts.explicitRoute,
      areaKey: opts.areaKey,
      scopeNodeId: opts.scopeNodeId,
      abortSignal: opts.abortSignal,
    });
  },

  async parseDraft(db, config, draftId, opts = {}) {
    const draft = getInboxDraftById(db, draftId);
    if (!draft) {
      throw new Error(`Inbox draft not found: ${draftId}`);
    }
    const { runDecompose } = await import("../../ai/workflows.ts");
    try {
      const res = await runDecompose(db, config, draft.raw_text, {
        task: "ingest",
        explicitRoute: opts.explicitRoute ?? "local",
        areaKey: draft.area_key ?? undefined,
        abortSignal: opts.abortSignal,
      });
      return updateInboxDraft(db, draftId, {
        area_key: draft.area_key ?? res.draft.tasks[0]?.area_key ?? res.draft.suggested_area,
        route_used: res.route.trust,
        model_used: res.route.profile.model,
        parse_state: "parsed",
        parsed_payload: res.draft as unknown as Record<string, unknown>,
      });
    } catch (error) {
      if (opts.abortSignal?.aborted) {
        throw error;
      }
      // Preserve an existing valid parsed draft if re-parsing fails offline.
      if (draft.parse_state !== "parsed") {
        const message = error instanceof Error ? error.message : String(error);
        updateInboxDraft(db, draftId, {
          parse_state: "failed",
          parsed_payload: { error: message },
        });
      }
      throw error;
    }
  },

  async checklistSplit(db, config, nodeId, opts = {}) {
    const { runChecklistSplit } = await import("../../ai/workflows.ts");
    return runChecklistSplit(db, config, nodeId, {
      explicitRoute: opts.explicitRoute,
      abortSignal: opts.abortSignal,
    });
  },

  async dailyTriage(db, config, opts = {}) {
    const { runDailyTriage } = await import("../../ai/workflows.ts");
    return runDailyTriage(db, config, {
      refresh: opts.refresh,
      areaKey: opts.areaKey,
      explicitRoute: opts.explicitRoute,
      abortSignal: opts.abortSignal,
    });
  },
};
