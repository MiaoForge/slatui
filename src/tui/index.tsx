import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { loadConfig } from "../config/loader.ts";
import { openDatabase } from "../core/db.ts";
import { syncConferences } from "../sync/engine.ts";
import { App } from "./App.tsx";

export async function launchTui(): Promise<void> {
  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });
  let dbClosed = false;

  const closeDbOnce = () => {
    if (!dbClosed) {
      dbClosed = true;
      db.close();
    }
  };

  try {
    const renderer = await createCliRenderer({
      exitOnCtrlC: true,
    });

    renderer.once("destroy", closeDbOnce);

    const root = createRoot(renderer);
    root.render(
      <App
        db={db}
        dbPath={paths.dbFile}
        config={config}
        configFile={paths.configFile}
        customConferencesFile={paths.customConferencesFile}
        syncRunner={(targetDb, cfg, customConfsFile) =>
          syncConferences(targetDb, {
            ccfddlUrl: cfg.sync.ccfddl_url,
            customConferencesFile: customConfsFile,
          })
        }
        onQuit={() => {
          renderer.destroy();
        }}
      />,
    );
  } catch (error) {
    closeDbOnce();
    throw error;
  }
}
