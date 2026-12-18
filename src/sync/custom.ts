import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { parseConferenceDeadline } from "../core/services/time.ts";
import { computeConferenceHash } from "./ccfddl.ts";
import type { NormalizedConferenceEntry } from "./types.ts";

const FlatCustomConferenceSchema = z.object({
  conf_key: z.string().min(1),
  title: z.string().optional(),
  description: z.string().default(""),
  sub: z.string().default("CUSTOM"),
  rank_ccf: z.string().nullable().default(null),
  rank_core: z.string().nullable().default(null),
  rank_thcpl: z.string().nullable().default(null),
  year: z.number().int().positive(),
  edition_id: z.string().min(1),
  round_key: z.string().min(1).default("main"),
  round_label: z.string().default(""),
  timezone: z.string().default("AoE"),
  abstract_deadline: z.string().nullable().default(null),
  deadline: z.string().nullable().default(null),
  rebuttal_deadline: z.string().nullable().default(null),
  decision_deadline: z.string().nullable().default(null),
  date_text: z.string().default(""),
  place: z.string().default(""),
  link: z.string().default(""),
});

const NestedTimelineSchema = z.object({
  round_key: z.string().min(1).optional(),
  comment: z.string().default(""),
  abstract_deadline: z.string().nullable().default(null),
  deadline: z.string().nullable().default(null),
  rebuttal_deadline: z.string().nullable().default(null),
  decision_deadline: z.string().nullable().default(null),
});

const NestedEditionSchema = z.object({
  year: z.number().int().positive(),
  id: z.string().min(1),
  timezone: z.string().default("AoE"),
  date_text: z.string().default(""),
  date: z.string().default(""),
  place: z.string().default(""),
  link: z.string().default(""),
  timeline: z.array(NestedTimelineSchema).default([]),
});

const NestedCustomConferenceSchema = z.object({
  key: z.string().min(1).optional(),
  conf_key: z.string().min(1).optional(),
  title: z.string().optional(),
  description: z.string().default(""),
  sub: z.string().default("CUSTOM"),
  rank_ccf: z.string().nullable().default(null),
  rank_core: z.string().nullable().default(null),
  rank_thcpl: z.string().nullable().default(null),
  editions: z.array(NestedEditionSchema).min(1),
});

const CustomConferenceEntrySchema = z.union([
  NestedCustomConferenceSchema,
  FlatCustomConferenceSchema,
]);

const CustomConferencesFileSchema = z.object({
  conferences: z.array(CustomConferenceEntrySchema).default([]),
});

function slugifyRoundKey(label: string, index: number): string {
  const cleaned = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 40) : `round-${index + 1}`;
}

export function loadCustomConferences(filePath: string): NormalizedConferenceEntry[] {
  if (!existsSync(filePath)) {
    return [];
  }

  const rawText = readFileSync(filePath, "utf8");
  if (!rawText.trim()) {
    return [];
  }

  const parsedToml = Bun.TOML.parse(rawText);
  const validated = CustomConferencesFileSchema.parse(parsedToml);
  const entries: NormalizedConferenceEntry[] = [];

  for (const item of validated.conferences) {
    if ("editions" in item) {
      const rawKey = item.conf_key ?? item.key;
      if (!rawKey) {
        throw new Error("Nested custom conference entry requires either 'key' or 'conf_key'.");
      }
      const confKey = rawKey.trim().toUpperCase();
      const title = item.title?.trim() || confKey;

      for (const edition of item.editions) {
        const dateText = edition.date_text || edition.date;
        if (edition.timeline.length === 0) {
          const base: Omit<NormalizedConferenceEntry, "raw_hash"> = {
            id: `custom:${edition.id}:main`,
            source: "custom",
            conf_key: confKey,
            title,
            description: item.description,
            sub: item.sub.toUpperCase(),
            rank_ccf: item.rank_ccf,
            rank_core: item.rank_core,
            rank_thcpl: item.rank_thcpl,
            year: edition.year,
            edition_id: edition.id,
            round_key: "main",
            round_label: "",
            timezone: edition.timezone,
            abstract_at: null,
            deadline_at: null,
            rebuttal_at: null,
            decision_at: null,
            is_tbd: true,
            date_text: dateText,
            place: edition.place,
            link: edition.link,
          };
          entries.push({ ...base, raw_hash: computeConferenceHash(base) });
          continue;
        }

        const usedKeys = new Set<string>();
        for (let i = 0; i < edition.timeline.length; i++) {
          const round = edition.timeline[i];
          if (!round) continue;

          let roundKey =
            round.round_key ??
            (edition.timeline.length === 1 ? "main" : slugifyRoundKey(round.comment, i));
          if (usedKeys.has(roundKey)) {
            roundKey = `${roundKey}-${i + 1}`;
          }
          usedKeys.add(roundKey);

          const abstractAt = parseConferenceDeadline(round.abstract_deadline, edition.timezone);
          const deadlineAt = parseConferenceDeadline(round.deadline, edition.timezone);
          const rebuttalAt = parseConferenceDeadline(round.rebuttal_deadline, edition.timezone);
          const decisionAt = parseConferenceDeadline(round.decision_deadline, edition.timezone);

          const base: Omit<NormalizedConferenceEntry, "raw_hash"> = {
            id: `custom:${edition.id}:${roundKey}`,
            source: "custom",
            conf_key: confKey,
            title,
            description: item.description,
            sub: item.sub.toUpperCase(),
            rank_ccf: item.rank_ccf,
            rank_core: item.rank_core,
            rank_thcpl: item.rank_thcpl,
            year: edition.year,
            edition_id: edition.id,
            round_key: roundKey,
            round_label: round.comment,
            timezone: edition.timezone,
            abstract_at: abstractAt,
            deadline_at: deadlineAt,
            rebuttal_at: rebuttalAt,
            decision_at: decisionAt,
            is_tbd: deadlineAt === null,
            date_text: dateText,
            place: edition.place,
            link: edition.link,
          };
          entries.push({ ...base, raw_hash: computeConferenceHash(base) });
        }
      }
      continue;
    }

    const confKey = item.conf_key.trim().toUpperCase();
    const abstractAt = parseConferenceDeadline(item.abstract_deadline, item.timezone);
    const deadlineAt = parseConferenceDeadline(item.deadline, item.timezone);
    const rebuttalAt = parseConferenceDeadline(item.rebuttal_deadline, item.timezone);
    const decisionAt = parseConferenceDeadline(item.decision_deadline, item.timezone);

    const base: Omit<NormalizedConferenceEntry, "raw_hash"> = {
      id: `custom:${item.edition_id}:${item.round_key}`,
      source: "custom",
      conf_key: confKey,
      title: item.title?.trim() || confKey,
      description: item.description,
      sub: item.sub.toUpperCase(),
      rank_ccf: item.rank_ccf,
      rank_core: item.rank_core,
      rank_thcpl: item.rank_thcpl,
      year: item.year,
      edition_id: item.edition_id,
      round_key: item.round_key,
      round_label: item.round_label,
      timezone: item.timezone,
      abstract_at: abstractAt,
      deadline_at: deadlineAt,
      rebuttal_at: rebuttalAt,
      decision_at: decisionAt,
      is_tbd: deadlineAt === null,
      date_text: item.date_text,
      place: item.place,
      link: item.link,
    };

    entries.push({
      ...base,
      raw_hash: computeConferenceHash(base),
    });
  }

  return entries;
}
