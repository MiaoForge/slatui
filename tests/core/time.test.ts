import { describe, expect, test } from "bun:test";
import {
  advanceByRecurrence,
  formatConferenceSourceTime,
  formatCountdown,
  formatLocalDateTime,
  formatShortDeadline,
  formatWaitingDuration,
  parseConferenceDeadline,
  parseTimeInput,
} from "../../src/core/services/time.ts";

describe("core/services/time", () => {
  test("conference timestamps round trip to source wall time without a local conversion", () => {
    const iso = "2027-01-09T11:59:59.000Z";
    expect(formatConferenceSourceTime(iso, "AoE")).toBe("2027-01-08 23:59:59");
    expect(formatConferenceSourceTime(iso, "UTC+05:30")).toBe("2027-01-09 17:29:59");
    expect(formatConferenceSourceTime(iso, "mixed")).toBeNull();
    expect(formatConferenceSourceTime(iso, "")).toBeNull();
  });

  test("parses relative expressions accurately", () => {
    const now = new Date("2026-12-19T02:00:00.000Z");

    expect(parseTimeInput("30m", now)).toBe("2026-12-19T02:30:00.000Z");
    expect(parseTimeInput("12h", now)).toBe("2026-12-19T14:00:00.000Z");
    expect(parseTimeInput("3d", now)).toBe("2026-12-22T02:00:00.000Z");
    expect(parseTimeInput("2w", now)).toBe("2027-01-02T02:00:00.000Z");
  });

  test("rejects invalid calendar dates and out-of-range clock times in ISO8601", () => {
    expect(() => parseTimeInput("2027-02-30T15:20:00Z")).toThrow(/Invalid ISO8601/);
    expect(() => parseTimeInput("2027-02-28T26:00:00Z")).toThrow(/Invalid ISO8601/);
  });

  test("parses today, tomorrow, HH:mm rollover, dates, and ISO8601", () => {
    const now = new Date(2026, 11, 19, 14, 0, 0, 0);

    const today = new Date(parseTimeInput("today", now));
    expect(today.getFullYear()).toBe(2026);
    expect(today.getMonth()).toBe(11);
    expect(today.getDate()).toBe(19);
    expect(today.getHours()).toBe(23);
    expect(today.getMinutes()).toBe(59);

    const tmr = new Date(parseTimeInput("tmr", now));
    const tomorrow = new Date(parseTimeInput("tomorrow", now));
    expect(tmr.getTime()).toBe(tomorrow.getTime());
    expect(tmr.getDate()).toBe(20);

    // Past HH:mm rolls to tomorrow
    const pastClock = new Date(parseTimeInput("10:30", now));
    expect(pastClock.getDate()).toBe(20);
    expect(pastClock.getHours()).toBe(10);
    expect(pastClock.getMinutes()).toBe(30);

    // Future HH:mm stays today
    const futureClock = new Date(parseTimeInput("16:45", now));
    expect(futureClock.getDate()).toBe(19);
    expect(futureClock.getHours()).toBe(16);
    expect(futureClock.getMinutes()).toBe(45);

    const dateOnly = new Date(parseTimeInput("2026-12-25", now));
    expect(dateOnly.getFullYear()).toBe(2026);
    expect(dateOnly.getMonth()).toBe(11);
    expect(dateOnly.getDate()).toBe(25);
    expect(dateOnly.getHours()).toBe(23);

    const dateTime = new Date(parseTimeInput("2026-12-25 09:15", now));
    expect(dateTime.getFullYear()).toBe(2026);
    expect(dateTime.getHours()).toBe(9);
    expect(dateTime.getMinutes()).toBe(15);

    expect(parseTimeInput("2026-12-25T10:00:00Z", now)).toBe("2026-12-25T10:00:00.000Z");

    expect(() => parseTimeInput("2026-02-30", now)).toThrow();
    expect(() => parseTimeInput("25:00", now)).toThrow();
    expect(() => parseTimeInput("not-a-date", now)).toThrow();
  });

  test("formats countdown urgency buckets and waiting duration", () => {
    const now = new Date("2026-12-19T12:00:00.000Z");

    expect(formatCountdown(null, now)).toEqual({ text: "", urgency: "none", diffMs: 0 });
    expect(formatCountdown("2026-12-19T10:00:00.000Z", now).urgency).toBe("overdue");
    expect(formatCountdown("2026-12-19T10:00:00.000Z", now).text).toBe("-2h");
    expect(formatCountdown("2026-12-19T18:00:00.000Z", now).urgency).toBe("critical");
    expect(formatCountdown("2026-12-19T18:00:00.000Z", now).text).toBe("6h");
    expect(formatCountdown("2026-12-22T12:00:00.000Z", now).urgency).toBe("warning");
    expect(formatCountdown("2026-12-22T12:00:00.000Z", now).text).toBe("3d");
    expect(formatCountdown("2027-01-02T12:00:00.000Z", now).urgency).toBe("normal");
    expect(formatCountdown("2027-01-02T12:00:00.000Z", now).text).toBe("14d");

    expect(formatWaitingDuration("2026-12-17T12:00:00.000Z", now)).toBe("2d");
    expect(formatWaitingDuration("2026-12-19T09:00:00.000Z", now)).toBe("3h");
    expect(formatWaitingDuration(null, now)).toBe("");

    const formatted = formatLocalDateTime("2026-12-19T02:30:00.000Z");
    expect(formatted).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  test("formatShortDeadline handles same-year, cross-year, 23:59 sentinel, and compact modes", () => {
    const now = new Date(2026, 11, 19, 12, 0, 0, 0);
    const sameYearTimed = new Date(2026, 11, 21, 14, 30, 0, 0).toISOString();
    const sameYearDateOnly = new Date(2026, 11, 23, 23, 59, 0, 0).toISOString();
    const nextYearDateOnly = new Date(2027, 0, 28, 23, 59, 0, 0).toISOString();

    expect(formatShortDeadline(null, now)).toEqual({ text: "", urgency: "none" });
    expect(formatShortDeadline(sameYearTimed, now)).toEqual({
      text: "12-21 14:30 (3d)",
      urgency: "warning",
    });
    expect(formatShortDeadline(sameYearTimed, now, { compact: true })).toEqual({
      text: "12-21 · 3d",
      urgency: "warning",
    });
    expect(formatShortDeadline(sameYearDateOnly, now)).toEqual({
      text: "12-23 (5d)",
      urgency: "warning",
    });
    expect(formatShortDeadline(nextYearDateOnly, now)).toEqual({
      text: "2027-01-28 (41d)",
      urgency: "normal",
    });
    expect(formatShortDeadline(nextYearDateOnly, now, { compact: true })).toEqual({
      text: "01-28 · 41d",
      urgency: "normal",
    });
  });

  test("advances recurrence rules with month-end and leap-year clamping", () => {
    expect(advanceByRecurrence("2026-01-15T09:00:00.000Z", "daily")).toBe(
      "2026-01-16T09:00:00.000Z",
    );
    expect(advanceByRecurrence("2026-01-15T09:00:00.000Z", "weekly")).toBe(
      "2026-01-22T09:00:00.000Z",
    );
    // Month-end clamping (non-leap year)
    expect(advanceByRecurrence("2026-01-31T09:00:00.000Z", "monthly")).toBe(
      "2026-02-28T09:00:00.000Z",
    );
    // Month-end clamping (leap year)
    expect(advanceByRecurrence("2024-01-31T09:00:00.000Z", "monthly")).toBe(
      "2024-02-29T09:00:00.000Z",
    );
    // Year-end month rollover
    expect(advanceByRecurrence("2026-12-15T09:00:00.000Z", "monthly")).toBe(
      "2027-01-15T09:00:00.000Z",
    );
    // Leap-day yearly clamping
    expect(advanceByRecurrence("2024-02-29T09:00:00.000Z", "yearly")).toBe(
      "2025-02-28T09:00:00.000Z",
    );
  });

  test("parseConferenceDeadline handles AoE cross-day, offsets, abbreviations, defaults, and TBD", () => {
    expect(parseConferenceDeadline("TBD", "AoE")).toBeNull();
    expect(parseConferenceDeadline("", "AoE")).toBeNull();
    expect(parseConferenceDeadline(null, "AoE")).toBeNull();

    // AoE cross-day exact check
    expect(parseConferenceDeadline("2026-11-15 23:59:59", "AoE")).toBe("2026-11-16T11:59:59.000Z");
    // Date-only defaults to 23:59:59 in AoE when timezone omitted
    expect(parseConferenceDeadline("2026-11-15")).toBe("2026-11-16T11:59:59.000Z");
    // HH:mm without seconds
    expect(parseConferenceDeadline("2026-11-15 17:00", "UTC-8")).toBe("2026-11-16T01:00:00.000Z");
    // UTC+H:MM offset
    expect(parseConferenceDeadline("2026-06-01 12:00:00", "UTC+5:30")).toBe(
      "2026-06-01T06:30:00.000Z",
    );
    // GMT and common abbreviations
    expect(parseConferenceDeadline("2026-06-01 12:00:00", "GMT+8")).toBe(
      "2026-06-01T04:00:00.000Z",
    );
    expect(parseConferenceDeadline("2026-06-01 12:00:00", "PDT")).toBe("2026-06-01T19:00:00.000Z");
    expect(parseConferenceDeadline("2026-06-01 12:00:00", "JST")).toBe("2026-06-01T03:00:00.000Z");
  });
});
