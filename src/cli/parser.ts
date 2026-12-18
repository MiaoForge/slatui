import { parseTimeInput } from "../core/services/time.ts";
import type {
  NodeLink,
  NodeLinkKind,
  NodePriority,
  NodeStatus,
  RecurrenceRule,
} from "../core/types.ts";

export interface ParsedQuickCapture {
  title: string;
  kind: string | null;
  targetRef: string | null;
  priority: NodePriority | null;
  status: NodeStatus | null;
  dueAt: string | null;
  scheduledAt: string | null;
  deferUntil: string | null;
  externalRef: string | null;
  recurrence: RecurrenceRule | null;
  tags: string[];
}

const PRIORITY_ALIASES: Record<string, NodePriority> = {
  low: "low",
  p3: "low",
  med: "med",
  medium: "med",
  p2: "med",
  high: "high",
  p1: "high",
  urgent: "urgent",
  p0: "urgent",
};

const STATUS_ALIASES: Record<string, NodeStatus> = {
  backlog: "backlog",
  todo: "backlog",
  wip: "in_progress",
  in_progress: "in_progress",
  "in-progress": "in_progress",
  progress: "in_progress",
  doing: "in_progress",
  wait: "waiting",
  waiting: "waiting",
  blocked: "waiting",
  done: "done",
  finished: "done",
};

const RECURRENCE_ALIASES: Record<string, RecurrenceRule> = {
  daily: "daily",
  weekly: "weekly",
  monthly: "monthly",
  yearly: "yearly",
};

const LINK_KINDS = new Set<NodeLinkKind>([
  "url",
  "path",
  "repo",
  "pr",
  "issue",
  "doc",
  "wandb",
  "pdf",
]);

export function parsePriorityAlias(raw: string): NodePriority {
  const mapped = PRIORITY_ALIASES[raw.trim().toLowerCase()];
  if (!mapped) {
    throw new Error(`Invalid priority "${raw}". Expected low, med, high, urgent (or p0–p3).`);
  }
  return mapped;
}

export function parseStatusAlias(raw: string): NodeStatus {
  const mapped = STATUS_ALIASES[raw.trim().toLowerCase()];
  if (!mapped) {
    throw new Error(
      `Invalid status "${raw}". Expected backlog, in_progress/wip, waiting, or done.`,
    );
  }
  return mapped;
}

export function parseRecurrenceAlias(raw: string): RecurrenceRule {
  const mapped = RECURRENCE_ALIASES[raw.trim().toLowerCase()];
  if (!mapped) {
    throw new Error(`Invalid recurrence "${raw}". Expected daily, weekly, monthly, or yearly.`);
  }
  return mapped;
}

export function parseLinkSpec(raw: string): NodeLink {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Link specification cannot be empty.");
  }

  const parts = trimmed.split("|");
  if (parts.length === 2) {
    const label = parts[0]?.trim() || trimmed;
    const target = parts[1]?.trim() || "";
    if (!target) {
      throw new Error(`Invalid link "${raw}": target cannot be empty.`);
    }
    const kind: NodeLinkKind = /^https?:\/\//i.test(target) ? "url" : "path";
    return { label, kind, target };
  }
  if (parts.length === 3) {
    const label = parts[0]?.trim() || trimmed;
    const rawKind = parts[1]?.trim().toLowerCase() as NodeLinkKind;
    const target = parts[2]?.trim() || "";
    if (!target) {
      throw new Error(`Invalid link "${raw}": target cannot be empty.`);
    }
    const kind: NodeLinkKind = LINK_KINDS.has(rawKind) ? rawKind : "url";
    return { label, kind, target };
  }

  const eqIndex = trimmed.indexOf("=");
  if (eqIndex > 0 && !trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
    const label = trimmed.slice(0, eqIndex).trim();
    const target = trimmed.slice(eqIndex + 1).trim();
    if (label && target) {
      const kind: NodeLinkKind = /^https?:\/\//i.test(target) ? "url" : "path";
      return { label, kind, target };
    }
  }

  const kind: NodeLinkKind = /^https?:\/\//i.test(trimmed) ? "url" : "path";
  return { label: trimmed, kind, target: trimmed };
}

function tokenizeQuickCapture(raw: string): string[] {
  const tokens: string[] = [];
  const regex = /(?:[^\s"']+|"[^"]*"|'[^']*')+/g;
  for (const match of raw.matchAll(regex)) {
    const token = match[0];
    if (token) {
      tokens.push(token);
    }
  }
  return tokens;
}

function stripMatchingQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function parseQuickCapture(
  raw: string,
  knownKinds: Iterable<string> = [],
  now: Date = new Date(),
): ParsedQuickCapture {
  const kindSet = new Set(Array.from(knownKinds, (k) => k.toLowerCase()));
  const tokens = tokenizeQuickCapture(raw.trim());

  const titleParts: string[] = [];
  const tags: string[] = [];
  const seenTags = new Set<string>();

  let kind: string | null = null;
  let targetRef: string | null = null;
  let priority: NodePriority | null = null;
  let status: NodeStatus | null = null;
  let dueAt: string | null = null;
  let scheduledAt: string | null = null;
  let deferUntil: string | null = null;
  let externalRef: string | null = null;
  let recurrence: RecurrenceRule | null = null;

  for (const token of tokens) {
    if (token.startsWith("#") && token.length > 1) {
      const value = token.slice(1);
      const lower = value.toLowerCase();
      if (kind === null && kindSet.has(lower)) {
        kind = lower;
      } else if (!seenTags.has(value)) {
        seenTags.add(value);
        tags.push(value);
      }
      continue;
    }

    if (token.startsWith("@") && token.length > 1) {
      targetRef = token.slice(1);
      continue;
    }

    if (token.startsWith("!") && token.length > 1) {
      const mapped = PRIORITY_ALIASES[token.slice(1).toLowerCase()];
      if (mapped) {
        priority = mapped;
        continue;
      }
    }

    if (token.startsWith("+") && token.length > 1) {
      const mapped = RECURRENCE_ALIASES[token.slice(1).toLowerCase()];
      if (mapped) {
        recurrence = mapped;
        continue;
      }
    }

    const colonIndex = token.indexOf(":");
    if (colonIndex > 0) {
      const prefix = token.slice(0, colonIndex).toLowerCase();
      const rawValue = stripMatchingQuotes(token.slice(colonIndex + 1));
      if (rawValue.length > 0) {
        if (prefix === "due") {
          dueAt = parseTimeInput(rawValue, now);
          continue;
        }
        if (prefix === "at") {
          scheduledAt = parseTimeInput(rawValue, now);
          continue;
        }
        if (prefix === "defer") {
          deferUntil = parseTimeInput(rawValue, now);
          continue;
        }
        if (prefix === "ref") {
          externalRef = rawValue;
          continue;
        }
        if (prefix === "status") {
          status = parseStatusAlias(rawValue);
          continue;
        }
      }
    }

    titleParts.push(token);
  }

  return {
    title: titleParts.join(" ").trim(),
    kind,
    targetRef,
    priority,
    status,
    dueAt,
    scheduledAt,
    deferUntil,
    externalRef,
    recurrence,
    tags,
  };
}
