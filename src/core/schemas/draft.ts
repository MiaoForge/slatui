import { z } from "zod";

export const DraftChecklistItemSchema = z.union([
  z.string().min(1),
  z.object({
    title: z.string().min(1),
    done: z.boolean().optional(),
  }),
]);

export type DraftChecklistItem = z.infer<typeof DraftChecklistItemSchema>;

export function normalizeDraftChecklistItem(item: DraftChecklistItem): {
  title: string;
  done: boolean;
} {
  if (typeof item === "string") {
    return { title: item.trim(), done: false };
  }
  return { title: item.title.trim(), done: Boolean(item.done) };
}

export const WRITE_PLAN_SCHEMA_VERSION = 1;

export const StrictDraftChecklistItemSchema = z.union([
  z.string().trim().min(1),
  z
    .object({
      title: z.string().trim().min(1),
      done: z.boolean().optional(),
    })
    .strict(),
]);

export const DraftTaskSchema = z.object({
  client_id: z.string().min(1).optional(),
  title: z.string().min(1),
  area_key: z.string().min(1),
  target_project_ref: z.string().nullable().default(null),
  target_stage_title: z.string().nullable().default(null),
  kind: z.string().default("misc"),
  priority: z.enum(["low", "med", "high", "urgent"]).default("med"),
  status: z.enum(["backlog", "in_progress", "waiting"]).default("backlog"),
  due_at: z.string().nullable().default(null),
  scheduled_at: z.string().nullable().default(null),
  defer_until: z.string().nullable().default(null),
  external_ref: z.string().nullable().default(null),
  recurrence: z.enum(["daily", "weekly", "monthly", "yearly"]).nullable().default(null),
  blocker_note: z.string().nullable().default(null),
  notes: z.string().default(""),
  checklist: z.array(DraftChecklistItemSchema).default([]),
  blocked_by_refs: z.array(z.string().min(1)).default([]),
});

export const DraftMilestoneSchema = z.object({
  area_key: z.string().min(1),
  target_project_ref: z.string().nullable().default(null),
  venue: z.string().min(1),
  phase: z.enum([
    "abstract",
    "full",
    "rebuttal",
    "decision",
    "camera_ready",
    "release",
    "deadline",
    "custom",
  ]),
  deadline_at: z.string().min(1),
  timezone: z.string().default("local"),
});

export const ExpectedRefIdsSchema = z.object({
  projects: z.record(z.string(), z.string()).optional(),
  blockers: z.record(z.string(), z.string()).optional(),
});

export type ExpectedRefIds = z.infer<typeof ExpectedRefIdsSchema>;

export const DecomposeDraftSchema = z.object({
  summary: z.string().min(1),
  suggested_area: z.string().min(1),
  create_project: z
    .object({
      area_key: z.string().min(1),
      slug: z.string().min(1),
      title: z.string().min(1),
      notes: z.string().optional(),
      expected_project_id: z.string().nullable().optional(),
    })
    .nullable()
    .default(null),
  tasks: z.array(DraftTaskSchema).default([]),
  milestones: z.array(DraftMilestoneSchema).default([]),
  expected_refs: ExpectedRefIdsSchema.optional(),
});

// Strict model-facing schemas reject unknown/mixed keys (e.g. `date` / `time_window`).
export const DecomposeDraftModelSchema = z
  .object({
    summary: z.string().min(1),
    suggested_area: z.string().min(1),
    create_project: z
      .object({
        area_key: z.string().min(1),
        slug: z.string().min(1),
        title: z.string().min(1),
        notes: z.string().optional(),
      })
      .strict()
      .nullable()
      .default(null),
    tasks: z
      .array(
        DraftTaskSchema.omit({ client_id: true })
          .extend({ checklist: z.array(StrictDraftChecklistItemSchema).default([]) })
          .strict(),
      )
      .default([]),
    milestones: z.array(DraftMilestoneSchema.strict()).default([]),
  })
  .strict();

export const DailyTriageSchema = z.object({
  top_focus: z
    .array(
      z.object({
        seq_id: z.number().int().positive(),
        reason: z.string().min(1),
        next_action: z.string().min(1),
      }),
    )
    .max(3),
  warnings: z
    .array(
      z.object({
        severity: z.enum(["critical", "warning", "info"]),
        area_key: z.string(),
        message: z.string().min(1),
        seq_id: z.number().int().positive().nullable().default(null),
      }),
    )
    .max(5),
});

export const ChecklistSplitSchema = z.object({
  items: z.array(z.string().min(1)).min(1).max(8),
});

export const CardRevisionHexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "must be a 64-character SHA-256 hex digest");

export const UpdateTaskPatchSchema = z.object({
  title: z.string().optional(),
  status: z.enum(["backlog", "in_progress", "waiting", "done"]).optional(),
  priority: z.enum(["low", "med", "high", "urgent"]).optional(),
  blocker_note: z.string().nullable().optional(),
  due_at: z.string().nullable().optional(),
  defer_until: z.string().nullable().optional(),
  scheduled_at: z.string().nullable().optional(),
  notes: z.string().optional(),
  add_checklist: z.array(DraftChecklistItemSchema).optional(),
  add_blocked_by_refs: z.array(z.string().min(1)).optional(),
});

export const UpdateTaskProposalSchema = z.object({
  proposal_type: z.literal("update_task"),
  ref: z.string().min(1),
  target_id: z.string().min(1).optional(),
  expected_revision: CardRevisionHexSchema.optional(),
  expected_refs: ExpectedRefIdsSchema.optional(),
  patch: UpdateTaskPatchSchema,
});

export const WritePlanUpdateEntrySchema = z.object({
  ref: z.string().min(1),
  target_id: z.string().min(1).optional(),
  target_seq_id: z.number().int().positive().optional(),
  target_title: z.string().optional(),
  target_area_key: z.string().optional(),
  current_status: z.enum(["backlog", "in_progress", "waiting", "done"]).optional(),
  expected_revision: CardRevisionHexSchema.optional(),
  title: z.string().optional(),
  status: z.enum(["backlog", "in_progress", "waiting", "done"]).optional(),
  priority: z.enum(["low", "med", "high", "urgent"]).optional(),
  blocker_note: z.string().nullable().optional(),
  due_at: z.string().nullable().optional(),
  defer_until: z.string().nullable().optional(),
  scheduled_at: z.string().nullable().optional(),
  notes: z.string().optional(),
  add_checklist: z.array(DraftChecklistItemSchema).default([]),
  add_blocked_by_refs: z.array(z.string().min(1)).default([]),
});

export const WritePlanDraftSchema = z.object({
  schema_version: z.literal(WRITE_PLAN_SCHEMA_VERSION),
  proposal_type: z.literal("write_plan"),
  summary: z.string().min(1),
  suggested_area: z.string().min(1),
  note: z.string().nullable().default(null),
  create_project: z
    .object({
      area_key: z.string().min(1),
      slug: z.string().min(1),
      title: z.string().min(1),
      notes: z.string().default(""),
      existing_seq_id: z.number().int().positive().nullable().default(null),
      expected_project_id: z.string().nullable().optional(),
    })
    .nullable()
    .default(null),
  create_tasks: z.array(DraftTaskSchema).default([]),
  update_tasks: z.array(WritePlanUpdateEntrySchema).default([]),
  create_milestones: z.array(DraftMilestoneSchema).default([]),
  expected_refs: ExpectedRefIdsSchema.optional(),
});

export type DraftTask = z.infer<typeof DraftTaskSchema>;
export type DraftMilestone = z.infer<typeof DraftMilestoneSchema>;
export type DecomposeDraft = z.infer<typeof DecomposeDraftSchema>;
export type DailyTriage = z.infer<typeof DailyTriageSchema>;
export type ChecklistSplit = z.infer<typeof ChecklistSplitSchema>;
export type UpdateTaskProposal = z.infer<typeof UpdateTaskProposalSchema>;
export type WritePlanUpdateEntry = z.infer<typeof WritePlanUpdateEntrySchema>;
export type WritePlanDraft = z.infer<typeof WritePlanDraftSchema>;
