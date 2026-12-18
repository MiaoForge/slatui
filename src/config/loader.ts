import { existsSync, readFileSync } from "node:fs";
import { resolvePaths, type SlatuiPaths } from "./paths.ts";
import { ConfigSchema, type SlatuiConfig } from "./schema.ts";

export interface LoadedConfig {
  config: SlatuiConfig;
  paths: SlatuiPaths;
  exists: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const paths = resolvePaths(env);

  if (!existsSync(paths.configFile)) {
    return {
      config: ConfigSchema.parse({}),
      paths,
      exists: false,
    };
  }

  const rawText = readFileSync(paths.configFile, "utf8");
  const parsedToml = Bun.TOML.parse(rawText);
  const config = ConfigSchema.parse(parsedToml);

  return {
    config,
    paths,
    exists: true,
  };
}
