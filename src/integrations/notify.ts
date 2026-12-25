import type { Database } from "bun:sqlite";
import type { SlatuiConfig } from "../config/schema.ts";
import {
  collectPendingNotifications,
  type NotificationTargetType,
  type PendingNotification,
  recordNotificationSent,
} from "../core/repos/notifications.ts";
import { powershell, toastScript } from "./windows.ts";

export interface DispatchResult {
  ok: boolean;
  error?: string;
}

export type NotificationDispatcher = (notification: PendingNotification) => DispatchResult;

export interface DispatchPendingOptions {
  nowIso?: string;
  dryRun?: boolean;
  targetTypes?: readonly NotificationTargetType[];
  dispatcher?: NotificationDispatcher;
}

export interface DispatchReport {
  pending: PendingNotification[];
  sent: PendingNotification[];
  failed: Array<{ notification: PendingNotification; error: string }>;
  dryRun: boolean;
}

export const defaultNotifySendDispatcher: NotificationDispatcher = (notification) => {
  try {
    const windows = process.platform === "win32";
    const proc = Bun.spawnSync(
      windows
        ? powershell(toastScript)
        : [
            "notify-send",
            "-a",
            "slatui",
            "-u",
            notification.urgency,
            notification.summary,
            notification.body,
          ],
      {
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
        env: windows
          ? { ...process.env, SLT_TITLE: notification.summary, SLT_BODY: notification.body }
          : process.env,
      },
    );
    if (proc.exitCode === 0) {
      return { ok: true };
    }
    const stderr = proc.stderr.toString("utf8").trim();
    return { ok: false, error: stderr || `Desktop notification exited with code ${proc.exitCode}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

export function dispatchPendingNotifications(
  db: Database,
  config: SlatuiConfig,
  options: DispatchPendingOptions = {},
): DispatchReport {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const dryRun = options.dryRun ?? false;
  const pending = collectPendingNotifications(db, config, {
    nowIso,
    targetTypes: options.targetTypes,
  });

  if (dryRun) {
    return { pending, sent: [], failed: [], dryRun: true };
  }

  const dispatcher = options.dispatcher ?? defaultNotifySendDispatcher;
  const sent: PendingNotification[] = [];
  const failed: Array<{ notification: PendingNotification; error: string }> = [];

  for (const notification of pending) {
    const res = dispatcher(notification);
    if (res.ok) {
      recordNotificationSent(
        db,
        notification.target_type,
        notification.target_id,
        notification.trigger_window,
        nowIso,
      );
      sent.push(notification);
    } else {
      failed.push({ notification, error: res.error ?? "unknown notification error" });
    }
  }

  return { pending, sent, failed, dryRun: false };
}
