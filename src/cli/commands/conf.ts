import { parseArgs } from "node:util";
import { loadConfig } from "../../config/loader.ts";
import { openDatabase } from "../../core/db.ts";
import {
  acknowledgeConferenceChanges,
  listCatalog,
  listConferenceChanges,
  listWatchedConferences,
  resolveCatalogRef,
  unwatchConference,
  watchConference,
} from "../../core/repos/conferences.ts";
import { bindProjectToConference, retargetProjectConference } from "../../core/repos/milestones.ts";
import { resolveProjectRef } from "../../core/repos/nodes.ts";
import { formatCountdown } from "../../core/services/time.ts";

export function runConfCommand(argv: string[]): void {
  const [subcommand, ...rest] = argv;
  if (!subcommand) {
    throw new Error("Usage: slt conf <list|watch|unwatch|bind|retarget|changes> [args]");
  }

  const { paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });

  try {
    switch (subcommand) {
      case "list":
      case "ls": {
        const { values } = parseArgs({
          args: rest,
          allowPositionals: false,
          options: {
            watched: { type: "boolean", default: false },
            sub: { type: "string" },
            rank: { type: "string" },
            query: { type: "string" },
            upcoming: { type: "boolean", default: false },
            json: { type: "boolean", default: false },
          },
        });

        if (values.watched) {
          const nowIso = new Date().toISOString();
          const subFilter = values.sub?.trim().toUpperCase();
          const rankFilter = values.rank?.trim().toUpperCase();
          const queryFilter = values.query?.trim().toLowerCase();

          const watched = listWatchedConferences(db, nowIso).filter((item) => {
            const cat = item.catalog;
            if (subFilter && cat?.sub.toUpperCase() !== subFilter) return false;
            if (rankFilter && cat?.rank_ccf?.toUpperCase() !== rankFilter) return false;
            if (values.upcoming) {
              if (!cat) return false;
              if (!cat.is_tbd && (!cat.deadline_at || cat.deadline_at < nowIso)) return false;
            }
            if (queryFilter) {
              const haystack = [
                item.watch.conf_key,
                cat?.title ?? "",
                cat?.description ?? "",
                cat?.edition_id ?? "",
                cat?.sub ?? "",
              ]
                .join(" ")
                .toLowerCase();
              if (!haystack.includes(queryFilter)) return false;
            }
            return true;
          });
          if (values.json) {
            console.log(JSON.stringify(watched, null, 2));
            return;
          }
          if (watched.length === 0) {
            console.log("No watched conferences.");
            return;
          }
          for (const item of watched) {
            const cat = item.catalog;
            const cd = cat?.deadline_at ? formatCountdown(cat.deadline_at).text : "TBD";
            const bound =
              item.bound_project_slugs.length > 0
                ? ` [BOUND ${item.bound_project_slugs.join(",")}]`
                : "";
            const updated =
              item.unacknowledged_changes > 0 ? ` [UPDATED x${item.unacknowledged_changes}]` : "";
            const edition = cat ? `${cat.edition_id}` : "no catalog";
            console.log(
              `${item.watch.conf_key.padEnd(10)} ${edition.padEnd(12)} ${cd}${bound}${updated}`,
            );
          }
          return;
        }

        const entries = listCatalog(db, {
          sub: values.sub,
          rankCcf: values.rank,
          query: values.query,
          upcomingOnly: values.upcoming,
        });
        if (values.json) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }
        if (entries.length === 0) {
          console.log("No conferences found.");
          return;
        }
        for (const entry of entries) {
          const cd = entry.deadline_at ? formatCountdown(entry.deadline_at).text : "TBD";
          const rank = entry.rank_ccf ? `CCF-${entry.rank_ccf}` : "-";
          const round =
            entry.round_key !== "main" ? ` (${entry.round_label || entry.round_key})` : "";
          console.log(
            `${entry.conf_key.padEnd(10)} ${entry.edition_id.padEnd(12)} ${entry.sub.padEnd(6)} ${rank.padEnd(6)} ${cd}${round}`,
          );
        }
        return;
      }

      case "watch": {
        const key = rest[0];
        if (!key) {
          throw new Error("Usage: slt conf watch <CONF_KEY>");
        }
        const watch = watchConference(db, key);
        console.log(`Watching ${watch.conf_key}`);
        return;
      }

      case "unwatch": {
        const key = rest[0];
        if (!key) {
          throw new Error("Usage: slt conf unwatch <CONF_KEY>");
        }
        const removed = unwatchConference(db, key);
        console.log(
          removed ? `Unwatched ${key.toUpperCase()}` : `Was not watching ${key.toUpperCase()}`,
        );
        return;
      }

      case "bind": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            note: { type: "string" },
            json: { type: "boolean", default: false },
          },
        });
        const [projectRef, confRef] = positionals;
        if (!projectRef || !confRef) {
          throw new Error("Usage: slt conf bind <project_ref> <conf_or_edition_ref> [--json]");
        }

        const project = resolveProjectRef(db, projectRef);
        if (!project) {
          throw new Error(`Project not found: ${projectRef}`);
        }
        const catalog = resolveCatalogRef(db, confRef);
        if (!catalog) {
          throw new Error(`Conference not found: ${confRef}`);
        }

        const result = bindProjectToConference(db, project.id, catalog.id, { note: values.note });
        if (values.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(
          `Bound ${project.slug ? `@${project.slug}` : `#${project.seq_id}`} -> ${result.submission.venue_label} (${result.milestones.length} milestones)`,
        );
        return;
      }

      case "retarget": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            status: { type: "string" },
            note: { type: "string" },
            json: { type: "boolean", default: false },
          },
        });
        const [projectRef, confRef] = positionals;
        if (!projectRef || !confRef) {
          throw new Error(
            'Usage: slt conf retarget <project_ref> <new_conf_or_edition_ref> [--status withdrawn|rejected] [--note "..."] [--json]',
          );
        }

        const prevStatus = values.status ?? "withdrawn";
        if (prevStatus !== "withdrawn" && prevStatus !== "rejected") {
          throw new Error(
            `Invalid previous status "${prevStatus}". Expected withdrawn or rejected.`,
          );
        }

        const project = resolveProjectRef(db, projectRef);
        if (!project) {
          throw new Error(`Project not found: ${projectRef}`);
        }
        const catalog = resolveCatalogRef(db, confRef);
        if (!catalog) {
          throw new Error(`Conference not found: ${confRef}`);
        }

        const result = retargetProjectConference(db, project.id, catalog.id, {
          previousStatus: prevStatus,
          note: values.note,
        });
        if (values.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(
          `Retargeted ${project.slug ? `@${project.slug}` : `#${project.seq_id}`} -> ${result.submission.venue_label} (skipped ${result.skippedMilestoneCount} previous milestones, created ${result.milestones.length})`,
        );
        return;
      }

      case "changes": {
        const { values } = parseArgs({
          args: rest,
          allowPositionals: false,
          options: {
            ack: { type: "boolean", default: false },
            json: { type: "boolean", default: false },
          },
        });

        if (values.ack) {
          const count = acknowledgeConferenceChanges(db);
          if (values.json) {
            console.log(JSON.stringify({ acknowledged: count }, null, 2));
            return;
          }
          console.log(`Acknowledged ${count} conference change(s).`);
          return;
        }

        const changes = listConferenceChanges(db, { onlyUnacknowledged: true });
        if (values.json) {
          console.log(JSON.stringify(changes, null, 2));
          return;
        }
        if (changes.length === 0) {
          console.log("No unacknowledged conference changes.");
          return;
        }
        for (const change of changes) {
          console.log(`[${change.change_type}] ${change.summary}`);
        }
        return;
      }

      default:
        throw new Error(
          `Unknown conf subcommand "${subcommand}". Expected list, watch, unwatch, bind, retarget, or changes.`,
        );
    }
  } finally {
    db.close();
  }
}
