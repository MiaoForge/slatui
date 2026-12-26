import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type {
  ConferenceCatalogRecord,
  ConferenceChangeRecord,
  ConferenceChangeType,
  ConferenceSource,
  ConferenceWatchRecord,
  WatchedConferenceSummary,
} from "../types.ts";

interface ConferenceCatalogRow {
  id: string;
  source: ConferenceSource;
  conf_key: string;
  title: string;
  description: string;
  sub: string;
  rank_ccf: string | null;
  rank_core: string | null;
  rank_thcpl: string | null;
  year: number;
  edition_id: string;
  round_key: string;
  round_label: string;
  timezone: string;
  abstract_at: string | null;
  deadline_at: string | null;
  rebuttal_at: string | null;
  decision_at: string | null;
  is_tbd: number;
  date_text: string;
  place: string;
  link: string;
  raw_hash: string;
  synced_at: string;
}

interface ConferenceWatchRow {
  conf_key: string;
  notify_on_change: number;
  pinned: number;
  created_at: string;
}

interface ConferenceChangeRow {
  id: string;
  conf_key: string;
  catalog_id: string;
  change_type: ConferenceChangeType;
  summary: string;
  old_value: string | null;
  new_value: string | null;
  acknowledged: number;
  detected_at: string;
}

export interface ListCatalogOptions {
  query?: string;
  year?: number;
  sub?: string;
  rankCcf?: string;
  source?: ConferenceSource;
  upcomingOnly?: boolean;
  nowIso?: string;
  limit?: number;
}

export type VerifiedConferenceSource = ConferenceSource | "ccfddl_live" | "researchr";

export interface VerifiedConferenceEntry {
  id: string;
  source: VerifiedConferenceSource;
  conf_key: string;
  title: string;
  description: string;
  sub: string;
  rank_ccf: string | null;
  year: number;
  edition_id: string;
  round_key: string;
  round_label: string;
  track?: string | null;
  timezone: string | null;
  abstract_at: string | null;
  deadline_at: string | null;
  rebuttal_at: string | null;
  decision_at: string | null;
  camera_ready_at?: string | null;
  is_tbd: boolean;
  date_text: string;
  place: string;
  link: string;
  source_url: string;
}

export interface ParsedConferenceQuery {
  text: string;
  year: number | null;
  tokens: string[];
}

const STANDALONE_YEAR_RE = /(?:^|[\s_-])((?:19|20)\d{2})(?=$|[\s_-])/;

export function parseConferenceSearchQuery(rawQuery: string): ParsedConferenceQuery {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { text: "", year: null, tokens: [] };

  let year: number | null = null;
  const yearMatch = STANDALONE_YEAR_RE.exec(trimmed);
  let remainder = trimmed;
  if (yearMatch?.[1]) {
    year = Number(yearMatch[1]);
    remainder =
      trimmed.slice(0, yearMatch.index) +
      " " +
      trimmed.slice(yearMatch.index + yearMatch[0].length);
  }
  const normalized = remainder.replace(/\s+/g, " ").trim();
  const tokens = normalized ? normalized.split(" ").filter(Boolean) : [];
  return { text: normalized, year, tokens };
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function formatConferenceVenueLabel(entry: {
  conf_key: string;
  year: number;
  round_key: string;
  round_label: string;
}): string {
  const shortYear = String(entry.year).slice(-2);
  const roundSuffix =
    entry.round_key !== "main" && entry.round_label
      ? ` (${entry.round_label})`
      : entry.round_key !== "main"
        ? ` (${entry.round_key})`
        : "";
  return `${entry.conf_key} '${shortYear}${roundSuffix}`;
}

export interface WatchConferenceOptions {
  notify_on_change?: boolean;
  pinned?: boolean;
}

export interface ListConferenceChangesOptions {
  onlyUnacknowledged?: boolean;
  confKey?: string;
  limit?: number;
}

export interface AcknowledgeChangesOptions {
  confKey?: string;
  changeId?: string;
}

export interface RecordConferenceChangeInput {
  conf_key: string;
  catalog_id: string;
  change_type: ConferenceChangeType;
  summary: string;
  old_value?: string | null;
  new_value?: string | null;
  detected_at?: string;
}

export interface UpsertCatalogInput {
  id: string;
  source: ConferenceSource;
  conf_key: string;
  title: string;
  description: string;
  sub: string;
  rank_ccf: string | null;
  rank_core: string | null;
  rank_thcpl: string | null;
  year: number;
  edition_id: string;
  round_key: string;
  round_label: string;
  timezone: string;
  abstract_at: string | null;
  deadline_at: string | null;
  rebuttal_at: string | null;
  decision_at: string | null;
  is_tbd: boolean;
  date_text: string;
  place: string;
  link: string;
  raw_hash: string;
}

function mapCatalogRow(row: ConferenceCatalogRow): ConferenceCatalogRecord {
  return {
    ...row,
    is_tbd: row.is_tbd === 1,
  };
}

function mapWatchRow(row: ConferenceWatchRow): ConferenceWatchRecord {
  return {
    conf_key: row.conf_key,
    notify_on_change: row.notify_on_change === 1,
    pinned: row.pinned === 1,
    created_at: row.created_at,
  };
}

function mapChangeRow(row: ConferenceChangeRow): ConferenceChangeRecord {
  return {
    ...row,
    acknowledged: row.acknowledged === 1,
  };
}

export function normalizeConfKey(confKey: string): string {
  const normalized = confKey.trim().toUpperCase();
  if (!normalized) {
    throw new Error("Conference key cannot be empty.");
  }
  return normalized;
}

export function listCatalog(
  db: Database,
  options: ListCatalogOptions = {},
): ConferenceCatalogRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (options.sub?.trim()) {
    clauses.push("UPPER(sub) = ?");
    params.push(options.sub.trim().toUpperCase());
  }
  if (options.rankCcf?.trim()) {
    clauses.push("UPPER(rank_ccf) = ?");
    params.push(options.rankCcf.trim().toUpperCase());
  }
  if (options.source) {
    clauses.push("source = ?");
    params.push(options.source);
  }
  if (options.upcomingOnly) {
    const nowIso = options.nowIso ?? new Date().toISOString();
    clauses.push("(is_tbd = 1 OR (deadline_at IS NOT NULL AND deadline_at >= ?))");
    params.push(nowIso);
  }
  const parsedQuery = parseConferenceSearchQuery(options.query ?? "");
  if (
    options.year !== undefined &&
    parsedQuery.year !== null &&
    options.year !== parsedQuery.year
  ) {
    return [];
  }
  const resolvedYear = options.year ?? parsedQuery.year;
  if (resolvedYear !== null) {
    clauses.push("year = ?");
    params.push(resolvedYear);
  }
  for (const token of parsedQuery.tokens) {
    const q = `%${escapeLikePattern(token)}%`;
    clauses.push(
      "(conf_key LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR edition_id LIKE ? ESCAPE '\\' OR sub LIKE ? ESCAPE '\\')",
    );
    params.push(q, q, q, q, q);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = options.limit ?? 100;
  params.push(limit);

  const rows = db
    .query<ConferenceCatalogRow, Array<string | number>>(
      `SELECT * FROM conference_catalog
       ${where}
       ORDER BY
         CASE WHEN deadline_at IS NULL THEN 1 ELSE 0 END ASC,
         deadline_at ASC,
         year DESC,
         conf_key ASC
       LIMIT ?`,
    )
    .all(...params);
  return rows.map(mapCatalogRow);
}

export function getCatalogById(db: Database, id: string): ConferenceCatalogRecord | null {
  const row = db
    .query<ConferenceCatalogRow, [string]>("SELECT * FROM conference_catalog WHERE id = ?1")
    .get(id);
  return row ? mapCatalogRow(row) : null;
}

function pickBestEdition(
  rows: ConferenceCatalogRow[],
  nowIso: string,
): ConferenceCatalogRecord | null {
  if (rows.length === 0) return null;

  const upcoming = rows
    .filter((r) => r.deadline_at !== null && r.deadline_at >= nowIso)
    .sort((a, b) => (a.deadline_at ?? "").localeCompare(b.deadline_at ?? ""));
  if (upcoming[0]) {
    return mapCatalogRow(upcoming[0]);
  }

  const sortedByYear = [...rows].sort((a, b) => {
    if (b.year !== a.year) return b.year - a.year;
    if (a.is_tbd !== b.is_tbd) return b.is_tbd - a.is_tbd;
    return (b.deadline_at ?? "").localeCompare(a.deadline_at ?? "");
  });
  return sortedByYear[0] ? mapCatalogRow(sortedByYear[0]) : null;
}

export function resolveCatalogRef(
  db: Database,
  ref: string,
  nowIso: string = new Date().toISOString(),
): ConferenceCatalogRecord | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;

  const byId = getCatalogById(db, trimmed);
  if (byId) return byId;

  const byEdition = db
    .query<ConferenceCatalogRow, [string]>(
      "SELECT * FROM conference_catalog WHERE LOWER(edition_id) = LOWER(?1)",
    )
    .all(trimmed);
  if (byEdition.length > 0) {
    return pickBestEdition(byEdition, nowIso);
  }

  const byKey = db
    .query<ConferenceCatalogRow, [string]>(
      "SELECT * FROM conference_catalog WHERE UPPER(conf_key) = UPPER(?1)",
    )
    .all(trimmed);
  if (byKey.length > 0) {
    return pickBestEdition(byKey, nowIso);
  }

  const parsed = parseConferenceSearchQuery(trimmed);
  if (parsed.text && parsed.year !== null) {
    const byKeyAndYear = db
      .query<ConferenceCatalogRow, [string, number]>(
        "SELECT * FROM conference_catalog WHERE UPPER(conf_key) = UPPER(?1) AND year = ?2",
      )
      .all(parsed.text, parsed.year);
    if (byKeyAndYear.length > 0) {
      return pickBestEdition(byKeyAndYear, nowIso);
    }
  }

  return null;
}

export function upsertCatalogEntry(
  db: Database,
  entry: UpsertCatalogInput,
  syncedAt: string = new Date().toISOString(),
): ConferenceCatalogRecord {
  db.prepare(
    `INSERT INTO conference_catalog (
      id, source, conf_key, title, description, sub, rank_ccf, rank_core, rank_thcpl,
      year, edition_id, round_key, round_label, timezone,
      abstract_at, deadline_at, rebuttal_at, decision_at, is_tbd,
      date_text, place, link, raw_hash, synced_at
    ) VALUES (
      ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
      ?10, ?11, ?12, ?13, ?14,
      ?15, ?16, ?17, ?18, ?19,
      ?20, ?21, ?22, ?23, ?24
    )
    ON CONFLICT(id) DO UPDATE SET
      source = excluded.source,
      conf_key = excluded.conf_key,
      title = excluded.title,
      description = excluded.description,
      sub = excluded.sub,
      rank_ccf = excluded.rank_ccf,
      rank_core = excluded.rank_core,
      rank_thcpl = excluded.rank_thcpl,
      year = excluded.year,
      edition_id = excluded.edition_id,
      round_key = excluded.round_key,
      round_label = excluded.round_label,
      timezone = excluded.timezone,
      abstract_at = excluded.abstract_at,
      deadline_at = excluded.deadline_at,
      rebuttal_at = excluded.rebuttal_at,
      decision_at = excluded.decision_at,
      is_tbd = excluded.is_tbd,
      date_text = excluded.date_text,
      place = excluded.place,
      link = excluded.link,
      raw_hash = excluded.raw_hash,
      synced_at = excluded.synced_at`,
  ).run(
    entry.id,
    entry.source,
    entry.conf_key.toUpperCase(),
    entry.title,
    entry.description,
    entry.sub,
    entry.rank_ccf,
    entry.rank_core,
    entry.rank_thcpl,
    entry.year,
    entry.edition_id,
    entry.round_key,
    entry.round_label,
    entry.timezone,
    entry.abstract_at,
    entry.deadline_at,
    entry.rebuttal_at,
    entry.decision_at,
    entry.is_tbd ? 1 : 0,
    entry.date_text,
    entry.place,
    entry.link,
    entry.raw_hash,
    syncedAt,
  );

  return {
    ...entry,
    conf_key: entry.conf_key.toUpperCase(),
    synced_at: syncedAt,
  };
}

export function watchConference(
  db: Database,
  confKey: string,
  opts: WatchConferenceOptions = {},
): ConferenceWatchRecord {
  const key = normalizeConfKey(confKey);
  const existing = db
    .query<ConferenceWatchRow, [string]>("SELECT * FROM conference_watches WHERE conf_key = ?1")
    .get(key);

  if (existing) {
    const nextNotify =
      opts.notify_on_change !== undefined
        ? opts.notify_on_change
          ? 1
          : 0
        : existing.notify_on_change;
    const nextPinned = opts.pinned !== undefined ? (opts.pinned ? 1 : 0) : existing.pinned;
    if (nextNotify !== existing.notify_on_change || nextPinned !== existing.pinned) {
      db.prepare(
        "UPDATE conference_watches SET notify_on_change = ?1, pinned = ?2 WHERE conf_key = ?3",
      ).run(nextNotify, nextPinned, key);
    }
  } else {
    const now = new Date().toISOString();
    const notify = opts.notify_on_change ?? true;
    const pinned = opts.pinned ?? false;
    db.prepare(
      `INSERT INTO conference_watches (conf_key, notify_on_change, pinned, created_at)
       VALUES (?1, ?2, ?3, ?4)`,
    ).run(key, notify ? 1 : 0, pinned ? 1 : 0, now);
  }

  const row = db
    .query<ConferenceWatchRow, [string]>("SELECT * FROM conference_watches WHERE conf_key = ?1")
    .get(key);
  if (!row) {
    throw new Error(`Failed to read back conference watch: ${key}`);
  }
  return mapWatchRow(row);
}

export function unwatchConference(db: Database, confKey: string): boolean {
  const key = normalizeConfKey(confKey);
  const result = db.prepare("DELETE FROM conference_watches WHERE conf_key = ?1").run(key);
  return result.changes > 0;
}

export function isConferenceWatched(db: Database, confKey: string): boolean {
  const key = normalizeConfKey(confKey);
  const row = db
    .query<{ conf_key: string }, [string]>(
      "SELECT conf_key FROM conference_watches WHERE conf_key = ?1",
    )
    .get(key);
  return row !== null;
}

export function listWatchedConferences(
  db: Database,
  nowIso: string = new Date().toISOString(),
): WatchedConferenceSummary[] {
  const watches = db
    .query<ConferenceWatchRow, []>(
      "SELECT * FROM conference_watches ORDER BY pinned DESC, conf_key ASC",
    )
    .all()
    .map(mapWatchRow);

  if (watches.length === 0) return [];

  const allCatalog = db.query<ConferenceCatalogRow, []>("SELECT * FROM conference_catalog").all();
  const catalogByKey = new Map<string, ConferenceCatalogRow[]>();
  for (const row of allCatalog) {
    const existing = catalogByKey.get(row.conf_key) ?? [];
    existing.push(row);
    catalogByKey.set(row.conf_key, existing);
  }

  const unackRows = db
    .query<{ conf_key: string; count: number; summary: string }, []>(
      `SELECT c.conf_key,
              COUNT(*) AS count,
              (SELECT c2.summary FROM conference_changes c2
               WHERE c2.conf_key = c.conf_key AND c2.acknowledged = 0
               ORDER BY c2.detected_at DESC, c2.rowid DESC LIMIT 1) AS summary
       FROM conference_changes c
       WHERE c.acknowledged = 0
       GROUP BY c.conf_key`,
    )
    .all();
  const changeMap = new Map(
    unackRows.map((r) => [r.conf_key, { count: r.count, summary: r.summary }]),
  );

  const boundRows = db
    .query<{ conf_key: string; slug: string | null; seq_id: number }, []>(
      `SELECT c.conf_key, n.slug, n.seq_id
       FROM project_submissions ps
       JOIN conference_catalog c ON c.id = ps.catalog_id
       JOIN nodes n ON n.id = ps.project_id
       WHERE ps.is_active = 1 AND n.archived_at IS NULL`,
    )
    .all();
  const boundMap = new Map<string, string[]>();
  for (const row of boundRows) {
    const list = boundMap.get(row.conf_key) ?? [];
    list.push(row.slug ? `@${row.slug}` : `#${row.seq_id}`);
    boundMap.set(row.conf_key, list);
  }

  return watches.map((watch) => {
    const matching = catalogByKey.get(watch.conf_key) ?? [];
    const changeInfo = changeMap.get(watch.conf_key);
    return {
      watch,
      catalog: pickBestEdition(matching, nowIso),
      unacknowledged_changes: changeInfo?.count ?? 0,
      latest_change_summary: changeInfo?.summary ?? null,
      bound_project_slugs: boundMap.get(watch.conf_key) ?? [],
    };
  });
}

export interface FilterWatchedOptions {
  query?: string;
  year?: number;
  sub?: string;
  rankCcf?: string;
  upcomingOnly?: boolean;
  nowIso?: string;
}

export function filterWatchedConferences(
  items: WatchedConferenceSummary[],
  opts: FilterWatchedOptions = {},
): WatchedConferenceSummary[] {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const subFilter = opts.sub?.trim().toUpperCase();
  const rankFilter = opts.rankCcf?.trim().toUpperCase();
  const parsedQuery = parseConferenceSearchQuery(opts.query ?? "");
  if (opts.year !== undefined && parsedQuery.year !== null && opts.year !== parsedQuery.year) {
    return [];
  }
  const resolvedYear = opts.year ?? parsedQuery.year;

  return items.filter((item) => {
    const cat = item.catalog;
    if (subFilter && cat?.sub.toUpperCase() !== subFilter) return false;
    if (rankFilter && cat?.rank_ccf?.toUpperCase() !== rankFilter) return false;
    if (resolvedYear !== null && cat?.year !== resolvedYear) return false;
    if (opts.upcomingOnly) {
      if (!cat) return false;
      if (!cat.is_tbd && (!cat.deadline_at || cat.deadline_at < nowIso)) return false;
    }
    if (parsedQuery.tokens.length > 0) {
      const haystack = [
        item.watch.conf_key,
        cat?.title ?? "",
        cat?.description ?? "",
        cat?.edition_id ?? "",
        cat?.sub ?? "",
      ]
        .join(" ")
        .toLowerCase();
      for (const token of parsedQuery.tokens) {
        if (!haystack.includes(token.toLowerCase())) return false;
      }
    }
    return true;
  });
}

export function recordConferenceChange(
  db: Database,
  input: RecordConferenceChangeInput,
): ConferenceChangeRecord {
  const id = randomUUID();
  const detectedAt = input.detected_at ?? new Date().toISOString();
  const confKey = normalizeConfKey(input.conf_key);

  db.prepare(
    `INSERT INTO conference_changes (
      id, conf_key, catalog_id, change_type, summary, old_value, new_value, acknowledged, detected_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)`,
  ).run(
    id,
    confKey,
    input.catalog_id,
    input.change_type,
    input.summary,
    input.old_value ?? null,
    input.new_value ?? null,
    detectedAt,
  );

  return {
    id,
    conf_key: confKey,
    catalog_id: input.catalog_id,
    change_type: input.change_type,
    summary: input.summary,
    old_value: input.old_value ?? null,
    new_value: input.new_value ?? null,
    acknowledged: false,
    detected_at: detectedAt,
  };
}

export function listConferenceChanges(
  db: Database,
  options: ListConferenceChangesOptions = {},
): ConferenceChangeRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (options.onlyUnacknowledged) {
    clauses.push("acknowledged = 0");
  }
  if (options.confKey?.trim()) {
    clauses.push("UPPER(conf_key) = ?");
    params.push(options.confKey.trim().toUpperCase());
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = options.limit ?? 50;
  params.push(limit);

  const rows = db
    .query<ConferenceChangeRow, Array<string | number>>(
      `SELECT * FROM conference_changes ${where} ORDER BY detected_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...params);
  return rows.map(mapChangeRow);
}

export function acknowledgeConferenceChanges(
  db: Database,
  options: AcknowledgeChangesOptions = {},
): number {
  if (options.changeId) {
    const result = db
      .prepare("UPDATE conference_changes SET acknowledged = 1 WHERE id = ?1 AND acknowledged = 0")
      .run(options.changeId);
    return result.changes;
  }

  if (options.confKey?.trim()) {
    const result = db
      .prepare(
        "UPDATE conference_changes SET acknowledged = 1 WHERE UPPER(conf_key) = ?1 AND acknowledged = 0",
      )
      .run(options.confKey.trim().toUpperCase());
    return result.changes;
  }

  const result = db
    .prepare("UPDATE conference_changes SET acknowledged = 1 WHERE acknowledged = 0")
    .run();
  return result.changes;
}

export function getSyncMeta(db: Database, key: string): string | null {
  const row = db
    .query<{ value: string }, [string]>("SELECT value FROM sync_meta WHERE key = ?1")
    .get(key);
  return row?.value ?? null;
}

export function setSyncMeta(db: Database, key: string, value: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO sync_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now);
}
