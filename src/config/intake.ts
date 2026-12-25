import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { resolvePaths } from "./paths.ts";

export const IntakeSlotSchema = z.object({
  label_zh: z.string().min(1),
  label_en: z.string().min(1),
  required: z.boolean().default(false),
  ask_if_missing: z.boolean().default(false),
  allow_tbd: z.boolean().default(true),
  ask_zh: z.string().default(""),
  ask_en: z.string().default(""),
});

export const IntakeArchetypeSchema = z.object({
  label_zh: z.string().min(1),
  label_en: z.string().min(1),
  description: z.string().min(1),
  default_kind: z.string().min(1),
  default_area: z.string().min(1).optional(),
  default_shape: z.enum(["single_card", "tree"]),
  slots: z.record(z.string(), IntakeSlotSchema),
});

export const IntakeStructureSchema = z.object({
  single_event_as_checklist: z.boolean().default(true),
  multi_task_mode: z.enum(["tree", "flat"]).default("tree"),
  unrelated_tasks_mode: z.enum(["standalone", "tree"]).default("standalone"),
});

export const IntakeSpecSchema = z.object({
  version: z.literal(1),
  max_clarify_rounds: z.number().int().min(0).max(5).default(3),
  structure: IntakeStructureSchema.default({
    single_event_as_checklist: true,
    multi_task_mode: "tree",
    unrelated_tasks_mode: "standalone",
  }),
  archetypes: z.record(z.string(), IntakeArchetypeSchema),
});

export type IntakeSlotSpec = z.infer<typeof IntakeSlotSchema>;
export type IntakeArchetypeSpec = z.infer<typeof IntakeArchetypeSchema>;
export type IntakeStructureSpec = z.infer<typeof IntakeStructureSchema>;
export type IntakeSpec = z.infer<typeof IntakeSpecSchema>;

export const DEFAULT_INTAKE_YAML = `# slatui declarative intake specification (intake.yaml)
# Controls task archetypes, required/optional slots, clarification questions, and card/tree compilation.
version: 1
max_clarify_rounds: 3

structure:
  single_event_as_checklist: true
  multi_task_mode: tree       # tree | flat
  unrelated_tasks_mode: standalone # standalone | tree

archetypes:
  event:
    label_zh: "会议与验收"
    label_en: "Event & Meeting"
    description: "Meetings, reviews, defenses, talks, or scheduled events with optional prep checklist."
    default_kind: meet
    default_shape: single_card
    slots:
      title:
        label_zh: "事项"
        label_en: "Title"
        required: true
        ask_if_missing: true
        allow_tbd: false
        ask_zh: "这场会议或活动叫什么？"
        ask_en: "What is the title of this meeting or event?"
      area:
        label_zh: "领域"
        label_en: "Area"
        required: true
        ask_if_missing: true
        allow_tbd: false
        ask_zh: "归属哪个领域（科研 / 开源 / 生活）？"
        ask_en: "Which area does this belong to (Research / OSS / Life)?"
      date:
        label_zh: "日期"
        label_en: "Date"
        required: true
        ask_if_missing: true
        allow_tbd: true
        ask_zh: "大概定在哪一天？（不确定可回「待定」）"
        ask_en: "Which date is this on? (reply 'TBD' if unsure)"
      time_window:
        label_zh: "时段"
        label_en: "Time"
        required: false
        ask_if_missing: true
        allow_tbd: true
        ask_zh: "具体几点或上午/下午、线上还是线下？（不确定可回「待定」）"
        ask_en: "What time / format (online or in-person)? (reply 'TBD' if unsure)"
      location_or_format:
        label_zh: "地点或形式"
        label_en: "Location / format"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "线上还是线下？在哪个会议室或链接？"
        ask_en: "Online or in-person, and what location or link?"
      prep_steps:
        label_zh: "准备清单"
        label_en: "Prep steps"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "会前需要准备哪些材料或步骤？哪些已经完成了？"
        ask_en: "Any prep materials/steps needed, and are any already done?"
      blocker:
        label_zh: "等待项"
        label_en: "Blocker"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "目前在等待谁或哪件事？"
        ask_en: "Who or what is this currently waiting on?"

  deliverable:
    label_zh: "科研与工程任务"
    label_en: "Research & Engineering Task"
    description: "Concrete research experiments, writing, PRs, reviews, or engineering deliverables."
    default_kind: exp
    default_shape: single_card
    slots:
      title:
        label_zh: "任务"
        label_en: "Title"
        required: true
        ask_if_missing: true
        allow_tbd: false
        ask_zh: "这项任务要做什么？"
        ask_en: "What is the task title?"
      area:
        label_zh: "领域"
        label_en: "Area"
        required: true
        ask_if_missing: true
        allow_tbd: false
        ask_zh: "归属哪个领域（科研 / 开源 / 生活）？"
        ask_en: "Which area does this belong to (Research / OSS / Life)?"
      scope:
        label_zh: "范围与产出"
        label_en: "Scope"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "具体要做哪些内容或最终产出是什么？（如实验结果 / 对比纪要 / PR）"
        ask_en: "What is the concrete scope or expected deliverable?"
      due_date:
        label_zh: "截止日期"
        label_en: "Due date"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "截止日期是什么时候？（不确定可回「待定」）"
        ask_en: "What is the target due date? (reply 'TBD' if unsure)"
      project_ref:
        label_zh: "所属项目"
        label_en: "Project"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "要挂到哪个已有项目下吗？"
        ask_en: "Should this attach to an existing project?"

  plan:
    label_zh: "多任务树形计划"
    label_en: "Multi-Task Tree Plan"
    description: "Multi-step initiative or plan compiled into a Project -> Stage -> Task tree."
    default_kind: misc
    default_shape: tree
    slots:
      project_title:
        label_zh: "项目名称"
        label_en: "Project"
        required: true
        ask_if_missing: true
        allow_tbd: false
        ask_zh: "这组任务的共同项目/主题叫什么？"
        ask_en: "What is the overall project/topic name for this plan?"
      area:
        label_zh: "领域"
        label_en: "Area"
        required: true
        ask_if_missing: true
        allow_tbd: false
        ask_zh: "归属哪个领域（科研 / 开源 / 生活）？"
        ask_en: "Which area does this belong to (Research / OSS / Life)?"
      tasks:
        label_zh: "子任务"
        label_en: "Subtasks"
        required: true
        ask_if_missing: true
        allow_tbd: false
        ask_zh: "需要拆成哪几个关键子任务？各自大致时间是？"
        ask_en: "What key subtasks should this plan include and their rough dates?"
      deadline:
        label_zh: "整体截止"
        label_en: "Deadline"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "整体有没有硬性截止日（里程碑）？（没有可回「无」）"
        ask_en: "Is there an overall hard deadline / milestone? (reply 'none' if not)"

  chore:
    label_zh: "日常事务"
    label_en: "Daily Chore"
    description: "Quick personal errands, bills, appointments, or recurring chores."
    default_kind: errand
    default_area: life
    default_shape: single_card
    slots:
      title:
        label_zh: "事务"
        label_en: "Title"
        required: true
        ask_if_missing: true
        allow_tbd: false
        ask_zh: "要记哪件日常事务？"
        ask_en: "What chore or errand should be recorded?"
      area:
        label_zh: "领域"
        label_en: "Area"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "归属哪个领域（科研 / 开源 / 生活）？"
        ask_en: "Which area does this belong to (Research / OSS / Life)?"
      date:
        label_zh: "日期"
        label_en: "Date"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "打算哪天处理？"
        ask_en: "When do you plan to do this?"
      recurrence:
        label_zh: "重复周期"
        label_en: "Recurrence"
        required: false
        ask_if_missing: false
        allow_tbd: true
        ask_zh: "是否需要按天/周/月/年重复？"
        ask_en: "Should this repeat daily, weekly, monthly, or yearly?"
`;

export function parseIntakeYaml(rawYaml: string, sourceLabel = "intake.yaml"): IntakeSpec {
  let parsed: unknown;
  try {
    parsed = parseYaml(rawYaml);
  } catch (error) {
    throw new Error(
      `Failed to parse YAML in ${sourceLabel}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const result = IntakeSpecSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid intake spec in ${sourceLabel}: ${issues}`);
  }
  return result.data;
}

export function loadIntakeSpec(
  specFile?: string,
  env: NodeJS.ProcessEnv = process.env,
): { spec: IntakeSpec; path: string; exists: boolean } {
  const targetPath = specFile?.trim() || resolvePaths(env).intakeSpecFile;
  if (!existsSync(targetPath)) {
    return {
      spec: parseIntakeYaml(DEFAULT_INTAKE_YAML, "default intake.yaml"),
      path: targetPath,
      exists: false,
    };
  }
  const raw = readFileSync(targetPath, "utf8");
  return {
    spec: parseIntakeYaml(raw, targetPath),
    path: targetPath,
    exists: true,
  };
}
