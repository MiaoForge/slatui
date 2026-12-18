import type { UpsertCatalogInput } from "../core/repos/conferences.ts";
import type { ConferenceChangeRecord } from "../core/types.ts";

export type NormalizedConferenceEntry = UpsertCatalogInput;

export interface ConferenceFeed {
  readonly name: string;
  load(etag: string | null): Promise<{
    notModified: boolean;
    etag: string | null;
    entries: NormalizedConferenceEntry[];
  }>;
}

export interface SyncReport {
  fetched: boolean;
  notModified: boolean;
  upserted: number;
  customCount: number;
  changes: ConferenceChangeRecord[];
  milestonesUpdated: number;
  milestonesCreated: number;
  milestonesSkippedLocked: number;
  etag: string | null;
  syncedAt: string;
}
