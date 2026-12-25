import { powershell } from "./windows.ts";

export interface OpenExternalResult {
  ok: boolean;
  error?: string;
}

/**
 * Non-blocking wrapper around the system opener for opening URLs or local files.
 * Kept strictly under `src/integrations/` so `src/core/` stays platform-pure.
 */
export function openExternalTarget(target: string): OpenExternalResult {
  const trimmed = target.trim();
  if (!trimmed) {
    return { ok: false, error: "Target cannot be empty." };
  }

  try {
    const windows = process.platform === "win32";
    const command = windows
      ? powershell("Start-Process -FilePath $env:SLT_TARGET")
      : ["xdg-open", trimmed];
    const proc = Bun.spawn(command, {
      env: windows ? { ...process.env, SLT_TARGET: trimmed } : process.env,
      windowsHide: true,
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
