import type { VerifiedConferenceEntry } from "../core/repos/conferences.ts";
import { parseConferenceDeadline } from "../core/services/time.ts";

export const RESEARCHR_DIRECTORY_URL = "https://conf.researchr.org/";
const RESEARCHR_ORIGIN = "https://conf.researchr.org";

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const RESEARCH_TRACK_RE = /^(?:(?:research|technical)(?:\s+papers?)?|main)(?:\s+track)?$/i;
const ROUND_LABEL_RE =
  /\b((?:round|cycle)\s*\d+|(?:spring|summer|fall|autumn|winter)\s+(?:round|cycle))\b/i;

function decodeHtmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
    if (entity.startsWith("#")) {
      const hex = entity[1]?.toLowerCase() === "x";
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return HTML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function slugifyRound(label: string): string {
  const cleaned = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 40) : "main";
}

function formatYmdIfValid(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function validateResearchrEditionUrl(
  rawUrl: string,
  expectedYear: number,
): { url: string; slug: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.origin !== RESEARCHR_ORIGIN) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const match = /^\/home\/([a-z0-9][a-z0-9-]*)$/i.exec(parsed.pathname);
  const slug = match?.[1];
  if (!slug) return null;
  if (!new RegExp(`(?:^|-)${expectedYear}(?:$|-)`).test(slug)) return null;
  return { url: `${RESEARCHR_ORIGIN}/home/${slug}`, slug };
}

function parseResearchrDateText(rawDate: string): string | null {
  const cleaned = stripHtmlTags(rawDate);
  if (!cleaned) return null;
  // For date ranges (e.g. "Mon 22 Mar - Thu 25 Mar 2027"), use the end date.
  const endPart = cleaned.split(/\s+[-–—]\s+/).at(-1) ?? cleaned;

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(endPart);
  if (isoMatch) {
    return formatYmdIfValid(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }
  const dmyMatch = /^(?:[A-Za-z]{3,9},?\s+)?(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/.exec(endPart);
  if (dmyMatch?.[1] && dmyMatch[2] && dmyMatch[3]) {
    const month = MONTH_MAP[dmyMatch[2].toLowerCase()];
    if (!month) return null;
    return formatYmdIfValid(Number(dmyMatch[3]), month, Number(dmyMatch[1]));
  }
  const mdyMatch = /^(?:[A-Za-z]{3,9},?\s+)?([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/.exec(endPart);
  if (mdyMatch?.[1] && mdyMatch[2] && mdyMatch[3]) {
    const month = MONTH_MAP[mdyMatch[1].toLowerCase()];
    if (!month) return null;
    return formatYmdIfValid(Number(mdyMatch[3]), month, Number(mdyMatch[2]));
  }
  return null;
}

function extractResearchrTimezone(rowHtml: string): string | null {
  const titleMatch = /title="Timezone:\s*([^"]+)"/i.exec(rowHtml);
  const raw = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]).trim() : "";
  if (!raw) return null;

  let candidate: string | null = null;
  if (/\bAoE\b/i.test(raw) || /anywhere on earth/i.test(raw)) {
    candidate = "AoE";
  } else {
    const offsetMatch = /\b(UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\s*h?\b/i.exec(raw);
    if (offsetMatch?.[1] && offsetMatch[2] && offsetMatch[3]) {
      const mins = offsetMatch[4] ? `:${offsetMatch[4]}` : "";
      candidate = `${offsetMatch[1].toUpperCase()}${offsetMatch[2]}${offsetMatch[3]}${mins}`;
    } else {
      const abbrMatch =
        /^([A-Z]{2,5})\b/.exec(raw.toUpperCase()) ?? /\(([A-Z]{2,5})\)/.exec(raw.toUpperCase());
      if (abbrMatch?.[1]) candidate = abbrMatch[1];
    }
  }
  return candidate;
}

export function parseResearchrDirectoryIndex(
  html: string,
  confKey: string,
  year: number,
): { url: string; slug: string; title: string } | null {
  const exactTitleRe = new RegExp(`^${escapeRegExp(confKey.trim())}\\s+${year}$`, "i");
  const rowRe = /<tr\b[^>]*class="[^"]*edition-row[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;

  for (const row of html.matchAll(rowRe)) {
    const fullRowTag = row[0];
    const body = row[1] ?? "";
    const h3Match = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(body);
    if (!h3Match?.[1]) continue;
    const h3LinkMatch = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(h3Match[1]);
    const rowHref = h3LinkMatch?.[1] ?? /<tr\b[^>]*href="([^"]+)"/i.exec(fullRowTag)?.[1] ?? "";
    const titleText = stripHtmlTags(h3LinkMatch?.[2] ?? h3Match[1]);
    if (!exactTitleRe.test(titleText)) continue;
    const validated = validateResearchrEditionUrl(rowHref, year);
    if (validated) return { ...validated, title: titleText };
  }

  // Fallback: co-located conference links nested inside an umbrella row (e.g. ECOOP and ISSTA).
  const anchorRe =
    /<a\b[^>]*href="(https:\/\/conf\.researchr\.org\/home\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorRe)) {
    const href = match[1] ?? "";
    const text = stripHtmlTags(match[2] ?? "");
    if (!exactTitleRe.test(text)) continue;
    const validated = validateResearchrEditionUrl(href, year);
    if (validated) return { ...validated, title: text };
  }

  return null;
}

type ResearchrDatePhase = "abstract" | "full" | "rebuttal" | "decision" | "camera_ready";

function classifyResearchrEvent(
  label: string,
): { phase: ResearchrDatePhase; priority: number } | null {
  const lower = label.toLowerCase();
  if (/workshop|artifact|doctoral|poster|demo|journal[\s-]*first|student\s+research/.test(lower)) {
    return null;
  }
  if (/camera[\s-]*ready/.test(lower)) return { phase: "camera_ready", priority: 2 };
  if (/author\s+response|rebuttal/.test(lower)) return { phase: "rebuttal", priority: 2 };
  if (/final\s+notification/.test(lower)) return { phase: "decision", priority: 3 };
  if (/acceptance\s+notification|notification\s+of\s+acceptance/.test(lower)) {
    return { phase: "decision", priority: 2 };
  }
  if (/notification/.test(lower) && !/\b(initial|early)\b/.test(lower)) {
    return { phase: "decision", priority: 1 };
  }
  if (/abstract/.test(lower) && !/revision/.test(lower)) return { phase: "abstract", priority: 2 };
  if (
    /(?:full\s+paper|paper\s+submission|submission\s+deadline|manuscript\s+submission)/.test(
      lower,
    ) &&
    !/revision/.test(lower)
  ) {
    return { phase: "full", priority: 2 };
  }
  return null;
}

export interface ParseResearchrHomeResult {
  entries: VerifiedConferenceEntry[];
  warning?: string;
}

export function parseResearchrEditionHome(
  html: string,
  info: { confKey: string; year: number; editionSlug: string; editionUrl: string },
): ParseResearchrHomeResult {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const edition = new RegExp(`\\b${escapeRegExp(info.confKey)}\\s+${info.year}\\b`, "i");
  if (![titleMatch, h1Match].some((m) => edition.test(stripHtmlTags(m?.[1] ?? "")))) {
    return { entries: [], warning: "Official page heading did not match conference and year." };
  }

  const placeDivMatch = /<div\b[^>]*class="[^"]*\bplace\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html);
  const placeCombined = placeDivMatch?.[1] ? stripHtmlTags(placeDivMatch[1]) : "";
  let dateText = "";
  let place = "";
  if (placeCombined) {
    const splitMatch = /^(.*\b\d{4})\s+(.+)$/.exec(placeCombined);
    if (splitMatch?.[1] && splitMatch[2]) {
      dateText = splitMatch[1].trim();
      place = splitMatch[2].trim();
    } else {
      dateText = placeCombined;
    }
  }

  const tableMatch =
    /<table\b[^>]*class="[^"]*important-dates-in-sidebar[^"]*"[^>]*>([\s\S]*?)<\/table>/i.exec(
      html,
    );
  if (!tableMatch?.[1]) {
    return { entries: [], warning: "Official page did not contain an important-dates table." };
  }
  const trMatches = [...tableMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (trMatches.length === 0) return { entries: [] };

  // Conservatively require explicit research-track labels so workshops/other tracks are never mislabeled.
  const anyTrackLabeled = trMatches.some((m) => /<em\b[^>]*>[\s\S]*?<\/em>/i.test(m[1] ?? ""));
  if (!anyTrackLabeled) {
    return {
      entries: [],
      warning: "Official page dates lacked explicit track labels; skipped to avoid mixing tracks.",
    };
  }

  interface RoundBucket {
    roundKey: string;
    roundLabel: string;
    track: string | null;
    timezones: Set<string>;
    missingTimezone: boolean;
    phases: Partial<Record<ResearchrDatePhase, { iso: string | null; priority: number }>>;
  }
  const buckets = new Map<string, RoundBucket>();

  for (const tr of trMatches) {
    const rowHtml = tr[1] ?? "";
    const emMatch = /<em\b[^>]*>([\s\S]*?)<\/em>/i.exec(rowHtml);
    if (!emMatch?.[1]) continue;
    const trackName = stripHtmlTags(emMatch[1]);
    if (!RESEARCH_TRACK_RE.test(trackName)) continue;

    // The track separates the date and event. Researchr bolds only some deadlines.
    const rawDate = rowHtml.slice(0, emMatch.index);
    const eventLabel = stripHtmlTags(rowHtml.slice(emMatch.index + emMatch[0].length));
    const classified = classifyResearchrEvent(eventLabel);
    if (!classified) continue;

    const ymd = parseResearchrDateText(rawDate);
    if (!ymd) continue;

    const tz = extractResearchrTimezone(rowHtml);
    const roundMatch = ROUND_LABEL_RE.exec(eventLabel);
    const roundLabel = roundMatch?.[1]?.trim() ?? "";
    const roundKey = roundLabel ? slugifyRound(roundLabel) : "main";

    let bucket = buckets.get(roundKey);
    if (!bucket) {
      bucket = {
        roundKey,
        roundLabel,
        track: trackName,
        timezones: new Set(),
        missingTimezone: false,
        phases: {},
      };
      buckets.set(roundKey, bucket);
    }

    if (!tz) {
      bucket.missingTimezone = true;
      continue;
    }
    const iso = parseConferenceDeadline(ymd, tz);
    if (!iso) {
      bucket.missingTimezone = true;
      continue;
    }
    bucket.timezones.add(tz);

    const prev = bucket.phases[classified.phase];
    if (!prev || classified.priority > prev.priority) {
      bucket.phases[classified.phase] = { iso, priority: classified.priority };
    } else if (classified.priority === prev.priority && iso !== prev.iso) {
      // Unlabeled rounds must not collapse into whichever date came last.
      prev.iso = null;
    }
  }

  const warnings: string[] = [];
  const entries: VerifiedConferenceEntry[] = [];
  for (const bucket of buckets.values()) {
    if (Object.values(bucket.phases).some((phase) => phase.iso === null)) {
      warnings.push("Ambiguous dates within one round were omitted.");
    }
    const abstractAt = bucket.phases.abstract?.iso ?? null;
    const deadlineAt = bucket.phases.full?.iso ?? null;
    const rebuttalAt = bucket.phases.rebuttal?.iso ?? null;
    const decisionAt = bucket.phases.decision?.iso ?? null;
    const cameraReadyAt = bucket.phases.camera_ready?.iso ?? null;
    if (!abstractAt && !deadlineAt && !rebuttalAt && !decisionAt && !cameraReadyAt) continue;

    const tzList = [...bucket.timezones];
    const hasMixedTz = tzList.length > 1;
    if (hasMixedTz) {
      warnings.push(`Mixed time zones on official page (${tzList.join(", ")}).`);
    }
    if (bucket.missingTimezone) {
      warnings.push("Some official dates lacked a reliable timezone and were omitted.");
    }

    entries.push({
      id: `researchr:${info.editionSlug}:${bucket.roundKey === "main" ? "research-papers" : bucket.roundKey}`,
      source: "researchr",
      conf_key: info.confKey.toUpperCase(),
      title: info.confKey.toUpperCase(),
      description: "",
      sub: "",
      rank_ccf: null,
      year: info.year,
      edition_id: info.editionSlug,
      round_key: bucket.roundKey,
      round_label: bucket.roundLabel,
      track: bucket.track,
      timezone: hasMixedTz ? "mixed" : (tzList[0] ?? null),
      abstract_at: abstractAt,
      deadline_at: deadlineAt,
      rebuttal_at: rebuttalAt,
      decision_at: decisionAt,
      camera_ready_at: cameraReadyAt,
      is_tbd: deadlineAt === null,
      date_text: dateText,
      place,
      link: info.editionUrl,
      source_url: info.editionUrl,
    });
  }

  return {
    entries,
    ...(warnings.length > 0 ? { warning: Array.from(new Set(warnings)).join(" ") } : {}),
  };
}
