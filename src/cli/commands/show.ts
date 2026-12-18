import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { getAreaConfig } from "../../config/schema.ts";
import { openDatabase } from "../../core/db.ts";
import { getNodeDetail, resolveNodeRef } from "../../core/repos/nodes.ts";
import { formatLocalDateTime, formatWaitingDuration } from "../../core/services/time.ts";

export function runShowCommand(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
    },
  });

  const ref = positionals[0];
  if (!ref) {
    throw new Error("Usage: slt show <#id|slug> [--json]");
  }

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    const node = resolveNodeRef(db, ref);
    if (!node) {
      throw new Error(`Node not found: ${ref}`);
    }

    const detail = getNodeDetail(db, node.id);
    if (!detail) {
      throw new Error(`Node not found: ${ref}`);
    }

    if (values.json) {
      console.log(JSON.stringify(detail, null, 2));
      return;
    }

    const areaCfg = getAreaConfig(config, node.area_key);
    const pathParts = [
      areaCfg?.label ?? node.area_key,
      ...detail.ancestors.map((a) => (a.slug ? `@${a.slug}` : a.title)),
    ];

    console.log(`#${node.seq_id} ${node.title}`);
    console.log(`path:      ${pathParts.join(" / ")}`);
    console.log(`type:      ${node.node_type}${node.slug ? ` (@${node.slug})` : ""}`);
    console.log(`status:    ${node.status}`);
    console.log(`kind:      ${node.kind}`);
    console.log(`priority:  ${node.priority}`);
    console.log(`privacy:   ${node.privacy}`);
    if (node.external_ref) console.log(`ref:       ${node.external_ref}`);
    if (node.due_at) console.log(`due:       ${formatLocalDateTime(node.due_at)}`);
    if (node.scheduled_at) console.log(`at:        ${formatLocalDateTime(node.scheduled_at)}`);
    if (node.defer_until) console.log(`defer:     ${formatLocalDateTime(node.defer_until)}`);
    if (node.recurrence) console.log(`repeat:    ${node.recurrence}`);
    if (node.waiting_since) {
      console.log(`waiting:   ${formatWaitingDuration(node.waiting_since)}`);
    }
    if (node.blocker_note) console.log(`blocker:   ${node.blocker_note}`);
    if (node.tags.length > 0) console.log(`tags:      ${node.tags.map((t) => `#${t}`).join(" ")}`);
    if (node.archived_at) console.log(`archived:  ${formatLocalDateTime(node.archived_at)}`);

    if (detail.checklists.length > 0) {
      console.log(
        `\nChecklist (${detail.checklist_progress.done}/${detail.checklist_progress.total}):`,
      );
      for (const item of detail.checklists) {
        console.log(`  [${item.done ? "x" : " "}] ${item.title}`);
      }
    }

    if (detail.blockers.length > 0) {
      console.log("\nBlocked by:");
      for (const b of detail.blockers) {
        console.log(`  #${b.seq_id} [${b.status}] ${b.title}`);
      }
    }

    if (detail.dependents.length > 0) {
      console.log("\nBlocking:");
      for (const d of detail.dependents) {
        console.log(`  #${d.seq_id} [${d.status}] ${d.title}`);
      }
    }

    if (node.links.length > 0) {
      console.log("\nLinks:");
      for (const link of node.links) {
        console.log(`  - ${link.label} (${link.kind}): ${link.target}`);
      }
    }

    if (node.notes.trim().length > 0) {
      console.log(`\nNotes:\n${node.notes}`);
    }
  } finally {
    db.close();
  }
}
