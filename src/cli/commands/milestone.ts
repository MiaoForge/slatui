import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { getAreaConfig } from "../../config/schema.ts";
import { openDatabase } from "../../core/db.ts";
import { createMilestone, listMilestones } from "../../core/repos/milestones.ts";
import { resolveProjectRef } from "../../core/repos/nodes.ts";
import { formatCountdown, formatLocalDateTime, parseTimeInput } from "../../core/services/time.ts";
import type { MilestonePhase } from "../../core/types.ts";

const VALID_PHASES = new Set<MilestonePhase>([
  "abstract",
  "full",
  "rebuttal",
  "decision",
  "camera_ready",
  "release",
  "deadline",
  "custom",
]);

function parsePhase(raw: string): MilestonePhase {
  const lower = raw.trim().toLowerCase() as MilestonePhase;
  if (!VALID_PHASES.has(lower)) {
    throw new Error(
      `Invalid phase "${raw}". Expected one of: ${Array.from(VALID_PHASES).join(", ")}.`,
    );
  }
  return lower;
}

export function runMilestoneCommand(argv: string[]): void {
  const [subcommand, ...rest] = argv;
  if (!subcommand) {
    throw new Error("Usage: slt milestone <add|ls> [args]");
  }

  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    switch (subcommand) {
      case "add": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            due: { type: "string", short: "d" },
            area: { type: "string", short: "a" },
            project: { type: "string", short: "p" },
            phase: { type: "string" },
            label: { type: "string" },
            json: { type: "boolean", default: false },
          },
        });

        const venue = positionals.join(" ").trim();
        if (!venue || !values.due) {
          throw new Error(
            'Usage: slt milestone add "<venue>" --due <expr> [--area <key>] [--project <ref>] [--phase <phase>] [--label "..."] [--json]',
          );
        }

        const deadlineAt = parseTimeInput(values.due);
        const phase = values.phase ? parsePhase(values.phase) : "deadline";
        let projectId: string | null = null;
        const rawArea = values.area?.trim();
        const normalizedArea = rawArea
          ? (getAreaConfig(config, rawArea)?.key ?? rawArea)
          : undefined;
        let areaKey = normalizedArea ?? config.general.default_area;

        if (values.project) {
          const project = resolveProjectRef(db, values.project);
          if (!project) {
            throw new Error(`Project not found: ${values.project}`);
          }
          if (normalizedArea && normalizedArea !== project.area_key) {
            throw new Error(
              `Area "${normalizedArea}" conflicts with project @${project.slug ?? project.seq_id} area "${project.area_key}".`,
            );
          }
          projectId = project.id;
          areaKey = project.area_key;
        }

        const created = createMilestone(db, {
          area_key: areaKey,
          project_id: projectId,
          venue,
          phase,
          label: values.label ?? "",
          deadline_at: deadlineAt,
          timezone: "local",
          source: "custom",
        });

        if (values.json) {
          console.log(JSON.stringify(created, null, 2));
          return;
        }

        const areaShort = getAreaConfig(config, created.area_key)?.short ?? created.area_key;
        console.log(
          `Added milestone [${areaShort}] ${created.venue} (${created.label || created.phase}) — ${formatLocalDateTime(created.deadline_at)}`,
        );
        return;
      }

      case "ls":
      case "list": {
        const { values } = parseArgs({
          args: rest,
          allowPositionals: false,
          options: {
            area: { type: "string", short: "a" },
            project: { type: "string", short: "p" },
            all: { type: "boolean", default: false },
            json: { type: "boolean", default: false },
          },
        });

        const rawArea = values.area?.trim();
        const areaKey = rawArea ? (getAreaConfig(config, rawArea)?.key ?? rawArea) : undefined;
        let projectId: string | undefined;
        if (values.project) {
          const project = resolveProjectRef(db, values.project);
          if (!project) {
            throw new Error(`Project not found: ${values.project}`);
          }
          projectId = project.id;
        }

        const milestones = listMilestones(db, {
          areaKey,
          projectId,
          upcomingOnly: !values.all,
        });

        if (values.json) {
          console.log(JSON.stringify(milestones, null, 2));
          return;
        }

        if (milestones.length === 0) {
          console.log("No milestones found.");
          return;
        }

        for (const ms of milestones) {
          const areaShort = getAreaConfig(config, ms.area_key)?.short ?? ms.area_key;
          const cd = formatCountdown(ms.deadline_at).text;
          const lockTag = ms.locked ? " [LOCKED]" : "";
          console.log(
            `[${areaShort}] ${ms.venue} (${ms.label || ms.phase})  ${cd}  ${ms.status}${lockTag}`,
          );
        }
        return;
      }

      default:
        throw new Error(`Unknown milestone subcommand "${subcommand}". Expected add or ls.`);
    }
  } finally {
    db.close();
  }
}
