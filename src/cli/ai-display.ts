import { formatLocalIsoMs } from "../ai/context.ts";
import { formatConferenceReference } from "../ai/intake.ts";
import { PHASE_LABEL_ZH, type PromptLanguage, type StagedMilestone } from "../ai/tools.ts";
import type { VerifiedConferenceEntry } from "../core/repos/conferences.ts";
import { derivePhasesFromCatalog } from "../core/repos/milestones.ts";
import { formatConferenceSourceTime } from "../core/services/time.ts";
import type { MilestonePhase } from "../core/types.ts";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  strike: "\x1b[9m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
};
export function shouldUseAnsi(
  output: { isTTY?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!output.isTTY) return false;
  if (env.NO_COLOR) return false;
  if ((env.TERM ?? "").toLowerCase() === "dumb") return false;
  return true;
}

type AnsiStyler = typeof ANSI;

const PLAIN_STYLER: AnsiStyler = {
  reset: "",
  bold: "",
  dim: "",
  strike: "",
  cyan: "",
  green: "",
  yellow: "",
};

export function createAnsiStyler(useColor: boolean): AnsiStyler {
  return useColor ? ANSI : PLAIN_STYLER;
}

// Keep each shortcut with its action, even if a wide glyph ends the line.
export function formatActionHints(
  hints: readonly [key: string, label: string][],
  columns: number,
  s: AnsiStyler,
): string[] {
  const lines: string[] = [];
  let line = "";
  for (const [key, label] of hints) {
    const keyStyle = key === "Enter" ? s.cyan : s.bold;
    const part = `${keyStyle}${key}${s.reset} ${s.dim}${label}${s.reset}`;
    if (line && Bun.stringWidth(`${line}  ${part}`) > columns) {
      lines.push(line);
      line = "";
    }
    line += (line ? "  " : "") + part;
  }
  if (line) lines.push(line);
  return lines;
}

function padDisplayWidth(text: string, targetWidth: number): string {
  const missing = targetWidth - Bun.stringWidth(text);
  return missing > 0 ? `${text}${" ".repeat(missing)}` : text;
}

export const PHASE_LABEL_EN: Record<MilestonePhase, string> = {
  abstract: "Abstract",
  full: "Full Paper",
  rebuttal: "Rebuttal",
  decision: "Decision",
  camera_ready: "Camera Ready",
  release: "Release",
  deadline: "Deadline",
  custom: "Milestone",
};

type PhaseTime = Pick<StagedMilestone, "phase" | "deadline_at">;

// The same layout is used for verified facts, navigable preview rows and persisted
// milestones. Keep the per-phase rows separate so wrapped lines never become choices.
export function deadlineTable(
  phases: readonly PhaseTime[],
  timezone: string | null,
  lang: PromptLanguage,
  width: number,
  s: AnsiStyler,
) {
  const zh = lang === "zh";
  const tz = timezone?.trim();
  const times = phases.map(({ phase, deadline_at }) => {
    const local = formatLocalIsoMs(new Date(deadline_at));
    return {
      label: zh ? PHASE_LABEL_ZH[phase] : PHASE_LABEL_EN[phase],
      time: local.slice(0, 19).replace("T", " "),
      offset: `UTC${local.slice(-6)}`,
      source: tz && tz !== "local" ? formatConferenceSourceTime(deadline_at, tz) : null,
    };
  });
  const source = tz && times.some((t) => t.source) ? tz : "";
  // A submission and its decision may fall on opposite sides of a DST change.
  const offset = times.every((t) => t.offset === times[0]?.offset) ? times[0]?.offset : undefined;
  const localTitle = zh ? "本地时间" : "Local";
  const localHead = offset ? `${localTitle} (${offset})` : localTitle;
  const sourceTitle = zh ? "原时区" : "Source";
  const sourceHead = source ? `${sourceTitle} (${source})` : "";
  const zones = [
    offset ? `${zh ? "本地" : "Local"} ${offset}` : localTitle,
    source && `${sourceTitle} ${source}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const phaseTitle = zh ? "阶段" : "Phase";
  const labelWidth = Math.max(
    Bun.stringWidth(phaseTitle),
    ...times.map((t) => Bun.stringWidth(t.label)),
  );
  const localWidth = Math.max(Bun.stringWidth(localHead), offset ? 19 : 29);
  const wide =
    labelWidth + 2 + localWidth + (source ? 2 + Math.max(19, Bun.stringWidth(sourceHead)) : 0) <=
    width;
  const row = (label: string, local: string, original: string) =>
    padDisplayWidth(label, labelWidth) +
    "  " +
    (original ? `${padDisplayWidth(local, localWidth)}  ${original}` : local);
  const header = wide ? row(phaseTitle, localHead, sourceHead) : zones;
  const rows = times.map(({ label, time, offset: localOffset, source: original }) => {
    const local = offset ? time : `${time} ${localOffset}`;
    if (wide) {
      return [row(label, local, original ? `${s.dim}${original}${s.reset}` : "")];
    }
    const stackWidth = Math.max(labelWidth, Bun.stringWidth(source));
    if (offset && stackWidth + 2 + 19 <= width) {
      const lines = [`${padDisplayWidth(label, stackWidth)}  ${time}`];
      if (original)
        lines.push(`${s.dim}${padDisplayWidth(source, stackWidth)}  ${original}${s.reset}`);
      return lines;
    }
    const stack = (zone: string, date: string) =>
      Bun.stringWidth(zone) + 1 + 19 <= width ? [`${zone} ${date}`] : [zone, date];
    return [label, ...stack(localOffset, time), ...(original ? stack(source, original) : [])];
  });
  return { header, zones, wide, rows };
}

export function formatConferenceScheduleLines(
  entry: VerifiedConferenceEntry,
  lang: PromptLanguage,
  options: { columns?: number; useColor?: boolean } = {},
): string[] {
  const cols = options.columns ?? 80;
  const s = createAnsiStyler(options.useColor ?? false);
  const reference = formatConferenceReference(entry, lang);
  const title = formatConferenceReference({ ...entry, link: "" }, lang);
  const lines = [`${s.bold}${s.cyan}${title}${s.reset}`];
  if (entry.link) {
    // Let the terminal wrap a long URL so copying the link still works.
    if (Bun.stringWidth(reference) <= cols && reference === `${title} · ${entry.link}`) {
      lines[0] += `${s.dim} · ${entry.link}${s.reset}`;
    } else lines.push(`${s.dim}${entry.link}${s.reset}`);
  }
  const phases = derivePhasesFromCatalog(entry);
  if (phases.length > 0) {
    const table = deadlineTable(phases, entry.timezone, lang, cols - 2, s);
    lines.push(`  ${s.dim}${table.header}${s.reset}`);
    for (const row of table.rows) for (const line of row) lines.push(`  ${line}`);
  }
  return lines;
}

export function formatGroupedMilestoneLines(
  milestones: readonly Pick<StagedMilestone, "venue" | "phase" | "deadline_at" | "timezone">[],
  lang: PromptLanguage,
  options: { columns?: number; useColor?: boolean; areaLabel?: string } = {},
): string[] {
  const first = milestones[0];
  if (!first) return [];
  const s = createAnsiStyler(options.useColor ?? false);
  const title = first.venue + (options.areaLabel ? ` [${options.areaLabel}]` : "");
  const table = deadlineTable(milestones, first.timezone, lang, (options.columns ?? 80) - 4, s);
  const lines = [`  • ${s.bold}${title}${s.reset}`, `    ${s.dim}${table.header}${s.reset}`];
  for (const row of table.rows) for (const line of row) lines.push(`    ${line}`);
  return lines;
}
