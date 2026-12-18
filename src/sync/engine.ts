import type { Database } from "bun:sqlite";
import {
  getSyncMeta,
  recordConferenceChange,
  setSyncMeta,
  upsertCatalogEntry,
} from "../core/repos/conferences.ts";
import { syncBoundMilestonesForCatalog } from "../core/repos/milestones.ts";
import type { ConferenceChangeRecord } from "../core/types.ts";
import { type FetchLike, fetchCcfddlFeed, parseCcfddlYaml } from "./ccfddl.ts";
import { loadCustomConferences } from "./custom.ts";
import type { NormalizedConferenceEntry, SyncReport } from "./types.ts";

export interface SyncConferencesOptions {
  ccfddlUrl: string;
  customConferencesFile: string;
  force?: boolean;
  fetchImpl?: FetchLike;
  nowIso?: string;
}

interface ExistingCatalogSnap {
  id: string;
  conf_key: string;
  is_tbd: number;
  abstract_at: string | null;
  deadline_at: string | null;
  rebuttal_at: string | null;
  decision_at: string | null;
  raw_hash: string;
}

function formatShift(oldIso: string, newIso: string): string {
  const diffMs = new Date(newIso).getTime() - new Date(oldIso).getTime();
  const sign = diffMs >= 0 ? "+" : "-";
  const absMs = Math.abs(diffMs);
  const hours = Math.round(absMs / 3_600_000);
  if (hours >= 24 && hours % 24 === 0) {
    return `${sign}${hours / 24}d`;
  }
  if (absMs >= 86_400_000) {
    return `${sign}${Math.round(absMs / 86_400_000)}d`;
  }
  if (hours >= 1) {
    return `${sign}${hours}h`;
  }
  return `${sign}${Math.max(1, Math.round(absMs / 60_000))}m`;
}

function formatShortEdition(entry: NormalizedConferenceEntry): string {
  const roundSuffix =
    entry.round_key !== "main" ? ` (${entry.round_label || entry.round_key})` : "";
  return `${entry.conf_key} ${entry.year}${roundSuffix}`;
}

export async function syncConferences(
  db: Database,
  options: SyncConferencesOptions,
): Promise<SyncReport> {
  const syncedAt = options.nowIso ?? new Date().toISOString();
  const prevSyncAt = getSyncMeta(db, "ccfddl_last_sync_at");
  const prevEtag = options.force ? null : getSyncMeta(db, "ccfddl_etag");
  const hasSyncedBefore = prevSyncAt !== null;

  const fetchResult = await fetchCcfddlFeed({
    url: options.ccfddlUrl,
    etag: prevEtag,
    fetchImpl: options.fetchImpl,
  });

  const ccfddlEntries =
    !fetchResult.notModified && fetchResult.body !== null ? parseCcfddlYaml(fetchResult.body) : [];
  const customEntries = loadCustomConferences(options.customConferencesFile);
  const allEntries = [...ccfddlEntries, ...customEntries];

  const tx = db.transaction(() => {
    const existingRows = db
      .query<ExistingCatalogSnap, []>(
        "SELECT id, conf_key, is_tbd, abstract_at, deadline_at, rebuttal_at, decision_at, raw_hash FROM conference_catalog",
      )
      .all();
    const existingById = new Map(existingRows.map((row) => [row.id, row]));
    const existingSeriesKeys = new Set(existingRows.map((row) => row.conf_key));

    const watchedKeys = new Set(
      db
        .query<{ conf_key: string }, []>("SELECT conf_key FROM conference_watches")
        .all()
        .map((row) => row.conf_key),
    );

    const changes: ConferenceChangeRecord[] = [];
    let upserted = 0;
    let milestonesUpdated = 0;
    let milestonesCreated = 0;
    let milestonesSkippedLocked = 0;

    for (const entry of allEntries) {
      const prev = existingById.get(entry.id);
      const hadSeriesBefore = existingSeriesKeys.has(entry.conf_key);
      const upsertedRow = upsertCatalogEntry(db, entry, syncedAt);
      upserted += 1;

      if (watchedKeys.has(entry.conf_key)) {
        const label = formatShortEdition(entry);

        if (!prev) {
          if (hadSeriesBefore || hasSyncedBefore) {
            changes.push(
              recordConferenceChange(db, {
                conf_key: entry.conf_key,
                catalog_id: entry.id,
                change_type: "NEW_EDITION",
                summary: `${label}: new edition added`,
                new_value: entry.deadline_at ?? "TBD",
                detected_at: syncedAt,
              }),
            );
          }
        } else {
          if (prev.is_tbd === 1 && !entry.is_tbd && entry.deadline_at) {
            changes.push(
              recordConferenceChange(db, {
                conf_key: entry.conf_key,
                catalog_id: entry.id,
                change_type: "TBD_RESOLVED",
                summary: `${label}: TBD resolved (${entry.deadline_at.slice(0, 10)})`,
                old_value: "TBD",
                new_value: entry.deadline_at,
                detected_at: syncedAt,
              }),
            );
          } else if (
            prev.deadline_at &&
            entry.deadline_at &&
            prev.deadline_at !== entry.deadline_at
          ) {
            const shift = formatShift(prev.deadline_at, entry.deadline_at);
            changes.push(
              recordConferenceChange(db, {
                conf_key: entry.conf_key,
                catalog_id: entry.id,
                change_type: "DEADLINE_MOVED",
                summary: `${label}: deadline moved ${shift}`,
                old_value: prev.deadline_at,
                new_value: entry.deadline_at,
                detected_at: syncedAt,
              }),
            );
          }

          const milestoneChecks: Array<[string, string | null, string | null]> = [
            ["abstract", prev.abstract_at, entry.abstract_at],
            ["rebuttal", prev.rebuttal_at, entry.rebuttal_at],
            ["decision", prev.decision_at, entry.decision_at],
          ];
          for (const [phase, oldVal, newVal] of milestoneChecks) {
            if (!oldVal && newVal) {
              changes.push(
                recordConferenceChange(db, {
                  conf_key: entry.conf_key,
                  catalog_id: entry.id,
                  change_type: "MILESTONE_ADDED",
                  summary: `${label}: ${phase} date added`,
                  old_value: null,
                  new_value: newVal,
                  detected_at: syncedAt,
                }),
              );
            }
          }
        }
      }

      if (!prev || prev.raw_hash !== entry.raw_hash) {
        const msSync = syncBoundMilestonesForCatalog(db, upsertedRow, syncedAt);
        milestonesUpdated += msSync.updated;
        milestonesCreated += msSync.created;
        milestonesSkippedLocked += msSync.skippedLocked;
      }
    }

    if (fetchResult.etag) {
      setSyncMeta(db, "ccfddl_etag", fetchResult.etag);
    }
    setSyncMeta(db, "ccfddl_last_sync_at", syncedAt);

    return {
      fetched: !fetchResult.notModified,
      notModified: fetchResult.notModified,
      upserted,
      customCount: customEntries.length,
      changes,
      milestonesUpdated,
      milestonesCreated,
      milestonesSkippedLocked,
      etag: fetchResult.etag,
      syncedAt,
    };
  });

  return tx();
}
