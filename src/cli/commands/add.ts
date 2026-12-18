import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { getAreaConfig, resolveAreaPrivacy } from "../../config/schema.ts";
import { openDatabase } from "../../core/db.ts";
import { addChecklistItem } from "../../core/repos/checklists.ts";
import { createNode, resolveNodeRef, resolveProjectRef } from "../../core/repos/nodes.ts";
import { parseTimeInput } from "../../core/services/time.ts";
import type { NodeType, PrivacyLevel } from "../../core/types.ts";
import {
  parseLinkSpec,
  parsePriorityAlias,
  parseQuickCapture,
  parseRecurrenceAlias,
  parseStatusAlias,
} from "../parser.ts";

function parseNodeType(raw: string): NodeType {
  const lower = raw.trim().toLowerCase();
  if (lower === "project" || lower === "stage" || lower === "task") {
    return lower;
  }
  throw new Error(`Invalid node type "${raw}". Expected project, stage, or task.`);
}

function parsePrivacy(raw: string): PrivacyLevel {
  const lower = raw.trim().toLowerCase();
  if (lower === "private" || lower === "public") {
    return lower;
  }
  throw new Error(`Invalid privacy "${raw}". Expected private or public.`);
}

export function runAddCommand(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      type: { type: "string", short: "t" },
      area: { type: "string", short: "a" },
      project: { type: "string", short: "p" },
      parent: { type: "string" },
      kind: { type: "string", short: "k" },
      priority: { type: "string", short: "P" },
      status: { type: "string", short: "s" },
      due: { type: "string", short: "d" },
      at: { type: "string" },
      defer: { type: "string" },
      ref: { type: "string" },
      slug: { type: "string" },
      privacy: { type: "string" },
      "wait-note": { type: "string" },
      every: { type: "string" },
      note: { type: "string" },
      tag: { type: "string", multiple: true },
      link: { type: "string", multiple: true },
      check: { type: "string", multiple: true },
      json: { type: "boolean", default: false },
    },
  });

  const rawText = positionals.join(" ").trim();
  if (!rawText) {
    throw new Error('Usage: slt add "<text>" [flags]');
  }

  const { config, paths } = loadConfig();
  const knownKinds = Object.keys(config.kinds);
  const parsed = parseQuickCapture(rawText, knownKinds);

  if (!parsed.title) {
    throw new Error("Task title cannot be empty after parsing inline tokens.");
  }

  const nodeType = values.type ? parseNodeType(values.type) : "task";
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    let parentId: string | null = null;
    const rawArea = values.area?.trim();
    let areaKey: string | undefined = rawArea
      ? (getAreaConfig(config, rawArea)?.key ?? rawArea)
      : undefined;

    if (values.parent) {
      const parentNode = resolveNodeRef(db, values.parent);
      if (!parentNode) {
        throw new Error(`Parent node not found: ${values.parent}`);
      }
      if (parentNode.node_type === "task") {
        throw new Error(`Parent node #${parentNode.seq_id} is a task and cannot have children.`);
      }
      if (areaKey && areaKey !== parentNode.area_key) {
        throw new Error(
          `Area "${areaKey}" conflicts with parent node #${parentNode.seq_id} area "${parentNode.area_key}".`,
        );
      }
      parentId = parentNode.id;
      areaKey = parentNode.area_key;
    } else if (values.project) {
      const projectNode = resolveProjectRef(db, values.project);
      if (!projectNode) {
        throw new Error(`Project not found: ${values.project}`);
      }
      if (areaKey && areaKey !== projectNode.area_key) {
        throw new Error(
          `Area "${areaKey}" conflicts with project @${projectNode.slug ?? projectNode.seq_id} area "${projectNode.area_key}".`,
        );
      }
      parentId = projectNode.id;
      areaKey = projectNode.area_key;
    } else if (parsed.targetRef) {
      const areaMatch = getAreaConfig(config, parsed.targetRef);
      if (areaMatch) {
        if (areaKey && areaKey !== areaMatch.key) {
          throw new Error(
            `Conflicting areas specified: --area "${areaKey}" and @${parsed.targetRef}.`,
          );
        }
        areaKey = areaMatch.key;
      } else {
        const projectNode = resolveProjectRef(db, parsed.targetRef);
        if (!projectNode) {
          throw new Error(`Unknown @target "${parsed.targetRef}" (no matching area or project).`);
        }
        if (nodeType === "project") {
          throw new Error("A project node cannot be nested under another project.");
        }
        if (areaKey && areaKey !== projectNode.area_key) {
          throw new Error(
            `Area "${areaKey}" conflicts with project @${projectNode.slug ?? projectNode.seq_id} area "${projectNode.area_key}".`,
          );
        }
        parentId = projectNode.id;
        areaKey = projectNode.area_key;
      }
    }

    const effectiveAreaKey = areaKey ?? config.general.default_area;
    const privacy = values.privacy
      ? parsePrivacy(values.privacy)
      : resolveAreaPrivacy(config, effectiveAreaKey);

    const priority = values.priority
      ? parsePriorityAlias(values.priority)
      : (parsed.priority ?? "med");
    const status = values.status ? parseStatusAlias(values.status) : (parsed.status ?? "backlog");
    const kind = values.kind?.trim() || parsed.kind || "misc";
    const dueAt = values.due ? parseTimeInput(values.due) : parsed.dueAt;
    const scheduledAt = values.at ? parseTimeInput(values.at) : parsed.scheduledAt;
    const deferUntil = values.defer ? parseTimeInput(values.defer) : parsed.deferUntil;
    const externalRef = values.ref?.trim() || parsed.externalRef;
    const recurrence = values.every ? parseRecurrenceAlias(values.every) : parsed.recurrence;
    const tags = Array.from(new Set([...parsed.tags, ...(values.tag ?? [])]));
    const links = (values.link ?? []).map(parseLinkSpec);

    const rawCheckItems = values.check ?? [];
    const checklistTitles = rawCheckItems.map((itemTitle) => {
      const trimmed = itemTitle.trim();
      if (!trimmed) {
        throw new Error("Checklist item title cannot be empty.");
      }
      return trimmed;
    });

    const createWithChecklists = db.transaction(() => {
      const node = createNode(db, {
        area_key: effectiveAreaKey,
        parent_id: parentId,
        node_type: nodeType,
        slug: values.slug ?? null,
        title: parsed.title,
        notes: values.note ?? "",
        kind,
        status,
        priority,
        privacy,
        external_ref: externalRef,
        blocker_note: values["wait-note"] ?? null,
        defer_until: deferUntil,
        due_at: dueAt,
        scheduled_at: scheduledAt,
        recurrence,
        tags,
        links,
      });

      const items = checklistTitles.map((itemTitle) => addChecklistItem(db, node.id, itemTitle));
      return { created: node, checklistItems: items };
    });

    const { created, checklistItems } = createWithChecklists();

    if (values.json) {
      console.log(JSON.stringify({ ...created, checklists: checklistItems }, null, 2));
      return;
    }

    const areaShort = getAreaConfig(config, created.area_key)?.short ?? created.area_key;
    const meta: string[] = [
      `kind:${created.kind}`,
      `prio:${created.priority}`,
      `status:${created.status}`,
      `privacy:${created.privacy}`,
    ];
    if (created.external_ref) meta.push(`ref:${created.external_ref}`);
    if (created.recurrence) meta.push(`+${created.recurrence}`);
    if (checklistItems.length > 0) meta.push(`checklist:${checklistItems.length}`);

    console.log(`Added #${created.seq_id} [${areaShort}] ${created.title}`);
    console.log(`  ${meta.join(" · ")}`);
  } finally {
    db.close();
  }
}
