export {
  type ChecklistSplit,
  ChecklistSplitSchema,
  type DailyTriage,
  DailyTriageSchema,
  type DecomposeDraft,
  DecomposeDraftSchema,
  type DraftMilestone,
  DraftMilestoneSchema,
  type DraftTask,
  DraftTaskSchema,
  type UpdateTaskProposal,
  UpdateTaskProposalSchema,
} from "../core/schemas/draft.ts";

export type AiTaskRouteKey = "cli_nl" | "decompose" | "ingest" | "triage" | "report";
export type ExplicitRouteChoice = "local" | "cloud";
