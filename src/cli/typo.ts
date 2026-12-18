export const RESERVED_COMMANDS = [
  "add",
  "ls",
  "list",
  "show",
  "mv",
  "move",
  "done",
  "undo",
  "sync",
  "conf",
  "milestone",
  "notify",
  "waybar",
  "report",
  "export",
  "init-desktop",
  "ingest",
  "triage",
  "doctor",
  "ask",
  "do",
  "help",
] as const;

const RESERVED_SET = new Set<string>(RESERVED_COMMANDS);
const ASCII_WORD_RE = /^[a-z][a-z0-9-]*$/i;

export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);

  for (let j = 0; j <= n; j += 1) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const chA = a[i - 1];
    for (let j = 1; j <= n; j += 1) {
      const cost = chA === b[j - 1] ? 0 : 1;
      const del = (prev[j] ?? 0) + 1;
      const ins = (curr[j - 1] ?? 0) + 1;
      const sub = (prev[j - 1] ?? 0) + cost;
      curr[j] = Math.min(del, ins, sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n] ?? Math.max(m, n);
}

/**
 * Prevents accidental AI invocation when a user mistypes a reserved subcommand
 * (e.g. `slt doctro`, `slt syncc`, `slt wyabar`).
 */
export function suggestReservedCommand(token: string): string | null {
  if (!token || token.startsWith("-")) return null;
  if (!ASCII_WORD_RE.test(token)) return null;

  const lower = token.toLowerCase();
  if (RESERVED_SET.has(lower)) return null;

  let bestCmd: string | null = null;
  let bestDist = 3; // threshold <= 2

  for (const cmd of RESERVED_COMMANDS) {
    // Short commands (<= 3 chars) require exact distance 1 so words like "hi" never match "ls"/"mv".
    const maxAllowed = cmd.length <= 3 ? 1 : 2;
    if (lower.length <= 2 && cmd.length <= 2) {
      continue;
    }
    const dist = levenshteinDistance(lower, cmd);
    if (dist <= maxAllowed && dist < bestDist) {
      bestDist = dist;
      bestCmd = cmd;
    }
  }

  return bestCmd;
}
