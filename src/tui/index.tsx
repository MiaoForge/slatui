import { createCliRenderer } from "@opentui/core";
import { createRoot, useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { loadConfig } from "../config/loader.ts";
import { getSchemaVersion, openDatabase } from "../core/db.ts";
import type { BoardLayoutMode } from "../core/types.ts";

interface AppProps {
  schemaVersion: number;
  dbPath: string;
  wideCols: number;
  mediumCols: number;
  defaultPrivacy: string;
}

function getLayoutMode(width: number, wideCols: number, mediumCols: number): BoardLayoutMode {
  if (width >= wideCols) return "wide";
  if (width >= mediumCols) return "medium";
  return "narrow";
}

function App({ schemaVersion, dbPath, wideCols, mediumCols, defaultPrivacy }: AppProps) {
  const renderer = useRenderer();
  const { width, height } = useTerminalDimensions();
  const layoutMode = getLayoutMode(width, wideCols, mediumCols);

  useKeyboard((key) => {
    if (key.name === "q" || (key.ctrl && key.name === "c")) {
      renderer.destroy();
    }
  });

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor="#1e1e2e">
      {/* Top bar (1 line) */}
      <box
        height={1}
        width="100%"
        flexDirection="row"
        justifyContent="space-between"
        paddingLeft={1}
        paddingRight={1}
        backgroundColor="#181825"
      >
        <text fg="#cdd6f4">{"[1] Board   [2] Tree   [3] Radar   [4] Inbox"}</text>
        <text fg="#89b4fa">Scope: All</text>
        <text fg="#f9e2af">DDL: No active target</text>
      </box>

      {/* Main viewport */}
      <box
        flexGrow={1}
        flexDirection="column"
        justifyContent="center"
        alignItems="center"
        padding={2}
      >
        <box
          border
          borderStyle="rounded"
          borderColor="#89b4fa"
          title=" slatui (slt) — initialized "
          padding={1}
          flexDirection="column"
          gap={1}
        >
          <text fg="#a6e3a1">OpenTUI + React + SQLite WAL workspace is ready.</text>
          <text fg="#cdd6f4">
            Viewport: {width}x{height} ({layoutMode} board mode)
          </text>
          <text fg="#bac2de">
            Schema: v{schemaVersion} | DB: {dbPath}
          </text>
          <text fg="#a6adc8">Press q or Ctrl+C to exit.</text>
        </box>
      </box>

      {/* Bottom bar (1 line) */}
      <box
        height={1}
        width="100%"
        flexDirection="row"
        justifyContent="space-between"
        paddingLeft={1}
        paddingRight={1}
        backgroundColor="#181825"
      >
        <text fg="#a6adc8">{"1-4:view  q:quit"}</text>
        <text fg="#94e2d5">{`DB:WAL  AI:${defaultPrivacy.toUpperCase()}`}</text>
      </box>
    </box>
  );
}

export async function launchTui(): Promise<void> {
  const { config, paths } = loadConfig();
  const db = openDatabase({ dbPath: paths.dbFile });
  const schemaVersion = getSchemaVersion(db);
  db.close();

  const renderer = await createCliRenderer({
    exitOnCtrlC: true,
  });

  const root = createRoot(renderer);
  root.render(
    <App
      schemaVersion={schemaVersion}
      dbPath={paths.dbFile}
      wideCols={config.ui.board_wide_cols}
      mediumCols={config.ui.board_medium_cols}
      defaultPrivacy={config.ai.default_privacy}
    />,
  );
}
