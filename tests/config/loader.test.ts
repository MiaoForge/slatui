import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config/loader.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { getAreaConfig, resolveAreaPrivacy } from "../../src/config/schema.ts";

describe("config/loader", () => {
  test("respects XDG and SLATUI_* environment overrides", () => {
    const paths = resolvePaths({
      HOME: "/tmp/fake-home",
      XDG_CONFIG_HOME: "/tmp/cfg",
      SLATUI_DATA_DIR: "/tmp/custom-data",
      SLATUI_CACHE_DIR: "/tmp/custom-cache",
    });

    expect(paths.configFile).toBe(join("/tmp/cfg/slatui/config.toml"));
    expect(paths.customConferencesFile).toBe(join("/tmp/cfg/slatui/conferences.toml"));
    expect(paths.dbFile).toBe(join("/tmp/custom-data/slatui.db"));
    expect(paths.cacheDir).toBe("/tmp/custom-cache");
  });

  test("returns safe v0.3 defaults when config file does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-cfg-missing-"));
    try {
      const loaded = loadConfig({
        SLATUI_CONFIG: join(dir, "config.toml"),
        SLATUI_DATA_DIR: dir,
      });

      expect(loaded.exists).toBe(false);
      expect(loaded.config.general.default_area).toBe("research");
      expect(loaded.config.ui.transparent).toBe(true);
      expect(loaded.config.ui.default_board_group).toBe("area");
      expect(loaded.config.ui.board_wide_cols).toBe(130);
      expect(loaded.config.ui.board_medium_cols).toBe(90);
      expect(loaded.config.keybindings.preset).toBe("ijkl");
      expect(loaded.config.keybindings.command_palette).toBe("?");
      expect(loaded.config.keybindings.command_palette_alt).toBe(":");
      expect(loaded.config.keybindings.ai_decompose).toBe("ctrl+k");
      expect(loaded.config.keybindings.edit).toBe("e");
      expect(loaded.config.keybindings.delete).toBe("d");
      expect(loaded.config.keybindings.nav_up).toBeUndefined();
      expect(loaded.config.areas.map((a) => a.key)).toEqual(["research", "oss", "life"]);
      expect(loaded.config.kinds.paper?.color).toBe("#cba6f7");
      expect(loaded.config.kinds.pr?.color).toBe("#89b4fa");
      expect(loaded.config.kinds.errand?.color).toBe("#a6e3a1");
      expect(loaded.config.waybar.areas).toEqual(["all"]);
      expect(loaded.config.ai.default_privacy).toBe("private");
      expect(loaded.config.ai.default_private_profile).toBe("qwen-local");
      expect(loaded.config.ai.default_cloud_profile).toBe("kimi");
      expect(loaded.config.ai.cli_write_mode).toBe("confirm");
      expect(loaded.config.sync.ccfddl_url).toBe("https://ccfddl.com/conference/allconf.yml");

      expect(getAreaConfig(loaded.config, "oss")?.short).toBe("OSS");
      expect(getAreaConfig(loaded.config, "Research")?.key).toBe("research");
      expect(getAreaConfig(loaded.config, "LIFE")?.key).toBe("life");
      expect(getAreaConfig(loaded.config, "unknown")).toBeUndefined();
      expect(resolveAreaPrivacy(loaded.config, "research")).toBe("private");
      expect(resolveAreaPrivacy(loaded.config, "oss")).toBe("public");
      expect(resolveAreaPrivacy(loaded.config, "life")).toBe("private");
      expect(resolveAreaPrivacy(loaded.config, "unknown")).toBe("private");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses v0.3 TOML config overrides including areas, kinds, and multi-protocol AI profiles", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-cfg-valid-"));
    const cfgPath = join(dir, "config.toml");

    try {
      writeFileSync(
        cfgPath,
        `
[general]
default_area = "oss"
archive_done_after_days = 7

[ui]
transparent = false
default_board_group = "status"
board_wide_cols = 140

[[areas]]
key = "research"
label = "Research"
short = "RES"
color = "#cba6f7"
default_privacy = "private"

[[areas]]
key = "oss"
label = "Open Source"
short = "OSS"
color = "#74c7ec"
default_privacy = "public"

[kinds]
grant = { color = "#f5e0dc" }

[waybar]
areas = ["research"]

[ai]
default_privacy = "private"
default_private_profile = "qwen-local"
default_cloud_profile = "claude"
cli_write_mode = "confirm"
max_tool_steps = 8
timeout_ms = 60000

[ai.routes]
cli_nl = "qwen-local"
triage = "qwen-local"

[ai.profiles.qwen-local]
protocol = "openai-compatible"
trust = "private"
base_url = "http://127.0.0.1:8080/v1"
model = "qwen4-35b"
temperature = 0.2

[ai.profiles.claude]
protocol = "anthropic"
trust = "cloud"
model = "claude-sonnet-4-5"
api_key_cmd = "secret-tool lookup service anthropic"
`,
      );

      const loaded = loadConfig({
        SLATUI_CONFIG: cfgPath,
        SLATUI_DATA_DIR: dir,
      });

      expect(loaded.exists).toBe(true);
      expect(loaded.config.general.default_area).toBe("oss");
      expect(loaded.config.general.archive_done_after_days).toBe(7);
      expect(loaded.config.ui.transparent).toBe(false);
      expect(loaded.config.ui.default_board_group).toBe("status");
      expect(loaded.config.ui.board_wide_cols).toBe(140);
      expect(loaded.config.areas).toHaveLength(2);
      expect(loaded.config.kinds.grant?.color).toBe("#f5e0dc");
      expect(loaded.config.kinds.paper?.color).toBe("#cba6f7");
      expect(loaded.config.waybar.areas).toEqual(["research"]);
      expect(loaded.config.ai.cli_write_mode).toBe("confirm");
      expect(loaded.config.ai.max_tool_steps).toBe(8);
      expect(loaded.config.ai.routes.cli_nl).toBe("qwen-local");
      expect(loaded.config.ai.profiles["qwen-local"]?.protocol).toBe("openai-compatible");
      expect(loaded.config.ai.profiles["qwen-local"]?.trust).toBe("private");
      expect(loaded.config.ai.profiles.claude?.protocol).toBe("anthropic");
      expect(loaded.config.ai.profiles.claude?.trust).toBe("cloud");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
