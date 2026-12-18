import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { getAreaConfig } from "../../config/schema.ts";
import { openDatabase } from "../../core/db.ts";
import {
  countDeferredTasks,
  listBoardTasks,
  listNodes,
  listProjects,
  resolveNodeRef,
  resolveProjectRef,
} from "../../core/repos/nodes.ts";
import { formatCountdown } from "../../core/services/time.ts";
import type { NodeStatus, NodeType } from "../../core/types.ts";
import { parseStatusAlias } from "../parser.ts";

const STATUS_ICON: Record<NodeStatus, string> = {
  backlog: "○",
  in_progress: "●",
  waiting: "⏸",
  done: "✓",
};

function parseNodeType(raw: string): NodeType {
  const lower = raw.trim().toLowerCase();
  if (lower === "project" || lower === "stage" || lower === "task") {
    return lower;
  }
  throw new Error(`Invalid node type "${raw}". Expected project, stage, or task.`);
}

function formatScheduledLabel(iso: string | null): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  const hh = dt.getHours();
  const mm = dt.getMinutes();
  if (hh === 23 && mm === 59) {
    return ` at:${y}-${m}-${d}`;
  }
  return ` at:${y}-${m}-${d} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

export function runLsCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      area: { type: "string", short: "a" },
      project: { type: "string", short: "p" },
      scope: { type: "string" },
      status: { type: "string", short: "s" },
      kind: { type: "string", short: "k" },
      type: { type: "string", short: "t" },
      projects: { type: "boolean", default: false },
      deferred: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const rawArea = values.area?.trim();
    const areaKey = rawArea ? (getAreaConfig(config, rawArea)?.key ?? rawArea) : undefined;
    const nodeType = values.projects
      ? "project"
      : values.type
        ? parseNodeType(values.type)
        : "task";

    if (nodeType === "project") {
      const projects = listProjects(db, {
        areaKey,
        includeArchived: values.all,
      });
      if (values.json) {
        console.log(JSON.stringify(projects, null, 2));
        return;
      }
      if (projects.length === 0) {
        console.log("No projects found.");
        return;
      }
      for (const proj of projects) {
        const areaShort = getAreaConfig(config, proj.area_key)?.short ?? proj.area_key;
        const slugText = proj.slug ? `@${proj.slug}` : `#${proj.seq_id}`;
        console.log(
          `#${String(proj.seq_id).padEnd(3)} [${areaShort}] ${slugText}  ${proj.title} (${proj.privacy})`,
        );
      }
      return;
    }

    let scopeNodeId: string | undefined;
    if (values.scope) {
      const scopeNode = resolveNodeRef(db, values.scope);
      if (!scopeNode) {
        throw new Error(`Scope node not found: ${values.scope}`);
      }
      scopeNodeId = scopeNode.id;
    } else if (values.project) {
      const projectNode = resolveProjectRef(db, values.project);
      if (!projectNode) {
        throw new Error(`Project not found: ${values.project}`);
      }
      scopeNodeId = projectNode.id;
    }

    if (nodeType === "stage") {
      const status = values.status ? parseStatusAlias(values.status) : undefined;
      const stages = listNodes(db, {
        areaKey,
        scopeNodeId,
        nodeType: "stage",
        status,
        kind: values.kind?.trim() || undefined,
        includeArchived: values.all,
      });
      if (values.json) {
        console.log(JSON.stringify(stages, null, 2));
        return;
      }
      if (stages.length === 0) {
        console.log("No stages found.");
        return;
      }
      for (const stage of stages) {
        const areaShort = getAreaConfig(config, stage.area_key)?.short ?? stage.area_key;
        console.log(
          `#${String(stage.seq_id).padEnd(3)} [${areaShort}] ${STATUS_ICON[stage.status]} ${stage.title}`,
        );
      }
      return;
    }

    const status = values.status ? parseStatusAlias(values.status) : undefined;
    const includeDeferred = values.deferred || values.all;
    const tasks = listBoardTasks(db, {
      areaKey,
      scopeNodeId,
      status,
      kind: values.kind?.trim() || undefined,
      includeArchived: values.all,
      includeDeferred,
    });

    if (values.json) {
      console.log(JSON.stringify(tasks, null, 2));
      return;
    }

    const deferredHidden = includeDeferred ? 0 : countDeferredTasks(db, { areaKey, scopeNodeId });

    if (tasks.length === 0) {
      if (deferredHidden > 0) {
        console.log(`No active tasks (${deferredHidden} deferred; pass --deferred to show).`);
      } else {
        console.log("No tasks found.");
      }
      return;
    }

    for (const task of tasks) {
      const areaShort = getAreaConfig(config, task.area_key)?.short ?? task.area_key;
      const scopeLabel = task.project_slug ? ` @${task.project_slug}` : "";
      const checklistLabel =
        task.checklist_total > 0 ? ` [${task.checklist_done}/${task.checklist_total}]` : "";
      const atLabel = formatScheduledLabel(task.scheduled_at);
      const due = formatCountdown(task.due_at);
      const dueLabel = due.text ? ` due:${due.text}` : "";
      const blockerLabel = task.blocker_count > 0 ? ` blk:${task.blocker_count}` : "";
      console.log(
        `#${String(task.seq_id).padEnd(3)} ${STATUS_ICON[task.status]} [${areaShort}] #${task.kind} ${task.title}${scopeLabel}${checklistLabel}${atLabel}${dueLabel}${blockerLabel}`,
      );
    }

    if (deferredHidden > 0) {
      console.log(`\n(${deferredHidden} deferred task(s) hidden; pass --deferred to show)`);
    }
  } finally {
    db.close();
  }
}
