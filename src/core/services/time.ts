import type { RecurrenceRule } from "../types.ts";

export type CountdownUrgency = "overdue" | "critical" | "warning" | "normal" | "none";

export interface CountdownInfo {
  text: string;
  urgency: CountdownUrgency;
  diffMs: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

const RELATIVE_RE = /^(\d+)([mhdw])$/i;
const TIME_ONLY_RE = /^(\d{1,2}):(\d{2})$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const ISO_WITH_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|([+-])(\d{2}):?(\d{2}))$/;

function isValidLocalDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const candidate = new Date(year, month - 1, day);
  return (
    candidate.getFullYear() === year &&
    candidate.getMonth() === month - 1 &&
    candidate.getDate() === day
  );
}

function isValidClock(hour: number, minute: number, second = 0): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function parseIsoWithTz(input: string): string | null {
  const isoMatch = ISO_WITH_TZ_RE.exec(input);
  if (!isoMatch) return null;
  const year = Number(isoMatch[1]);
  const month = Number(isoMatch[2]);
  const day = Number(isoMatch[3]);
  const hour = Number(isoMatch[4]);
  const minute = Number(isoMatch[5]);
  const second = isoMatch[6] ? Number(isoMatch[6]) : 0;
  const tzHour = isoMatch[8] ? Number(isoMatch[8]) : 0;
  const tzMin = isoMatch[9] ? Number(isoMatch[9]) : 0;
  if (
    !isValidLocalDate(year, month, day) ||
    !isValidClock(hour, minute, second) ||
    tzHour > 23 ||
    tzMin > 59
  ) {
    return null;
  }
  const parsed = new Date(input);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function parseTimeInput(raw: string, now: Date = new Date()): string {
  const input = raw.trim();
  if (!input) {
    throw new Error("Time expression cannot be empty.");
  }

  const lower = input.toLowerCase();

  if (lower === "today") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 0).toISOString();
  }

  if (lower === "tomorrow" || lower === "tmr") {
    return new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1,
      23,
      59,
      59,
      0,
    ).toISOString();
  }

  const relMatch = RELATIVE_RE.exec(input);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2]?.toLowerCase();
    const unitMs =
      unit === "m" ? MINUTE_MS : unit === "h" ? HOUR_MS : unit === "d" ? DAY_MS : WEEK_MS;
    return new Date(now.getTime() + amount * unitMs).toISOString();
  }

  const timeOnlyMatch = TIME_ONLY_RE.exec(input);
  if (timeOnlyMatch) {
    const hour = Number(timeOnlyMatch[1]);
    const minute = Number(timeOnlyMatch[2]);
    if (!isValidClock(hour, minute)) {
      throw new Error(`Invalid time "${raw}".`);
    }
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    return target.toISOString();
  }

  const dateOnlyMatch = DATE_ONLY_RE.exec(input);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    if (!isValidLocalDate(year, month, day)) {
      throw new Error(`Invalid date "${raw}".`);
    }
    return new Date(year, month - 1, day, 23, 59, 59, 0).toISOString();
  }

  const dateTimeMatch = DATE_TIME_LOCAL_RE.exec(input);
  if (dateTimeMatch) {
    const year = Number(dateTimeMatch[1]);
    const month = Number(dateTimeMatch[2]);
    const day = Number(dateTimeMatch[3]);
    const hour = Number(dateTimeMatch[4]);
    const minute = Number(dateTimeMatch[5]);
    const second = dateTimeMatch[6] ? Number(dateTimeMatch[6]) : 0;
    if (!isValidLocalDate(year, month, day) || !isValidClock(hour, minute, second)) {
      throw new Error(`Invalid datetime "${raw}".`);
    }
    return new Date(year, month - 1, day, hour, minute, second, 0).toISOString();
  }

  if (ISO_WITH_TZ_RE.test(input)) {
    const parsed = parseIsoWithTz(input);
    if (!parsed) {
      throw new Error(`Invalid ISO8601 timestamp "${raw}".`);
    }
    return parsed;
  }

  throw new Error(
    `Unsupported time expression "${raw}". Expected e.g. 30m, 12h, 3d, 2w, today, tomorrow, 14:30, 2026-12-21, or ISO8601.`,
  );
}

function formatDurationCompact(absMs: number): string {
  if (absMs < MINUTE_MS) {
    return "<1m";
  }
  if (absMs < HOUR_MS) {
    return `${Math.floor(absMs / MINUTE_MS)}m`;
  }
  if (absMs < DAY_MS) {
    return `${Math.floor(absMs / HOUR_MS)}h`;
  }
  return `${Math.floor(absMs / DAY_MS)}d`;
}

export function formatCountdown(
  iso: string | null | undefined,
  now: Date = new Date(),
): CountdownInfo {
  if (!iso) {
    return { text: "", urgency: "none", diffMs: 0 };
  }

  const targetMs = new Date(iso).getTime();
  if (Number.isNaN(targetMs)) {
    return { text: "", urgency: "none", diffMs: 0 };
  }

  const diffMs = targetMs - now.getTime();
  if (diffMs < 0) {
    const absMs = Math.abs(diffMs);
    const label = absMs < MINUTE_MS ? "-1m" : `-${formatDurationCompact(absMs)}`;
    return { text: label, urgency: "overdue", diffMs };
  }

  if (diffMs < DAY_MS) {
    return { text: formatDurationCompact(diffMs), urgency: "critical", diffMs };
  }

  if (diffMs < WEEK_MS) {
    return { text: `${Math.ceil(diffMs / DAY_MS)}d`, urgency: "warning", diffMs };
  }

  return { text: `${Math.ceil(diffMs / DAY_MS)}d`, urgency: "normal", diffMs };
}

export function formatWaitingDuration(
  iso: string | null | undefined,
  now: Date = new Date(),
): string {
  if (!iso) {
    return "";
  }
  const sinceMs = new Date(iso).getTime();
  if (Number.isNaN(sinceMs)) {
    return "";
  }
  const diffMs = Math.max(0, now.getTime() - sinceMs);
  return formatDurationCompact(diffMs);
}

export function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatShortDeadline(
  iso: string | null | undefined,
  now: Date = new Date(),
  options: { compact?: boolean } = {},
): { text: string; urgency: CountdownInfo["urgency"] } {
  if (!iso) {
    return { text: "", urgency: "none" };
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { text: "", urgency: "none" };
  }
  const cd = formatCountdown(iso, now);
  if (!cd.text) {
    return { text: "", urgency: "none" };
  }

  const mmdd = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (options.compact) {
    return { text: `${mmdd} · ${cd.text}`, urgency: cd.urgency };
  }

  const datePart =
    date.getFullYear() === now.getFullYear() ? mmdd : `${date.getFullYear()}-${mmdd}`;
  const hh = date.getHours();
  const mm = date.getMinutes();
  const timePart = hh === 23 && mm === 59 ? "" : ` ${pad2(hh)}:${pad2(mm)}`;
  return { text: `${datePart}${timePart} (${cd.text})`, urgency: cd.urgency };
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

export function advanceByRecurrence(iso: string, recurrence: RecurrenceRule): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ISO8601 timestamp "${iso}".`);
  }

  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const hour = date.getUTCHours();
  const minute = date.getUTCMinutes();
  const second = date.getUTCSeconds();
  const ms = date.getUTCMilliseconds();

  switch (recurrence) {
    case "daily":
      return new Date(Date.UTC(year, month, day + 1, hour, minute, second, ms)).toISOString();
    case "weekly":
      return new Date(Date.UTC(year, month, day + 7, hour, minute, second, ms)).toISOString();
    case "monthly": {
      const targetYear = month === 11 ? year + 1 : year;
      const targetMonth = (month + 1) % 12;
      const clampedDay = Math.min(day, daysInUtcMonth(targetYear, targetMonth));
      return new Date(
        Date.UTC(targetYear, targetMonth, clampedDay, hour, minute, second, ms),
      ).toISOString();
    }
    case "yearly": {
      const targetYear = year + 1;
      const clampedDay = Math.min(day, daysInUtcMonth(targetYear, month));
      return new Date(
        Date.UTC(targetYear, month, clampedDay, hour, minute, second, ms),
      ).toISOString();
    }
  }
}

export const CONF_TZ_ABBR_OFFSETS: Record<string, number> = {
  AOE: -12 * 60,
  UTC: 0,
  GMT: 0,
  PT: -8 * 60,
  PST: -8 * 60,
  PDT: -7 * 60,
  ET: -5 * 60,
  EST: -5 * 60,
  EDT: -4 * 60,
  CET: 1 * 60,
  CEST: 2 * 60,
  JST: 9 * 60,
  KST: 9 * 60,
  BST: 1 * 60,
  IST: 5 * 60 + 30,
};

const CONF_TZ_OFFSET_RE = /^(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i;
const CONF_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

function resolveTimezoneOffsetMinutes(timezone: string | null | undefined): number | null {
  const raw = timezone?.trim();
  if (!raw) {
    return -12 * 60; // Default to AoE per ccf-ddl convention.
  }

  const upper = raw.toUpperCase();
  const abbr = CONF_TZ_ABBR_OFFSETS[upper];
  if (abbr !== undefined) {
    return abbr;
  }

  const match = CONF_TZ_OFFSET_RE.exec(raw);
  if (match) {
    const sign = match[1] === "-" ? -1 : 1;
    const hours = Number(match[2]);
    const mins = match[3] ? Number(match[3]) : 0;
    if (hours > 14 || mins > 59) {
      return null;
    }
    return sign * (hours * 60 + mins);
  }

  return null;
}

export function formatConferenceSourceTime(iso: string, timezone: string): string | null {
  if (!timezone.trim()) return null;
  const offset = resolveTimezoneOffsetMinutes(timezone);
  const timestamp = Date.parse(iso);
  if (offset === null || !Number.isFinite(timestamp)) return null;
  return new Date(timestamp + offset * 60_000).toISOString().slice(0, 19).replace("T", " ");
}

export function parseConferenceDeadline(
  rawDate: string | null | undefined,
  timezone?: string | null,
): string | null {
  const input = rawDate?.trim();
  if (!input || input.toUpperCase() === "TBD") {
    return null;
  }

  if (ISO_WITH_TZ_RE.test(input)) {
    return parseIsoWithTz(input);
  }

  const match = CONF_DATETIME_RE.exec(input);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 23;
  const minute = hasTime ? Number(match[5]) : 59;
  const second = match[6] !== undefined ? Number(match[6]) : hasTime ? 0 : 59;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInUtcMonth(year, month - 1) ||
    !isValidClock(hour, minute, second)
  ) {
    return null;
  }

  const offsetMinutes = resolveTimezoneOffsetMinutes(timezone);
  if (offsetMinutes === null) {
    return null;
  }

  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0) - offsetMinutes * 60_000;
  return new Date(utcMs).toISOString();
}
