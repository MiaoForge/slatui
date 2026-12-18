export interface OpenExternalResult {
  ok: boolean;
  error?: string;
}

/**
 * Non-blocking wrapper around `xdg-open` for opening URLs or local files.
 * Kept strictly under `src/integrations/` so `src/core/` stays platform-pure.
 */
export function openExternalTarget(target: string): OpenExternalResult {
  const trimmed = target.trim();
  if (!trimmed) {
    return { ok: false, error: "Target cannot be empty." };
  }

  try {
    const proc = Bun.spawn(["xdg-open", trimmed], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    proc.unref();
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  }
}
