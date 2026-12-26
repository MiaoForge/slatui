export interface ParsedCalendarDate {
  ymd: string;
  isMonthEnd: boolean;
  explicitYear: boolean;
}

export interface EvidenceDateHint extends ParsedCalendarDate {
  hasBefore: boolean;
  phrase: string;
}

const DATE_ISO_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const ZH_NUM_MONTH = "(\\d{1,2}|[一二三四五六七八九十]{1,2})";
const ZH_NUM_DAY = "(\\d{1,2}|[一二三四五六七八九十]{1,3})";
const ZH_FULL_DATE_RE = new RegExp(`^(\\d{4})年${ZH_NUM_MONTH}月${ZH_NUM_DAY}[日号]?$`);
const ZH_NEXT_YEAR_DATE_RE = new RegExp(`^明年${ZH_NUM_MONTH}月${ZH_NUM_DAY}[日号]?$`);
const ZH_NEXT_YEAR_MONTH_END_RE = new RegExp(`^明年${ZH_NUM_MONTH}月(?:底|末)$`);
const ZH_MD_DATE_RE = new RegExp(`^${ZH_NUM_MONTH}月${ZH_NUM_DAY}[日号]$`);
const ZH_FULL_MONTH_END_RE = new RegExp(`^(\\d{4})年${ZH_NUM_MONTH}月(?:底|末)$`);
const ZH_MONTH_END_RE = new RegExp(`^${ZH_NUM_MONTH}月(?:底|末)$`);
const ZH_NEXT_MONTH_DAY_RE = new RegExp(`^下(?:个)?月${ZH_NUM_DAY}[日号]$`);
const ZH_THIS_MONTH_END_RE = /^(?:本|这个)?月底$|^(?:本|这个)?月末$/;
const ZH_NEXT_MONTH_END_RE = /^下(?:个)?月底$|^下(?:个)?月末$/;
// Match prefix+day directly ("下周五", "本周一", "下星期六") without duplicating 周/星期.
const ZH_WEEKDAY_RE =
  /^(?:(本周|这周|本星期|这星期|下周|下星期|下礼拜)([一二三四五六日天])|(?:周|星期|礼拜)([一二三四五六日天]))$/;
const EN_WEEKDAY_RE =
  /^(?:(this|next)\s+)?(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)$/i;
const EN_MONTH_NAMES: Record<string, number> = {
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
const EN_MONTH_PATTERN =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const EN_MDY_RE = new RegExp(
  `^(${EN_MONTH_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?$`,
  "i",
);
const EN_DMY_RE = new RegExp(
  `^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${EN_MONTH_PATTERN})\\.?(?:,?\\s*(\\d{4}))?$`,
  "i",
);
const EN_MONTH_END_RE = new RegExp(
  `^(?:end\\s+of\\s+(?:(${EN_MONTH_PATTERN})(?:\\s+(\\d{4}))?|(this|next)\\s+month)|(?:(${EN_MONTH_PATTERN})(?:\\s+(\\d{4}))?\\s+end))$`,
  "i",
);
const EN_NEXT_MONTH_DAY_RE = /^next\s+month(?:\s+(?:on\s+)?(?:the\s+)?)(\d{1,2})(?:st|nd|rd|th)?$/i;
const NOON_DEADLINE_RE = /^(?:中午(?:之)?前|(?:before|by)\s+noon)$/i;

const ZH_DIGIT_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const ZH_DOW_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
};
const EN_DOW_MAP: Record<string, number> = {
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
  sun: 7,
};

export function formatLocalYmdFromDate(dt: Date): string {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function subtractOneCalendarDay(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(y, m - 1, d - 1, 12, 0, 0, 0);
  return formatLocalYmdFromDate(dt);
}

export function isNoonDeadlineWindow(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return NOON_DEADLINE_RE.test(raw.trim());
}

function makeValidYmd(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
    return null;
  }
  return formatLocalYmdFromDate(dt);
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(year, month, 0, 12, 0, 0, 0).getDate();
}

function todayYmd(now: Date): string {
  return formatLocalYmdFromDate(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12));
}

function isoDayOfWeek(now: Date): number {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).getDay();
  return d === 0 ? 7 : d;
}

function addDaysYmd(now: Date, offsetDays: number): string {
  const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, 12);
  return formatLocalYmdFromDate(dt);
}

function parseZhOrArabicInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed === "十") return 10;
  if (trimmed.length === 1) return ZH_DIGIT_MAP[trimmed] ?? null;
  if (trimmed.length === 2 && trimmed[0] === "十") {
    const ones = ZH_DIGIT_MAP[trimmed[1] ?? ""];
    return ones ? 10 + ones : null;
  }
  if (trimmed.length === 2 && trimmed[1] === "十") {
    const tens = ZH_DIGIT_MAP[trimmed[0] ?? ""];
    return tens ? tens * 10 : null;
  }
  if (trimmed.length === 3 && trimmed[1] === "十") {
    const tens = ZH_DIGIT_MAP[trimmed[0] ?? ""];
    const ones = ZH_DIGIT_MAP[trimmed[2] ?? ""];
    return tens && ones ? tens * 10 + ones : null;
  }
  return null;
}

function nextOnOrAfterMonthDay(month: number, day: number, now: Date): string | null {
  const today = todayYmd(now);
  const startYear = now.getFullYear();
  // Search up to 8 years to handle Feb 29 across century non-leap boundaries.
  for (let delta = 0; delta <= 8; delta += 1) {
    const candidate = makeValidYmd(startYear + delta, month, day);
    if (candidate && candidate >= today) return candidate;
  }
  return null;
}

function nextOnOrAfterMonthEnd(month: number, now: Date): string | null {
  if (month < 1 || month > 12) return null;
  const today = todayYmd(now);
  const startYear = now.getFullYear();
  for (let delta = 0; delta <= 4; delta += 1) {
    const y = startYear + delta;
    const candidate = makeValidYmd(y, month, lastDayOfMonth(y, month));
    if (candidate && candidate >= today) return candidate;
  }
  return null;
}

function resolveWeekday(targetIso: number, prefix: "this" | "next" | null, now: Date): string {
  const todayIso = isoDayOfWeek(now);
  if (prefix === "next") {
    const mondayOffset = 1 - todayIso;
    return addDaysYmd(now, mondayOffset + 7 + (targetIso - 1));
  }
  if (prefix === "this") {
    // Explicit "本周X / this Weekday" always refers to the current ISO Mon–Sun calendar week.
    const mondayOffset = 1 - todayIso;
    return addDaysYmd(now, mondayOffset + (targetIso - 1));
  }
  const diff = (targetIso - todayIso + 7) % 7;
  return addDaysYmd(now, diff);
}

export function resolveCalendarDate(raw: string, now: Date): ParsedCalendarDate | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const iso = DATE_ISO_RE.exec(trimmed);
  if (iso?.[1] && iso?.[2] && iso?.[3]) {
    const ymd = makeValidYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    return ymd ? { ymd, isMonthEnd: false, explicitYear: true } : null;
  }

  if (/^(today|今天|今日)$/i.test(trimmed)) {
    return { ymd: todayYmd(now), isMonthEnd: false, explicitYear: false };
  }
  if (/^(tomorrow|tmr|明天|明日|明儿个?)$/i.test(trimmed)) {
    return { ymd: addDaysYmd(now, 1), isMonthEnd: false, explicitYear: false };
  }
  if (/^(后天|day\s+after\s+tomorrow)$/i.test(trimmed)) {
    return { ymd: addDaysYmd(now, 2), isMonthEnd: false, explicitYear: false };
  }
  if (trimmed === "大后天") {
    return { ymd: addDaysYmd(now, 3), isMonthEnd: false, explicitYear: false };
  }
  if (/^(元旦前一天|day\s+before\s+new\s+year'?s?\s+day)$/i.test(trimmed)) {
    const ny = nextOnOrAfterMonthDay(1, 1, now);
    return ny ? { ymd: subtractOneCalendarDay(ny), isMonthEnd: false, explicitYear: false } : null;
  }
  if (/^(元旦|new\s+year'?s?\s+day)$/i.test(trimmed)) {
    const ymd = nextOnOrAfterMonthDay(1, 1, now);
    return ymd ? { ymd, isMonthEnd: false, explicitYear: false } : null;
  }

  if (ZH_THIS_MONTH_END_RE.test(trimmed) || /^end\s+of\s+(?:this\s+)?month$/i.test(trimmed)) {
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const ymd = makeValidYmd(y, m, lastDayOfMonth(y, m));
    return ymd ? { ymd, isMonthEnd: true, explicitYear: false } : null;
  }
  if (ZH_NEXT_MONTH_END_RE.test(trimmed) || /^end\s+of\s+next\s+month$/i.test(trimmed)) {
    const dt = new Date(now.getFullYear(), now.getMonth() + 1, 1, 12);
    const y = dt.getFullYear();
    const m = dt.getMonth() + 1;
    const ymd = makeValidYmd(y, m, lastDayOfMonth(y, m));
    return ymd ? { ymd, isMonthEnd: true, explicitYear: false } : null;
  }

  const zhNextYearMonthEnd = ZH_NEXT_YEAR_MONTH_END_RE.exec(trimmed);
  if (zhNextYearMonthEnd?.[1]) {
    const y = now.getFullYear() + 1;
    const m = parseZhOrArabicInt(zhNextYearMonthEnd[1]);
    if (!m || m < 1 || m > 12) return null;
    const ymd = makeValidYmd(y, m, lastDayOfMonth(y, m));
    return ymd ? { ymd, isMonthEnd: true, explicitYear: true } : null;
  }

  const zhNextYearDate = ZH_NEXT_YEAR_DATE_RE.exec(trimmed);
  if (zhNextYearDate?.[1] && zhNextYearDate?.[2]) {
    const m = parseZhOrArabicInt(zhNextYearDate[1]);
    const d = parseZhOrArabicInt(zhNextYearDate[2]);
    if (!m || !d) return null;
    const ymd = makeValidYmd(now.getFullYear() + 1, m, d);
    return ymd ? { ymd, isMonthEnd: false, explicitYear: true } : null;
  }

  const zhNextMonthDay = ZH_NEXT_MONTH_DAY_RE.exec(trimmed);
  if (zhNextMonthDay?.[1]) {
    const day = parseZhOrArabicInt(zhNextMonthDay[1]);
    if (!day) return null;
    const dt = new Date(now.getFullYear(), now.getMonth() + 1, 1, 12);
    const ymd = makeValidYmd(dt.getFullYear(), dt.getMonth() + 1, day);
    return ymd ? { ymd, isMonthEnd: false, explicitYear: false } : null;
  }

  const enNextMonthDay = EN_NEXT_MONTH_DAY_RE.exec(trimmed);
  if (enNextMonthDay?.[1]) {
    const dt = new Date(now.getFullYear(), now.getMonth() + 1, 1, 12);
    const ymd = makeValidYmd(dt.getFullYear(), dt.getMonth() + 1, Number(enNextMonthDay[1]));
    return ymd ? { ymd, isMonthEnd: false, explicitYear: false } : null;
  }

  const zhFullMonthEnd = ZH_FULL_MONTH_END_RE.exec(trimmed);
  if (zhFullMonthEnd?.[1] && zhFullMonthEnd?.[2]) {
    const y = Number(zhFullMonthEnd[1]);
    const m = parseZhOrArabicInt(zhFullMonthEnd[2]);
    if (!m || m < 1 || m > 12) return null;
    const ymd = makeValidYmd(y, m, lastDayOfMonth(y, m));
    return ymd ? { ymd, isMonthEnd: true, explicitYear: true } : null;
  }

  const zhMonthEnd = ZH_MONTH_END_RE.exec(trimmed);
  if (zhMonthEnd?.[1]) {
    const m = parseZhOrArabicInt(zhMonthEnd[1]);
    if (!m || m < 1 || m > 12) return null;
    const ymd = nextOnOrAfterMonthEnd(m, now);
    return ymd ? { ymd, isMonthEnd: true, explicitYear: false } : null;
  }

  const enMonthEnd = EN_MONTH_END_RE.exec(trimmed);
  if (enMonthEnd) {
    if (enMonthEnd[3]) {
      const isNext = enMonthEnd[3].toLowerCase() === "next";
      const dt = new Date(now.getFullYear(), now.getMonth() + (isNext ? 1 : 0), 1, 12);
      const ymd = makeValidYmd(
        dt.getFullYear(),
        dt.getMonth() + 1,
        lastDayOfMonth(dt.getFullYear(), dt.getMonth() + 1),
      );
      return ymd ? { ymd, isMonthEnd: true, explicitYear: false } : null;
    }
    const monthToken = (enMonthEnd[1] ?? enMonthEnd[4] ?? "").toLowerCase();
    const yearToken = enMonthEnd[2] ?? enMonthEnd[5];
    const m = EN_MONTH_NAMES[monthToken];
    if (!m) return null;
    if (yearToken) {
      const y = Number(yearToken);
      const ymd = makeValidYmd(y, m, lastDayOfMonth(y, m));
      return ymd ? { ymd, isMonthEnd: true, explicitYear: true } : null;
    }
    const ymd = nextOnOrAfterMonthEnd(m, now);
    return ymd ? { ymd, isMonthEnd: true, explicitYear: false } : null;
  }

  const zhFull = ZH_FULL_DATE_RE.exec(trimmed);
  if (zhFull?.[1] && zhFull?.[2] && zhFull?.[3]) {
    const m = parseZhOrArabicInt(zhFull[2]);
    const d = parseZhOrArabicInt(zhFull[3]);
    if (!m || !d) return null;
    const ymd = makeValidYmd(Number(zhFull[1]), m, d);
    return ymd ? { ymd, isMonthEnd: false, explicitYear: true } : null;
  }

  const zhMd = ZH_MD_DATE_RE.exec(trimmed);
  if (zhMd?.[1] && zhMd?.[2]) {
    const m = parseZhOrArabicInt(zhMd[1]);
    const d = parseZhOrArabicInt(zhMd[2]);
    if (!m || !d) return null;
    const ymd = nextOnOrAfterMonthDay(m, d, now);
    return ymd ? { ymd, isMonthEnd: false, explicitYear: false } : null;
  }

  const enMdy = EN_MDY_RE.exec(trimmed);
  if (enMdy?.[1] && enMdy?.[2]) {
    const m = EN_MONTH_NAMES[enMdy[1].toLowerCase()];
    const d = Number(enMdy[2]);
    if (!m) return null;
    if (enMdy[3]) {
      const ymd = makeValidYmd(Number(enMdy[3]), m, d);
      return ymd ? { ymd, isMonthEnd: false, explicitYear: true } : null;
    }
    const ymd = nextOnOrAfterMonthDay(m, d, now);
    return ymd ? { ymd, isMonthEnd: false, explicitYear: false } : null;
  }

  const enDmy = EN_DMY_RE.exec(trimmed);
  if (enDmy?.[1] && enDmy?.[2]) {
    const d = Number(enDmy[1]);
    const m = EN_MONTH_NAMES[enDmy[2].toLowerCase()];
    if (!m) return null;
    if (enDmy[3]) {
      const ymd = makeValidYmd(Number(enDmy[3]), m, d);
      return ymd ? { ymd, isMonthEnd: false, explicitYear: true } : null;
    }
    const ymd = nextOnOrAfterMonthDay(m, d, now);
    return ymd ? { ymd, isMonthEnd: false, explicitYear: false } : null;
  }

  const zhWd = ZH_WEEKDAY_RE.exec(trimmed);
  if (zhWd) {
    const dayChar = zhWd[2] ?? zhWd[3];
    const isoTarget = dayChar ? ZH_DOW_MAP[dayChar] : undefined;
    if (!isoTarget) return null;
    const prefix = zhWd[1] ? (zhWd[1].startsWith("下") ? "next" : "this") : null;
    return { ymd: resolveWeekday(isoTarget, prefix, now), isMonthEnd: false, explicitYear: false };
  }

  const enWd = EN_WEEKDAY_RE.exec(trimmed);
  if (enWd?.[2]) {
    const key = enWd[2].slice(0, 3).toLowerCase();
    const isoTarget = EN_DOW_MAP[key];
    if (!isoTarget) return null;
    const prefix = enWd[1] ? (enWd[1].toLowerCase() === "next" ? "next" : "this") : null;
    return { ymd: resolveWeekday(isoTarget, prefix, now), isMonthEnd: false, explicitYear: false };
  }

  return null;
}

export interface VerifiedEvidenceMatch extends EvidenceDateHint {
  userTextIndex: number;
}

const EVIDENCE_TOKEN_RE = new RegExp(
  [
    "\\d{4}-\\d{1,2}-\\d{1,2}",
    `\\d{4}年${ZH_NUM_MONTH}月(?:${ZH_NUM_DAY}[日号]?|(?:底|末))`,
    `明年${ZH_NUM_MONTH}月(?:${ZH_NUM_DAY}[日号]?|(?:底|末))`,
    `${ZH_NUM_MONTH}月(?:${ZH_NUM_DAY}[日号]|(?:底|末))`,
    `下(?:个)?月(?:${ZH_NUM_DAY}[日号]|底|末)`,
    "(?:本|这个)?月(?:底|末)",
    "(?:本周|这周|本星期|这星期|下周|下星期|下礼拜)[一二三四五六日天]",
    "(?:周|星期|礼拜)[一二三四五六日天]",
    "元旦前一天|元旦|今天|今日|明天|明日|明儿个?|大后天|后天",
    `end\\s+of\\s+(?:(?:${EN_MONTH_PATTERN})(?:\\s+\\d{4})?|(?:this|next)\\s+month)`,
    `(?:${EN_MONTH_PATTERN})(?:\\s+\\d{4})?\\s+end`,
    `next\\s+month(?:\\s+(?:on\\s+)?(?:the\\s+)?)\\d{1,2}(?:st|nd|rd|th)?`,
    `(?:${EN_MONTH_PATTERN})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s*\\d{4})?`,
    `\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${EN_MONTH_PATTERN})\\.?(?:,?\\s*\\d{4})?`,
    `\\b(?:(?:this|next)\\s+)?(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\\b`,
    `\\b(?:day\\s+before\\s+new\\s+year'?s?\\s+day|day\\s+after\\s+tomorrow|tomorrow|tmr|today|new\\s+year'?s?\\s+day)\\b`,
  ].join("|"),
  "gi",
);

// Guard against extracting bare substrings from unsupported modifiers ("上周三", "下下周三", "去年1月5日", "last Friday", "元旦前两天").
const UNSUPPORTED_PREFIX_RE =
  /(?:[上下去前年]|大前|前年|\d{4}年|\b(?:last|prev(?:ious)?|after)\s+|\b(?:two|three|\d+)\s+(?:days?|weeks?|months?)\s+(?:from|after|before)\s*)$/i;
const UNSUPPORTED_SUFFIX_RE =
  /^\s*(?:之后|以后|后\s*\d+\s*天|前\s*\d+\s*天|前[一二三两]天|后[一二三两]天|上旬|中旬|下旬)/;

// Narrow compound/ordinal/recurrence/unit-offset guards scoped strictly to bare weekday tokens of each language,
// avoiding false positives on ordinary nouns ending in "本"/"周"/"月"/"季" or English "in the first <room>".
const ZH_WEEKDAY_ORDINAL_PREFIX_RE =
  /(?:(?:第\s*[一二三四五六七八九十\d]+|最后\s*一?|首)\s*个?\s*(?:周|星期|礼拜)|(?:第\s*[一二三四五六七八九十\d]+|最后\s*一?)\s*个)\s*(?:的|之)?\s*$/;
const ZH_WEEKDAY_REPEAT_PREFIX_RE = /(?:每隔|每|逢|隔)\s*(?:个|周|星期|礼拜)?\s*(?:的|之)?\s*$/;
const ZH_WEEKDAY_UNIT_PREFIX_RE =
  /(?:\d{4}\s*年|(?:\d{1,2}|[一二三四五六七八九十]{1,2})\s*(?:个?月|季度)|(?:今年|明年|去年|下个?月|上个?月|本个?月|这个?月)(?:\s*(?:初|中旬?|底|末))?|(?:上|中|下)旬|第\s*[一二三四\d]\s*季度)\s*(?:的|之)?\s*$/;
const ZH_WEEKDAY_OFFSET_PREFIX_RE =
  /(?:[一二三两四五六七八九十\d]+\s*(?:天|日|周|星期|礼拜|个?月|年)|(?:周|星期|礼拜)[一二三四五六日天]|\d+\s*[日号])\s*(?:之后|以后|[前后])\s*(?:的|之)?\s*$/;

const EN_ORDINAL_OR_REL = "(?:first|second|third|fourth|fifth|last|next|this|\\d+(?:st|nd|rd|th))";
const EN_TIME_UNIT = `(?:week|month|year|${EN_MONTH_PATTERN})`;
const EN_WEEKDAY_PREFIX_RE =
  /\b(?:every|each|first|second|third|fourth|fifth|final|following|\d+(?:st|nd|rd|th)|(?:next|last|this)\s+(?:week|month|year)['’]?s?|(?:a|one|two|three|four|\d+)\s+(?:days?|weeks?|months?|years?)\s+(?:from|after|before))\s+$/i;
const EN_WEEKDAY_SUFFIX_RE = new RegExp(
  `^\\s+(?:(?:of|in)\\s+(?:the\\s+)?(?:${EN_ORDINAL_OR_REL}\\s+)?${EN_TIME_UNIT}|after\\s+next|(?:next|this)\\s+(?:week|month|year))\\b`,
  "i",
);

function hasUnsupportedWeekdayContext(
  phrase: string,
  beforeIdx: string,
  afterIdx: string,
): boolean {
  // Reuse existing weekday regexes: group 3 is bare Chinese weekday; English without group 1 is bare.
  if (ZH_WEEKDAY_RE.exec(phrase)?.[3]) {
    return (
      ZH_WEEKDAY_ORDINAL_PREFIX_RE.test(beforeIdx) ||
      ZH_WEEKDAY_REPEAT_PREFIX_RE.test(beforeIdx) ||
      ZH_WEEKDAY_UNIT_PREFIX_RE.test(beforeIdx) ||
      ZH_WEEKDAY_OFFSET_PREFIX_RE.test(beforeIdx)
    );
  }
  const enMatch = EN_WEEKDAY_RE.exec(phrase);
  if (enMatch && !enMatch[1]) {
    return EN_WEEKDAY_PREFIX_RE.test(beforeIdx) || EN_WEEKDAY_SUFFIX_RE.test(afterIdx);
  }
  return false;
}

function normalizeWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function buildEvidenceHintAtToken(
  fullText: string,
  match: RegExpExecArray | RegExpMatchArray,
  now: Date,
): EvidenceDateHint | null {
  const phrase = match[0];
  const startIdx = match.index ?? 0;
  const beforeIdx = fullText.slice(0, startIdx);
  const afterIdx = fullText.slice(startIdx + phrase.length);
  if (
    UNSUPPORTED_PREFIX_RE.test(beforeIdx) ||
    UNSUPPORTED_SUFFIX_RE.test(afterIdx) ||
    hasUnsupportedWeekdayContext(phrase, beforeIdx, afterIdx)
  ) {
    return null;
  }
  const parsed = resolveCalendarDate(phrase, now);
  if (!parsed) return null;
  const isAlreadyOffset = /^(?:元旦前一天|day\s+before\s+new\s+year'?s?\s+day)$/i.test(phrase);
  const hasBefore =
    !isAlreadyOffset &&
    (/^\s*(?:之前|前(?!往|提|后|景|端|言))/.test(afterIdx) || /\bbefore\s*$/i.test(beforeIdx));
  return { ...parsed, hasBefore, phrase };
}

/**
 * Extracts a single unambiguous supported calendar expression from an isolated snippet.
 * Returns null if zero or multiple distinct calendar expressions are found, or if surrounded by unsupported modifiers.
 */
export function extractSingleCalendarEvidence(
  evidence: string,
  now: Date,
): EvidenceDateHint | null {
  const trimmed = normalizeWhitespace(evidence);
  if (!trimmed) return null;
  const matches = [...trimmed.matchAll(EVIDENCE_TOKEN_RE)];
  if (matches.length !== 1 || !matches[0]) return null;
  return buildEvidenceHintAtToken(trimmed, matches[0], now);
}

/**
 * Verifies a model-supplied evidence quote against real user utterances with full token-boundary checks.
 * Rejects truncated fragments (e.g. "周日" inside "下周日", "1月5日" inside "2028年1月5日") and multi-date spans.
 */
export function findVerifiedCalendarEvidence(
  evidence: string,
  userTexts: readonly string[],
  now: Date,
): VerifiedEvidenceMatch | null {
  const normEv = normalizeWhitespace(evidence);
  if (!normEv) return null;
  const normEvLower = normEv.toLowerCase();

  let best: VerifiedEvidenceMatch | null = null;
  for (let userTextIndex = 0; userTextIndex < userTexts.length; userTextIndex += 1) {
    const rawUser = userTexts[userTextIndex];
    if (!rawUser) continue;
    const normUser = normalizeWhitespace(rawUser);
    const normUserLower = normUser.toLowerCase();
    const tokens = [...normUser.matchAll(EVIDENCE_TOKEN_RE)].map((m) => ({
      match: m,
      start: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    }));

    let searchFrom = 0;
    while (searchFrom <= normUserLower.length - normEvLower.length) {
      const evStart = normUserLower.indexOf(normEvLower, searchFrom);
      if (evStart < 0) break;
      const evEnd = evStart + normEvLower.length;
      searchFrom = evStart + 1;

      const overlapping = tokens.filter((t) => t.start < evEnd && t.end > evStart);
      if (overlapping.length !== 1 || !overlapping[0]) {
        if (overlapping.length > 1) return null;
        continue;
      }
      const tok = overlapping[0];
      // Reject truncated evidence that cuts inside a longer calendar phrase in the user's real text.
      if (tok.start < evStart || tok.end > evEnd) {
        return null;
      }
      const hint = buildEvidenceHintAtToken(normUser, tok.match, now);
      if (!hint) return null;
      if (
        best &&
        (best.ymd !== hint.ymd ||
          best.isMonthEnd !== hint.isMonthEnd ||
          best.explicitYear !== hint.explicitYear ||
          best.hasBefore !== hint.hasBefore)
      ) {
        return null;
      }
      best = { ...hint, userTextIndex };
    }
  }

  return best;
}

/**
 * Returns true when any real user utterance explicitly contains a valid calendar expression resolving to `targetYmd`.
 */
export function userTextsMentionDate(
  userTexts: readonly string[],
  targetYmd: string,
  now: Date,
): boolean {
  for (const raw of userTexts) {
    if (!raw) continue;
    const norm = normalizeWhitespace(raw);
    for (const match of norm.matchAll(EVIDENCE_TOKEN_RE)) {
      const hint = buildEvidenceHintAtToken(norm, match, now);
      if (hint && hint.ymd === targetYmd) return true;
    }
  }
  return false;
}

/**
 * Returns true when a later user utterance contains a valid calendar date different from `targetYmd`,
 * indicating an earlier utterance's evidence quote may be superseded.
 */
export function hasLaterConflictingDate(
  userTexts: readonly string[],
  afterIndex: number,
  targetYmd: string,
  now: Date,
): boolean {
  for (let i = afterIndex + 1; i < userTexts.length; i += 1) {
    const raw = userTexts[i];
    if (!raw) continue;
    const norm = normalizeWhitespace(raw);
    for (const match of norm.matchAll(EVIDENCE_TOKEN_RE)) {
      const hint = buildEvidenceHintAtToken(norm, match, now);
      if (hint && hint.ymd !== targetYmd) return true;
    }
  }
  return false;
}
