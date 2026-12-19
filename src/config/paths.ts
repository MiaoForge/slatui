import { homedir } from "node:os";
import { join } from "node:path";

export interface SlatuiPaths {
  configDir: string;
  configFile: string;
  customConferencesFile: string;
  intakeSpecFile: string;
  dataDir: string;
  dbFile: string;
  cacheDir: string;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): SlatuiPaths {
  const home = env.HOME || homedir();
  const xdgConfig = env.XDG_CONFIG_HOME || join(home, ".config");
  const xdgData = env.XDG_DATA_HOME || join(home, ".local", "share");
  const xdgCache = env.XDG_CACHE_HOME || join(home, ".cache");

  const configDir = join(xdgConfig, "slatui");
  const dataDir = env.SLATUI_DATA_DIR || join(xdgData, "slatui");
  const cacheDir = env.SLATUI_CACHE_DIR || join(xdgCache, "slatui");

  return {
    configDir,
    configFile: env.SLATUI_CONFIG || join(configDir, "config.toml"),
    customConferencesFile: env.SLATUI_CUSTOM_CONFS || join(configDir, "conferences.toml"),
    intakeSpecFile: env.SLATUI_INTAKE_SPEC || join(configDir, "intake.yaml"),
    dataDir,
    dbFile: join(dataDir, "slatui.db"),
    cacheDir,
  };
}
