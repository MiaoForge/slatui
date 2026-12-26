import type { Database } from "bun:sqlite";
import type { SlatuiConfig } from "../config/schema.ts";
import {
  getSyncMeta,
  listCatalog,
  parseConferenceSearchQuery,
  type VerifiedConferenceEntry,
  type VerifiedConferenceSource,
} from "../core/repos/conferences.ts";
import type { ConferenceCatalogRecord } from "../core/types.ts";
import { type FetchLike, parseCcfddlYaml } from "./ccfddl.ts";
import {
  parseResearchrDirectoryIndex,
  parseResearchrEditionHome,
  RESEARCHR_DIRECTORY_URL,
} from "./researchr.ts";
import type { NormalizedConferenceEntry } from "./types.ts";

const DEFAULT_LOOKUP_TIMEOUT_MS = 8_000;
const MAX_CCFDDL_BYTES = 5 * 1024 * 1024;
const MAX_RESEARCHR_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_RESEARCHR_HOME_BYTES = 1 * 1024 * 1024;
const HOUR_MS = 3_600_000;

export type ConferenceLookupSource = "local" | "ccfddl_live" | "researchr";
export type ConferenceLookupStatus = "found" | "not_found" | "unavailable";

export interface ConferenceLookupRequest {
  query?: string;
  year?: number;
  sub?: string;
  rankCcf?: string;
  includePast?: boolean;
  verifyOfficial?: boolean;
  limit?: number;
}

export interface ConferenceLookupOptions {
  now?: Date;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  restricted?: boolean;
  verifiedConferences?: Map<string, VerifiedConferenceEntry>;
}

export interface ConferenceLookupResponse {
  status: ConferenceLookupStatus;
  sources_checked: ConferenceLookupSource[];
  online_lookup_enabled: boolean;
  has_conflict?: boolean;
  conflict_fields?: string[];
  note?: string;
  conferences: VerifiedConferenceEntry[];
}

class SafeLookupError extends Error {
  readonly code:
    | "aborted"
    | "timeout"
    | "http_error"
    | "redirect_rejected"
    | "size_limit"
    | "network_error"
    | "parse_error";

  constructor(code: SafeLookupError["code"]) {
    super(code);
    this.code = code;
  }
}

const SAFE_ERROR_MESSAGES: Record<SafeLookupError["code"], string> = {
  aborted: "request cancelled",
  timeout: "request timed out",
  http_error: "upstream HTTP error",
  redirect_rejected: "redirect rejected",
  size_limit: "response exceeded size limit",
  network_error: "network unavailable",
  parse_error: "invalid response format",
};

function sanitizeLookupError(error: unknown): string {
  if (error instanceof SafeLookupError) return SAFE_ERROR_MESSAGES[error.code];
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return SAFE_ERROR_MESSAGES.timeout;
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return SAFE_ERROR_MESSAGES.aborted;
  }
  return SAFE_ERROR_MESSAGES.network_error;
}

function sanitizePublicVenueUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    if (parsed.username || parsed.password) return "";
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

async function fetchTextBounded(
  url: string,
  opts: {
    fetchImpl?: FetchLike;
    timeoutMs: number;
    abortSignal?: AbortSignal;
    maxBytes: number;
    accept: string;
  },
): Promise<string> {
  if (opts.abortSignal?.aborted) {
    throw new SafeLookupError("aborted");
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.abortSignal
    ? AbortSignal.any([opts.abortSignal, timeoutSignal])
    : timeoutSignal;
  let response: Response;
  try {
    response = await fetchFn(url, {
      redirect: "error",
      headers: { Accept: opts.accept },
      signal,
    });
  } catch (error) {
    if (opts.abortSignal?.aborted) {
      throw new SafeLookupError("aborted");
    }
    if (
      error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new SafeLookupError("timeout");
    }
    throw new SafeLookupError("network_error");
  }

  if (response.status >= 300 && response.status < 400) {
    throw new SafeLookupError("redirect_rejected");
  }
  if (!response.ok) {
    throw new SafeLookupError("http_error");
  }
  if (
    response.redirected ||
    (response.url && new URL(response.url).origin !== new URL(url).origin)
  ) {
    throw new SafeLookupError("redirect_rejected");
  }

  const contentLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > opts.maxBytes) {
    throw new SafeLookupError("size_limit");
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > opts.maxBytes) {
      throw new SafeLookupError("size_limit");
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new SafeLookupError("size_limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

export function catalogToVerifiedEntry(
  entry: ConferenceCatalogRecord | NormalizedConferenceEntry,
  sourceOverride?: VerifiedConferenceSource,
): VerifiedConferenceEntry {
  const source = sourceOverride ?? entry.source;
  const safeLink = sanitizePublicVenueUrl(entry.link);
  return {
    id: entry.id,
    source,
    conf_key: entry.conf_key,
    title: entry.title,
    description: entry.description,
    sub: entry.sub,
    rank_ccf: entry.rank_ccf,
    year: entry.year,
    edition_id: entry.edition_id,
    round_key: entry.round_key,
    round_label: entry.round_label,
    timezone: entry.timezone?.trim() || null,
    abstract_at: entry.abstract_at,
    deadline_at: entry.deadline_at,
    rebuttal_at: entry.rebuttal_at,
    decision_at: entry.decision_at,
    is_tbd: entry.is_tbd,
    date_text: entry.date_text,
    place: entry.place,
    link: safeLink,
    source_url: safeLink || (source === "custom" ? "custom" : "ccf-ddl"),
  };
}

function matchesFilter(
  entry: NormalizedConferenceEntry,
  filter: {
    tokens: string[];
    year: number | null;
    sub?: string;
    rankCcf?: string;
    upcomingOnly: boolean;
    nowIso: string;
  },
): boolean {
  if (filter.sub && entry.sub.toUpperCase() !== filter.sub) return false;
  if (filter.rankCcf && (entry.rank_ccf ?? "").toUpperCase() !== filter.rankCcf) return false;
  if (filter.upcomingOnly) {
    if (!entry.is_tbd && (!entry.deadline_at || entry.deadline_at < filter.nowIso)) return false;
  }
  if (filter.year !== null && entry.year !== filter.year) return false;
  if (filter.tokens.length > 0) {
    const haystack = [entry.conf_key, entry.title, entry.description, entry.edition_id, entry.sub]
      .join(" ")
      .toLowerCase();
    for (const token of filter.tokens) {
      if (!haystack.includes(token.toLowerCase())) return false;
    }
  }
  return true;
}

function hasAnyKnownDate(entry: VerifiedConferenceEntry): boolean {
  return Boolean(
    entry.abstract_at ||
      entry.deadline_at ||
      entry.rebuttal_at ||
      entry.decision_at ||
      entry.camera_ready_at,
  );
}

function detectDateConflicts(
  officialEntries: VerifiedConferenceEntry[],
  otherEntries: VerifiedConferenceEntry[],
): string[] {
  const conflicts = new Set<string>();
  const phasePairs: Array<[string, keyof VerifiedConferenceEntry]> = [
    ["abstract", "abstract_at"],
    ["full", "deadline_at"],
    ["rebuttal", "rebuttal_at"],
    ["decision", "decision_at"],
    ["camera_ready", "camera_ready_at"],
  ];
  for (const off of officialEntries) {
    for (const other of otherEntries) {
      if (off.conf_key !== other.conf_key || off.year !== other.year) continue;
      if (off.round_key !== other.round_key) continue;
      for (const [label, field] of phasePairs) {
        const a = off[field];
        const b = other[field];
        if (typeof a === "string" && typeof b === "string" && a !== b) {
          conflicts.add(label);
        }
      }
    }
  }
  return [...conflicts];
}

function isOfficialPartialRelativeTo(
  officialEntries: VerifiedConferenceEntry[],
  otherEntries: VerifiedConferenceEntry[],
): boolean {
  for (const other of otherEntries) {
    const match = officialEntries.find(
      (o) =>
        o.conf_key === other.conf_key && o.year === other.year && o.round_key === other.round_key,
    );
    if (!match) return true;
    const fields: Array<keyof VerifiedConferenceEntry> = [
      "abstract_at",
      "deadline_at",
      "rebuttal_at",
      "decision_at",
    ];
    for (const f of fields) {
      if (other[f] && !match[f]) return true;
    }
  }
  return false;
}

export function isEligibleVerifiedConference(
  entry: VerifiedConferenceEntry,
  nowIso: string,
  expected?: { confKey?: string | null; year?: number | null },
): boolean {
  if (expected?.confKey && expected.year !== undefined && expected.year !== null) {
    if (
      entry.conf_key.toUpperCase() !== expected.confKey.toUpperCase() ||
      entry.year !== expected.year
    ) {
      return false;
    }
  } else if (expected?.year !== undefined && expected.year !== null) {
    if (entry.year !== expected.year) return false;
  }
  if (!entry.timezone || entry.timezone === "mixed") return false;
  if (!hasAnyKnownDate(entry)) return false;
  if (entry.deadline_at && entry.deadline_at < nowIso) return false;
  return true;
}

export async function lookupConferences(
  db: Database,
  config: SlatuiConfig,
  request: ConferenceLookupRequest,
  options: ConferenceLookupOptions = {},
): Promise<ConferenceLookupResponse> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const limit = request.limit ?? 20;
  const upcomingOnly = !request.includePast;
  const onlineEnabled = Boolean(config.sync.ai_conference_lookup) && !options.restricted;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS;
  const sourcesChecked: ConferenceLookupSource[] = ["local"];
  const notes: string[] = [];

  const parsedQuery = parseConferenceSearchQuery(request.query ?? "");
  if (
    request.year !== undefined &&
    parsedQuery.year !== null &&
    request.year !== parsedQuery.year
  ) {
    return {
      status: "not_found",
      sources_checked: sourcesChecked,
      online_lookup_enabled: onlineEnabled,
      note: `Conflicting years in query (${parsedQuery.year}) and year (${request.year}).`,
      conferences: [],
    };
  }
  const resolvedYear = request.year ?? parsedQuery.year;
  const subFilter = request.sub?.trim().toUpperCase() || undefined;
  const rankFilter = request.rankCcf?.trim().toUpperCase() || undefined;

  const localRows = listCatalog(db, {
    query: request.query,
    year: request.year,
    sub: subFilter,
    rankCcf: rankFilter,
    upcomingOnly,
    nowIso,
    limit,
  });
  let candidates: VerifiedConferenceEntry[] = localRows.map((row) => catalogToVerifiedEntry(row));
  const localCustomEntries = candidates.filter((c) => c.source === "custom");

  const singleConfKey =
    parsedQuery.tokens.length === 1 && /^[a-z][a-z0-9-]{1,20}$/i.test(parsedQuery.tokens[0] ?? "")
      ? (parsedQuery.tokens[0] ?? "").toUpperCase()
      : null;
  const hasExactMatch = (list: VerifiedConferenceEntry[]) =>
    singleConfKey !== null &&
    resolvedYear !== null &&
    list.some(
      (c) =>
        c.conf_key.toUpperCase() === singleConfKey &&
        c.year === resolvedYear &&
        !c.is_tbd &&
        c.deadline_at !== null,
    );

  const hasSpecificSearch = parsedQuery.tokens.length > 0 || resolvedYear !== null;
  const lastSyncAt = getSyncMeta(db, "ccfddl_last_sync_at");
  const lastSyncMs = lastSyncAt ? Date.parse(lastSyncAt) : Number.NaN;
  const isStale =
    Number.isNaN(lastSyncMs) ||
    now.getTime() - lastSyncMs > config.sync.auto_sync_interval_hours * HOUR_MS;
  const staleLocal = isStale && candidates.some((c) => c.source === "ccfddl");

  const shouldCheckLiveCcfddl =
    onlineEnabled &&
    hasSpecificSearch &&
    (candidates.length === 0 ||
      isStale ||
      Boolean(request.verifyOfficial) ||
      (singleConfKey !== null && resolvedYear !== null && !hasExactMatch(candidates)));

  let networkError = false;
  let liveCcfddlRefreshed = false;
  let liveFoundExact = false;
  if (shouldCheckLiveCcfddl) {
    sourcesChecked.push("ccfddl_live");
    try {
      const yamlText = await fetchTextBounded(config.sync.ccfddl_url, {
        fetchImpl: options.fetchImpl,
        timeoutMs,
        abortSignal: options.abortSignal,
        maxBytes: MAX_CCFDDL_BYTES,
        accept: "text/yaml, text/plain, */*",
      });
      let parsed: NormalizedConferenceEntry[];
      try {
        parsed = parseCcfddlYaml(yamlText);
      } catch {
        throw new SafeLookupError("parse_error");
      }
      liveCcfddlRefreshed = true;
      const liveMatches = parsed
        .filter((entry) =>
          matchesFilter(entry, {
            tokens: parsedQuery.tokens,
            year: resolvedYear,
            sub: subFilter,
            rankCcf: rankFilter,
            upcomingOnly,
            nowIso,
          }),
        )
        .sort((a, b) => {
          const da = a.deadline_at ?? "9999";
          const db2 = b.deadline_at ?? "9999";
          if (da !== db2) return da.localeCompare(db2);
          return b.year - a.year;
        })
        .slice(0, limit)
        .map((entry) => catalogToVerifiedEntry(entry, "ccfddl_live"));
      liveFoundExact = hasExactMatch(liveMatches);
      if (liveMatches.length > 0) {
        const preservedCustom = localCustomEntries.filter(
          (custom) => !liveMatches.some((m) => m.id === custom.id),
        );
        candidates = [...preservedCustom, ...liveMatches].slice(0, limit);
      }
    } catch (error) {
      networkError = true;
      notes.push(`ccf-ddl live lookup failed (${sanitizeLookupError(error)}).`);
      if (staleLocal) {
        notes.push("Local conference cache is stale; falling back carefully.");
      }
    }
  }

  // Only consult Researchr when there are no sub/rank filters that Researchr cannot verify.
  const canVerifyMetadataFilters = !subFilter && !rankFilter;
  const aborted = Boolean(options.abortSignal?.aborted);
  const needFreshOfficialCheck =
    Boolean(request.verifyOfficial) ||
    !hasExactMatch(candidates) ||
    (staleLocal && !liveFoundExact);
  const shouldCheckResearchr =
    onlineEnabled &&
    !aborted &&
    canVerifyMetadataFilters &&
    singleConfKey !== null &&
    resolvedYear !== null &&
    needFreshOfficialCheck;

  let conflictFields: string[] = [];
  let officialVerified = false;
  if (shouldCheckResearchr && singleConfKey && resolvedYear !== null) {
    sourcesChecked.push("researchr");
    try {
      const indexHtml = await fetchTextBounded(RESEARCHR_DIRECTORY_URL, {
        fetchImpl: options.fetchImpl,
        timeoutMs,
        abortSignal: options.abortSignal,
        maxBytes: MAX_RESEARCHR_INDEX_BYTES,
        accept: "text/html,application/xhtml+xml",
      });
      const matched = parseResearchrDirectoryIndex(indexHtml, singleConfKey, resolvedYear);
      if (matched) {
        const homeHtml = await fetchTextBounded(matched.url, {
          fetchImpl: options.fetchImpl,
          timeoutMs,
          abortSignal: options.abortSignal,
          maxBytes: MAX_RESEARCHR_HOME_BYTES,
          accept: "text/html,application/xhtml+xml",
        });
        const parsedHome = parseResearchrEditionHome(homeHtml, {
          confKey: singleConfKey,
          year: resolvedYear,
          editionSlug: matched.slug,
          editionUrl: matched.url,
        });
        if (parsedHome.warning) {
          notes.push(parsedHome.warning);
        }
        const officialEntries = parsedHome.entries.filter((entry) => {
          if (!upcomingOnly) return true;
          if (!entry.deadline_at) return hasAnyKnownDate(entry);
          return entry.deadline_at >= nowIso;
        });
        if (officialEntries.length > 0) {
          officialVerified = true;
          const exactOther = candidates.filter(
            (c) => c.conf_key.toUpperCase() === singleConfKey && c.year === resolvedYear,
          );
          const customExact = exactOther.filter((c) => c.source === "custom");
          conflictFields = detectDateConflicts(officialEntries, exactOther);
          const partialOfficial =
            exactOther.length > 0 && isOfficialPartialRelativeTo(officialEntries, exactOther);
          if (conflictFields.length > 0) {
            notes.push(
              `Official Researchr dates conflict with other records (${conflictFields.join(", ")}); both sources are returned and neither is auto-bound until the user chooses.`,
            );
            candidates = [
              ...officialEntries,
              ...exactOther,
              ...candidates.filter((c) => !exactOther.includes(c)),
            ].slice(0, limit);
          } else if (partialOfficial) {
            notes.push(
              "Official Researchr page has fewer phases/rounds than existing records; both sources are returned.",
            );
            candidates = [...officialEntries, ...exactOther].slice(0, limit);
          } else {
            if (exactOther.some((c) => c.source === "ccfddl_live" || c.source === "ccfddl")) {
              notes.push(
                "CCF-DDL also lists this edition. The Researchr record shows dates from the official page.",
              );
            }
            const fuzzyOthers = candidates.filter((c) => !exactOther.includes(c));
            const preservedCustom = customExact.filter(
              (custom) => !officialEntries.some((o) => o.id === custom.id),
            );
            candidates = [...officialEntries, ...preservedCustom, ...fuzzyOthers].slice(0, limit);
          }
        } else if (parsedHome.entries.length > 0 && upcomingOnly) {
          notes.push(`Official ${singleConfKey} ${resolvedYear} deadline has already passed.`);
        } else if (!parsedHome.warning) {
          notes.push(
            `Found ${matched.url}, but no verified research-paper dates with a reliable timezone were parsed.`,
          );
        }
      } else {
        notes.push(
          `No exact ${singleConfKey} ${resolvedYear} edition found on conf.researchr.org.`,
        );
      }
    } catch (error) {
      networkError = true;
      notes.push(`Researchr lookup failed (${sanitizeLookupError(error)}).`);
    }
  } else if (!config.sync.ai_conference_lookup && hasSpecificSearch && candidates.length === 0) {
    notes.push("Online conference lookup is disabled (sync.ai_conference_lookup = false).");
  }

  if (staleLocal && liveCcfddlRefreshed && !liveFoundExact && !officialVerified) {
    notes.push(
      "Local cached record is stale and was not found in the refreshed ccf-ddl feed or official Researchr directory.",
    );
  }

  const verified = options.verifiedConferences;
  if (verified) {
    if (conflictFields.length > 0) {
      // A follow-up verification can disprove a result from before clarification.
      for (const [id, entry] of verified) {
        if (entry.conf_key.toUpperCase() === singleConfKey && entry.year === resolvedYear) {
          verified.delete(id);
        }
      }
    } else {
      for (const entry of candidates) {
        if (
          isEligibleVerifiedConference(entry, nowIso, {
            confKey: singleConfKey,
            year: resolvedYear,
          })
        ) {
          verified.set(entry.id, entry);
        }
      }
    }
  }

  if (candidates.length > 0) {
    return {
      status: "found",
      sources_checked: sourcesChecked,
      online_lookup_enabled: onlineEnabled,
      ...(conflictFields.length > 0 ? { has_conflict: true, conflict_fields: conflictFields } : {}),
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
      conferences: candidates,
    };
  }

  return {
    status: networkError ? "unavailable" : "not_found",
    sources_checked: sourcesChecked,
    online_lookup_enabled: onlineEnabled,
    note:
      notes.join(" ") ||
      (hasSpecificSearch
        ? "No matching conference edition found."
        : "No conferences matched the local catalog."),
    conferences: [],
  };
}
