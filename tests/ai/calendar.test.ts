import { describe, expect, test } from "bun:test";
import {
  extractSingleCalendarEvidence,
  findVerifiedCalendarEvidence,
  isNoonDeadlineWindow,
  resolveCalendarDate,
} from "../../src/ai/calendar.ts";

describe("ai/calendar", () => {
  // Saturday, 2026-12-26 (ISO week: Mon 2026-12-21 .. Sun 2026-12-27; next week: Mon 2026-12-28 .. Sun 2027-01-03)
  const sat = new Date(2026, 11, 26, 9, 0, 0);
  // Tuesday, 2026-01-06 (ISO week: Mon 2026-01-05 .. Sun 2026-01-11)
  const tue = new Date(2026, 0, 6, 9, 0, 0);

  test("resolves relative days, bare weekdays (incl. today), current/next ISO week, and colloquial phrases", () => {
    expect(resolveCalendarDate("今天", sat)?.ymd).toBe("2026-12-26");
    expect(resolveCalendarDate("tomorrow", sat)?.ymd).toBe("2026-12-27");
    expect(resolveCalendarDate("明儿", sat)?.ymd).toBe("2026-12-27");
    expect(resolveCalendarDate("后天", sat)?.ymd).toBe("2026-12-28");
    expect(resolveCalendarDate("day after tomorrow", sat)?.ymd).toBe("2026-12-28");
    expect(resolveCalendarDate("周六", sat)?.ymd).toBe("2026-12-26");
    expect(resolveCalendarDate("Sunday", sat)?.ymd).toBe("2026-12-27");
    expect(resolveCalendarDate("周一", sat)?.ymd).toBe("2026-12-28");
    expect(resolveCalendarDate("下周一", sat)?.ymd).toBe("2026-12-28");
    expect(resolveCalendarDate("下周三", sat)?.ymd).toBe("2026-12-30");
    expect(resolveCalendarDate("下周五", sat)?.ymd).toBe("2027-01-01");
    expect(resolveCalendarDate("下星期六", sat)?.ymd).toBe("2027-01-02");
    expect(resolveCalendarDate("next Sunday", sat)?.ymd).toBe("2027-01-03");
    expect(resolveCalendarDate("这周日", sat)?.ymd).toBe("2026-12-27");
    // Explicit "本周一 / this Monday" always maps to the current ISO week's Monday, even if before today.
    expect(resolveCalendarDate("本周一", sat)?.ymd).toBe("2026-12-21");
    expect(resolveCalendarDate("this Monday", tue)?.ymd).toBe("2026-01-05");
    expect(resolveCalendarDate("本周一", tue)?.ymd).toBe("2026-01-05");
    expect(resolveCalendarDate("下周", sat)).toBeNull();
  });

  test("handles yearless rollover, next-year phrases, leap years, New Year's Eve/Day, next-month day, and month-end", () => {
    expect(resolveCalendarDate("1月5日", sat)).toEqual({
      ymd: "2027-01-05",
      isMonthEnd: false,
      explicitYear: false,
    });
    expect(resolveCalendarDate("明年二月一号", sat)).toEqual({
      ymd: "2027-02-01",
      isMonthEnd: false,
      explicitYear: true,
    });
    expect(resolveCalendarDate("明年二月底", sat)).toEqual({
      ymd: "2027-02-28",
      isMonthEnd: true,
      explicitYear: true,
    });
    expect(resolveCalendarDate("十二月二十六号", sat)?.ymd).toBe("2026-12-26");
    expect(resolveCalendarDate("Jan 5", sat)?.ymd).toBe("2027-01-05");
    expect(resolveCalendarDate("5 Jan 2027", sat)).toEqual({
      ymd: "2027-01-05",
      isMonthEnd: false,
      explicitYear: true,
    });
    expect(resolveCalendarDate("2月29日", sat)?.ymd).toBe("2028-02-29");
    expect(resolveCalendarDate("2027-02-29", sat)).toBeNull();
    expect(resolveCalendarDate("2027年2月29日", sat)).toBeNull();
    expect(resolveCalendarDate("元旦", sat)?.ymd).toBe("2027-01-01");
    expect(resolveCalendarDate("元旦前一天", sat)?.ymd).toBe("2026-12-31");
    expect(resolveCalendarDate("New Year's Day", new Date(2027, 0, 2, 12))?.ymd).toBe("2028-01-01");
    expect(resolveCalendarDate("下个月5号", sat)?.ymd).toBe("2027-01-05");
    expect(resolveCalendarDate("下个月31号", new Date(2027, 0, 10, 12))).toBeNull();
    expect(resolveCalendarDate("一月底", sat)).toEqual({
      ymd: "2027-01-31",
      isMonthEnd: true,
      explicitYear: false,
    });
    expect(resolveCalendarDate("end of Feb", new Date(2028, 0, 10, 12))).toEqual({
      ymd: "2028-02-29",
      isMonthEnd: true,
      explicitYear: false,
    });
    expect(resolveCalendarDate("01/05", sat)).toBeNull();
  });

  test("extracts full next-week / modifier phrases and rejects substring hijacking from unsupported modifiers", () => {
    expect(extractSingleCalendarEvidence("下周五", tue)).toEqual({
      ymd: "2026-01-16",
      isMonthEnd: false,
      explicitYear: false,
      hasBefore: false,
      phrase: "下周五",
    });
    expect(extractSingleCalendarEvidence("下星期六", tue)?.ymd).toBe("2026-01-17");
    expect(extractSingleCalendarEvidence("一月底之前", sat)).toEqual({
      ymd: "2027-01-31",
      isMonthEnd: true,
      explicitYear: false,
      hasBefore: true,
      phrase: "一月底",
    });
    expect(extractSingleCalendarEvidence("元旦前一天", sat)).toEqual({
      ymd: "2026-12-31",
      isMonthEnd: false,
      explicitYear: false,
      hasBefore: false,
      phrase: "元旦前一天",
    });
    expect(extractSingleCalendarEvidence("明年二月一号", sat)).toEqual({
      ymd: "2027-02-01",
      isMonthEnd: false,
      explicitYear: true,
      hasBefore: false,
      phrase: "明年二月一号",
    });
    expect(extractSingleCalendarEvidence("before Jan 31", sat)).toEqual({
      ymd: "2027-01-31",
      isMonthEnd: false,
      explicitYear: false,
      hasBefore: true,
      phrase: "Jan 31",
    });
    // Unsupported modifiers must return null instead of hijacking a shorter substring.
    for (const unsupported of [
      "上周三",
      "下下周三",
      "去年1月5日",
      "last Friday",
      "2027-01-05 到 2027-01-08",
    ]) {
      expect(extractSingleCalendarEvidence(unsupported, sat)).toBeNull();
    }
    expect(isNoonDeadlineWindow("中午之前")).toBe(true);
    expect(isNoonDeadlineWindow("before noon")).toBe(true);
    expect(isNoonDeadlineWindow("by noon")).toBe(true);
    expect(isNoonDeadlineWindow("中午")).toBe(false);
    expect(isNoonDeadlineWindow("中午左右")).toBe(false);
  });

  test("findVerifiedCalendarEvidence rejects truncated fragments, multi-date quotes, and keeps valid earlier quotes on unrelated follow-up", () => {
    const truncated: Array<[string, string]> = [
      ["周日", "下周日交表"],
      ["Sunday", "File next Sunday"],
      ["1月5日", "2028年1月5日交表"],
      ["一月五日", "十一月五日交表"],
      ["后天", "大后天交表"],
      ["元旦", "元旦前一天交表"],
      ["tomorrow", "File day after tomorrow"],
    ];
    for (const [quote, text] of truncated) {
      expect(findVerifiedCalendarEvidence(quote, [text], sat)).toBeNull();
    }
    expect(
      findVerifiedCalendarEvidence("明天寄票、后天交表", ["明天寄票、后天交表"], sat),
    ).toBeNull();
    expect(findVerifiedCalendarEvidence("2027年2月5日之前", ["2027年2月5日之前交表"], sat)).toEqual(
      {
        ymd: "2027-02-05",
        isMonthEnd: false,
        explicitYear: true,
        hasBefore: true,
        phrase: "2027年2月5日",
        userTextIndex: 0,
      },
    );
    expect(findVerifiedCalendarEvidence("下周三", ["下周三交材料", "放在门口"], sat)?.ymd).toBe(
      "2026-12-30",
    );
  });

  test("findVerifiedCalendarEvidence rejects compound/ordinal weekday modifiers while keeping standalone phrases and adjacent independent dates", () => {
    const compound: Array<[string, string]> = [
      ["下个月第一周的周二，十点半", "下个月第一周的周二，十点半去柜台换身份证，上午啊。"],
      ["周二", "下个月第一周的周二，十点半去柜台换身份证，上午啊。"],
      ["星期二", "下月第二周 星期二去办理"],
      ["星期二", "下个月第一个星期的星期二十点半开会"],
      ["周二", "下个月第二个礼拜的周二十点半开会"],
      ["周二", "下个月最后一周的周二十点半开会"],
      ["礼拜三", "下个月首周礼拜三交材料"],
      ["周二", "一月第一个周二开会"],
      ["周二", "一月的周二复盘"],
      ["周二", "第一季度的周二复盘"],
      ["周五", "2027年最后一个周五复盘"],
      ["周二", "每周的周二例会"],
      ["周五", "两周后的周五交付"],
      ["Tuesday", "first Tuesday of next month"],
      ["Tuesday", "Tuesday of the first week of next month"],
      ["Monday", "Monday in January"],
      ["Friday", "every Friday standup"],
      ["Wednesday", "Wednesday next week"],
      ["周五", "周二后的周五复盘"],
      ["周二", "12号之后的周二交表"],
      ["Tuesday", "Schedule next month’s second Tuesday at 10:30."],
      ["Tuesday", "Tuesday after next"],
      ["Friday", "Friday this week"],
      ["Tuesday", "a week from Tuesday"],
    ];
    for (const [quote, text] of compound) {
      expect(findVerifiedCalendarEvidence(quote, [text], sat)).toBeNull();
      expect(extractSingleCalendarEvidence(text, sat)).toBeNull();
    }

    // Valid standalone phrases, ordinary nouns ending in "本"/"周", and "in the first <room>" must keep resolving.
    expect(findVerifiedCalendarEvidence("下周一下午", ["下周一下午去拿报告"], sat)?.ymd).toBe(
      "2026-12-28",
    );
    expect(findVerifiedCalendarEvidence("明天", ["笔记本明天十点半送修"], sat)?.ymd).toBe(
      "2026-12-27",
    );
    expect(findVerifiedCalendarEvidence("下周二", ["约小周下周二上午十点半开会"], sat)?.ymd).toBe(
      "2026-12-29",
    );
    expect(
      findVerifiedCalendarEvidence("下周一", ["把我的笔记本下周一上午十点半送修"], sat)?.ymd,
    ).toBe("2026-12-28");
    expect(findVerifiedCalendarEvidence("周三", ["约小季周三上午十点半开会"], sat)?.ymd).toBe(
      "2026-12-30",
    );
    expect(findVerifiedCalendarEvidence("周二", ["约小月周二上午十点半开会"], sat)?.ymd).toBe(
      "2026-12-29",
    );
    expect(
      findVerifiedCalendarEvidence(
        "Tuesday",
        ["Meet Tuesday in the first conference room at 10:30."],
        sat,
      )?.ymd,
    ).toBe("2026-12-29");
    expect(
      findVerifiedCalendarEvidence(
        "tomorrow",
        ["Meet tomorrow in the first conference room at 10:30."],
        sat,
      )?.ymd,
    ).toBe("2026-12-27");
    expect(findVerifiedCalendarEvidence("周二", ["买下这个周二去取"], sat)?.ymd).toBe("2026-12-29");
    expect(
      findVerifiedCalendarEvidence("明天", ["明天寄票，下个月第一周的周二去换证"], sat)?.ymd,
    ).toBe("2026-12-27");
    expect(
      findVerifiedCalendarEvidence("周三先确认", ["下个月第一周的周二到场，周三先确认名单"], sat)
        ?.ymd,
    ).toBe("2026-12-30");
    expect(findVerifiedCalendarEvidence("这周一", ["下月开会，这周一上午取文件"], sat)?.ymd).toBe(
      "2026-12-21",
    );
    expect(
      findVerifiedCalendarEvidence("周二", ["下个月第一周的周二，明天先准备材料"], sat),
    ).toBeNull();
  });
});
