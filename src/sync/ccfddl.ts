import { parse as parseYaml } from "yaml";
import { parseConferenceDeadline } from "../core/services/time.ts";
import type { NormalizedConferenceEntry } from "./types.ts";

interface RawTimelineEntry {
  abstract_deadline?: unknown;
  deadline?: unknown;
  rebuttal_deadline?: unknown;
  rebuttal?: unknown;
  decision_deadline?: unknown;
  decision?: unknown;
  notification?: unknown;
  comment?: unknown;
}

interface RawConfEdition {
  year?: unknown;
  id?: unknown;
  link?: unknown;
  timeline?: unknown;
  timezone?: unknown;
  date?: unknown;
  place?: unknown;
}

interface RawConfSeries {
  title?: unknown;
  description?: unknown;
  sub?: unknown;
  rank?: {
    ccf?: unknown;
    core?: unknown;
    thcpl?: unknown;
  };
  confs?: unknown;
}

export type FetchLike = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface FetchCcfddlOptions {
  url: string;
  etag?: string | null;
  fetchImpl?: FetchLike;
}

export interface FetchCcfddlResult {
  notModified: boolean;
  etag: string | null;
  body: string | null;
}

function asString(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  return fallback;
}

function asNullableString(value: unknown): string | null {
  const s = asString(value);
  return s.length > 0 ? s : null;
}

function slugifyRoundKey(comment: string, fallbackIndex: number): string {
  const cleaned = comment
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 40) : `round-${fallbackIndex + 1}`;
}

export function computeConferenceHash(entry: Omit<NormalizedConferenceEntry, "raw_hash">): string {
  const canonical = JSON.stringify({
    id: entry.id,
    conf_key: entry.conf_key,
    title: entry.title,
    sub: entry.sub,
    rank_ccf: entry.rank_ccf,
    rank_core: entry.rank_core,
    rank_thcpl: entry.rank_thcpl,
    year: entry.year,
    edition_id: entry.edition_id,
    round_key: entry.round_key,
    round_label: entry.round_label,
    timezone: entry.timezone,
    abstract_at: entry.abstract_at,
    deadline_at: entry.deadline_at,
    rebuttal_at: entry.rebuttal_at,
    decision_at: entry.decision_at,
    is_tbd: entry.is_tbd,
    date_text: entry.date_text,
    place: entry.place,
    link: entry.link,
  });
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(canonical);
  return hasher.digest("hex");
}

export function parseCcfddlYaml(yamlText: string): NormalizedConferenceEntry[] {
  const parsed: unknown = parseYaml(yamlText);
  if (!Array.isArray(parsed)) {
    throw new Error("Invalid ccf-ddl YAML: expected a top-level array.");
  }

  const entries: NormalizedConferenceEntry[] = [];

  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const series = item as RawConfSeries;
    const confKey = asString(series.title).toUpperCase();
    if (!confKey) continue;

    const description = asString(series.description);
    const sub = asString(series.sub).toUpperCase();
    const rankCcf = asNullableString(series.rank?.ccf);
    const rankCore = asNullableString(series.rank?.core);
    const rankThcpl = asNullableString(series.rank?.thcpl);
    const confs = Array.isArray(series.confs) ? (series.confs as RawConfEdition[]) : [];

    for (const edition of confs) {
      if (!edition || typeof edition !== "object") continue;
      const year = Number(edition.year);
      if (!Number.isInteger(year) || year <= 0) continue;

      const editionId = asString(edition.id, `${confKey.toLowerCase()}${String(year).slice(-2)}`);
      const timezone = asString(edition.timezone, "AoE");
      const dateText = asString(edition.date);
      const place = asString(edition.place);
      const link = asString(edition.link);
      const timeline = Array.isArray(edition.timeline)
        ? (edition.timeline as RawTimelineEntry[])
        : [];

      if (timeline.length === 0) {
        const base: Omit<NormalizedConferenceEntry, "raw_hash"> = {
          id: `ccfddl:${editionId}:main`,
          source: "ccfddl",
          conf_key: confKey,
          title: confKey,
          description,
          sub,
          rank_ccf: rankCcf,
          rank_core: rankCore,
          rank_thcpl: rankThcpl,
          year,
          edition_id: editionId,
          round_key: "main",
          round_label: "",
          timezone,
          abstract_at: null,
          deadline_at: null,
          rebuttal_at: null,
          decision_at: null,
          is_tbd: true,
          date_text: dateText,
          place,
          link,
        };
        entries.push({ ...base, raw_hash: computeConferenceHash(base) });
        continue;
      }

      const usedKeys = new Set<string>();
      for (let i = 0; i < timeline.length; i++) {
        const round = timeline[i];
        if (!round || typeof round !== "object") continue;

        const roundLabel = asString(round.comment);
        let roundKey = timeline.length === 1 ? "main" : slugifyRoundKey(roundLabel, i);
        if (usedKeys.has(roundKey)) {
          roundKey = `${roundKey}-${i + 1}`;
        }
        usedKeys.add(roundKey);

        const rawDeadline = asNullableString(round.deadline);
        const deadlineAt = parseConferenceDeadline(rawDeadline, timezone);
        const abstractAt = parseConferenceDeadline(
          asNullableString(round.abstract_deadline),
          timezone,
        );
        const rebuttalAt = parseConferenceDeadline(
          asNullableString(round.rebuttal_deadline ?? round.rebuttal),
          timezone,
        );
        const decisionAt = parseConferenceDeadline(
          asNullableString(round.decision_deadline ?? round.decision ?? round.notification),
          timezone,
        );

        const base: Omit<NormalizedConferenceEntry, "raw_hash"> = {
          id: `ccfddl:${editionId}:${roundKey}`,
          source: "ccfddl",
          conf_key: confKey,
          title: confKey,
          description,
          sub,
          rank_ccf: rankCcf,
          rank_core: rankCore,
          rank_thcpl: rankThcpl,
          year,
          edition_id: editionId,
          round_key: roundKey,
          round_label: roundLabel,
          timezone,
          abstract_at: abstractAt,
          deadline_at: deadlineAt,
          rebuttal_at: rebuttalAt,
          decision_at: decisionAt,
          is_tbd: deadlineAt === null,
          date_text: dateText,
          place,
          link,
        };
        entries.push({ ...base, raw_hash: computeConferenceHash(base) });
      }
    }
  }

  return entries;
}

export async function fetchCcfddlFeed(options: FetchCcfddlOptions): Promise<FetchCcfddlResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Accept: "text/yaml, text/plain, */*",
  };
  if (options.etag) {
    headers["If-None-Match"] = options.etag;
  }

  const response = await fetchFn(options.url, { headers });
  const nextEtag = response.headers.get("etag") ?? options.etag ?? null;

  if (response.status === 304) {
    return { notModified: true, etag: nextEtag, body: null };
  }

  if (!response.ok) {
    throw new Error(`ccf-ddl fetch failed: HTTP ${response.status} ${response.statusText}`);
  }

  return {
    notModified: false,
    etag: nextEtag,
    body: await response.text(),
  };
}
