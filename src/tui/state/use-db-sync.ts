import type { Database } from "bun:sqlite";
import { type FSWatcher, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { useEffect, useRef, useState } from "react";
import { getDataVersion } from "../../core/db.ts";

/**
 * Watches a file-backed SQLite DB directory for `-wal` / `.db` writes and
 * falls back to polling `PRAGMA data_version` so external CLI/timer updates
 * refresh the TUI without resetting focus.
 */
export function useDbSync(db: Database, dbPath: string): number {
  const [revision, setRevision] = useState(0);
  const lastVersionRef = useRef<number>(getDataVersion(db));

  useEffect(() => {
    if (dbPath === ":memory:") {
      return;
    }

    lastVersionRef.current = getDataVersion(db);

    let disposed = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let watcher: FSWatcher | null = null;

    const checkVersion = () => {
      if (disposed) return;
      try {
        const nextVersion = getDataVersion(db);
        if (nextVersion !== lastVersionRef.current) {
          lastVersionRef.current = nextVersion;
          setRevision((r) => r + 1);
        }
      } catch {
        // DB may be closing during teardown.
      }
    };

    const dbName = basename(dbPath);
    const dbDir = dirname(dbPath);

    try {
      watcher = watch(dbDir, (_event, filename) => {
        if (disposed) return;
        const name = filename ? String(filename) : "";
        if (name && name !== dbName && name !== `${dbName}-wal`) {
          return;
        }
        if (debounceTimer) {
          clearTimeout(debounceTimer);
        }
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          checkVersion();
        }, 150);
      });
      watcher.on("error", () => {
        // Ignore transient watch errors; fallback interval stays active.
      });
    } catch {
      // Fallback polling still keeps the view fresh.
    }

    const interval = setInterval(checkVersion, 2000);

    return () => {
      disposed = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
      clearInterval(interval);
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors during unmount.
        }
      }
    };
  }, [db, dbPath]);

  return revision;
}
