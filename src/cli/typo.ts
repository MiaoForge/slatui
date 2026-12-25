export const RESERVED_COMMANDS = [
  "add",
  "ls",
  "list",
  "show",
  "card",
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
  "config",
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

  // Optimal string alignment (Damerau-Levenshtein) treats adjacent transpositions
  // like "confgi" -> "config" or "doctro" -> "doctor" as edit distance 1.
  let prev2 = new Array<number>(n + 1).fill(0);
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);

  for (let j = 0; j <= n; j += 1) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const chA = a[i - 1];
    for (let j = 1; j <= n; j += 1) {
      const chB = b[j - 1];
      const cost = chA === chB ? 0 : 1;
      const del = (prev[j] ?? 0) + 1;
      const ins = (curr[j - 1] ?? 0) + 1;
      const sub = (prev[j - 1] ?? 0) + cost;
      let val = Math.min(del, ins, sub);
      if (i > 1 && j > 1 && chA === b[j - 2] && a[i - 2] === chB) {
        val = Math.min(val, (prev2[j - 2] ?? 0) + 1);
      }
      curr[j] = val;
    }
    const recycled = prev2;
    prev2 = prev;
    prev = curr;
    curr = recycled;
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
