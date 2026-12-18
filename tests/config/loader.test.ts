import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config/loader.ts";
import { resolvePaths } from "../../src/config/paths.ts";

describe("config/loader", () => {
  test("respects XDG and SLATUI_* environment overrides", () => {
    const paths = resolvePaths({
      HOME: "/tmp/fake-home",
      XDG_CONFIG_HOME: "/tmp/cfg",
      SLATUI_DATA_DIR: "/tmp/custom-data",
      SLATUI_CACHE_DIR: "/tmp/custom-cache",
    });

    expect(paths.configFile).toBe("/tmp/cfg/slatui/config.toml");
    expect(paths.customConferencesFile).toBe("/tmp/cfg/slatui/conferences.toml");
    expect(paths.dbFile).toBe("/tmp/custom-data/slatui.db");
    expect(paths.cacheDir).toBe("/tmp/custom-cache");
  });

  test("returns safe defaults when config file does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-cfg-missing-"));
    try {
      const loaded = loadConfig({
        SLATUI_CONFIG: join(dir, "config.toml"),
        SLATUI_DATA_DIR: dir,
      });

      expect(loaded.exists).toBe(false);
      expect(loaded.config.ai.default_privacy).toBe("private");
      expect(loaded.config.ui.board_wide_cols).toBe(130);
      expect(loaded.config.ui.board_medium_cols).toBe(90);
      expect(loaded.config.sync.ccfddl_url).toBe(
        "https://ccfddl.com/conference/allconf.yml",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses TOML config overrides cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-cfg-valid-"));
    const cfgPath = join(dir, "config.toml");

    try {
      writeFileSync(
        cfgPath,
        `
[general]
archive_done_after_days = 7

[ui]
board_wide_cols = 140

[ai]
default_privacy = "private"

[ai.profiles.local]
provider = "openai-compatible"
base_url = "http://127.0.0.1:8080/v1"
model = "qwen3-14b"
`,
      );

      const loaded = loadConfig({
        SLATUI_CONFIG: cfgPath,
        SLATUI_DATA_DIR: dir,
      });

      expect(loaded.exists).toBe(true);
      expect(loaded.config.general.archive_done_after_days).toBe(7);
      expect(loaded.config.ui.board_wide_cols).toBe(140);
      expect(loaded.config.ai.profiles.local?.model).toBe("qwen3-14b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
