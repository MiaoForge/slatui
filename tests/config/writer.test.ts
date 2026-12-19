import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema.ts";
import {
  discoverLocalModels,
  getConfigValueByPath,
  readRawConfigObject,
  removeAiProfile,
  serializeConfigToml,
  setConfigValueByPath,
  upsertAiProfile,
  useAiProfile,
  writeConfigObjectAtomic,
} from "../../src/config/writer.ts";

function makeTempConfigFile() {
  const dir = mkdtempSync(join(tmpdir(), "slatui-config-writer-"));
  return { dir, configFile: join(dir, "config.toml") };
}

describe("config/writer", () => {
  test("serializeConfigToml round-trips hyphenated keys, arrays, special chars, and preserves unknown fields", () => {
    const raw = {
      custom_note: 'quote "here"\npath C:\\tmp\\file',
      general: {
        timezone: "UTC+8",
        default_area: "research",
        archive_done_after_days: 7,
      },
      ui: {
        transparent: false,
        default_board_group: "status",
      },
      waybar: {
        areas: ["research", "oss"],
      },
      areas: [
        {
          key: "research",
          label: "Research",
          short: "RES",
          color: "#cba6f7",
          default_privacy: "private",
        },
      ],
      ai: {
        default_privacy: "private",
        default_private_profile: "qwen-local",
        profiles: {
          "qwen-local": {
            protocol: "openai-compatible",
            trust: "private",
            base_url: "http://127.0.0.1:8184/v1",
            model: "qwen4-35b",
            temperature: 0.2,
          },
          "my.special": {
            protocol: "anthropic",
            trust: "cloud",
            model: "claude-sonnet-4-5",
            api_key_env: "ANTHROPIC_API_KEY",
          },
        },
      },
    };

    const toml = serializeConfigToml(raw);
    const reparsed = Bun.TOML.parse(toml) as Record<string, unknown>;
    expect(reparsed.custom_note).toBe('quote "here"\npath C:\\tmp\\file');
    const validated = ConfigSchema.parse(reparsed);
    expect(validated.ui.transparent).toBe(false);
    expect(validated.waybar.areas).toEqual(["research", "oss"]);
    expect(validated.ai.profiles["qwen-local"]?.model).toBe("qwen4-35b");
    expect(validated.ai.profiles["my.special"]?.protocol).toBe("anthropic");
  });

  test("setConfigValueByPath coerces types, blocks plaintext keys & cloud-as-private, and keeps file intact on error", () => {
    const tmp = makeTempConfigFile();
    try {
      upsertAiProfile(
        tmp.configFile,
        "cloud-only",
        {
          protocol: "openai",
          trust: "cloud",
          model: "gpt-test",
          api_key_env: "OPENAI_API_KEY",
        },
        { setDefault: true },
      );
      const before = readFileSync(tmp.configFile, "utf8");

      const raw = readRawConfigObject(tmp.configFile);
      const updated = setConfigValueByPath(
        setConfigValueByPath(
          setConfigValueByPath(raw, "ui.transparent", "false"),
          "general.archive_done_after_days",
          "21",
        ),
        "waybar.areas",
        "research, oss",
      );
      const cfg = writeConfigObjectAtomic(tmp.configFile, updated);
      expect(getConfigValueByPath(cfg, "ui.transparent")).toBe(false);
      expect(getConfigValueByPath(cfg, "general.archive_done_after_days")).toBe(21);
      expect(getConfigValueByPath(cfg, "waybar.areas")).toEqual(["research", "oss"]);

      // Invalid boolean must throw without mutating disk
      const afterGood = readFileSync(tmp.configFile, "utf8");
      expect(() => setConfigValueByPath(updated, "ui.transparent", "maybe")).toThrow(/boolean/);
      // Plaintext api_key / apiKey / api-key blocked
      expect(() =>
        setConfigValueByPath(updated, "ai.profiles.cloud-only.api_key", "sk-123"),
      ).toThrow(/plaintext api_key/);
      expect(() =>
        setConfigValueByPath(updated, "ai.profiles.cloud-only.apiKey", "sk-123"),
      ).toThrow(/plaintext api_key/);
      expect(() =>
        setConfigValueByPath(updated, "ai.profiles.cloud-only.api-key", "sk-123"),
      ).toThrow(/plaintext api_key/);
      // Unknown/typo config key rejected instead of silently written
      expect(() => setConfigValueByPath(updated, "ui.transparnt", "false")).toThrow(
        /Unknown config key/,
      );
      // Plaintext secret in api_key_env blocked
      expect(() =>
        setConfigValueByPath(updated, "ai.profiles.cloud-only.api_key_env", "sk-secret-999"),
      ).toThrow(/plaintext API key/);
      // Fail-closed: cannot assign cloud profile as default_private_profile
      expect(() =>
        setConfigValueByPath(updated, "ai.default_private_profile", "cloud-only"),
      ).toThrow(/Fail-closed privacy guard/);

      expect(readFileSync(tmp.configFile, "utf8")).toBe(afterGood);
      expect(before).not.toBe(afterGood);
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("upsertAiProfile, useAiProfile, and removeAiProfile enforce privacy and clean dangling routes", () => {
    const tmp = makeTempConfigFile();
    try {
      upsertAiProfile(
        tmp.configFile,
        "qwen-local",
        {
          protocol: "openai-compatible",
          trust: "private",
          base_url: "http://127.0.0.1:8184/v1",
          model: "qwen4-35b",
        },
        { setDefault: true },
      );
      upsertAiProfile(
        tmp.configFile,
        "kimi",
        {
          protocol: "openai-compatible",
          trust: "cloud",
          base_url: "https://api.moonshot.cn/v1",
          model: "kimi-k2.5",
          api_key_env: "MOONSHOT_API_KEY",
        },
        { setDefault: true },
      );

      expect(() => useAiProfile(tmp.configFile, "private", "kimi")).toThrow(
        /Fail-closed privacy guard/,
      );
      // biome-ignore lint/correctness/useHookAtTopLevel: config helper, not a React hook
      const routed = useAiProfile(tmp.configFile, "triage", "qwen-local");
      expect(routed.ai.routes.triage).toBe("qwen-local");

      const removed = removeAiProfile(tmp.configFile, "qwen-local");
      expect(removed.clearedRoutes).toEqual(["triage"]);
      expect(removed.warnings.some((w) => w.includes("default_private_profile"))).toBe(true);
      expect(removed.config.ai.profiles["qwen-local"]).toBeUndefined();
      expect(removed.config.ai.routes.triage).toBeUndefined();

      // openai-compatible requires base_url upfront
      expect(() =>
        upsertAiProfile(tmp.configFile, "broken-compat", {
          protocol: "openai-compatible",
          trust: "private",
          model: "qwen4-35b",
        }),
      ).toThrow(/requires base_url/);

      // Preserves custom top-level user key when updating existing file
      writeFileSync(
        tmp.configFile,
        `custom_flag = "keep-me"\n\n${readFileSync(tmp.configFile, "utf8")}`,
      );
      upsertAiProfile(tmp.configFile, "openai", {
        protocol: "openai",
        trust: "cloud",
        model: "gpt-test",
        api_key_env: "OPENAI_API_KEY",
      });
      expect(readRawConfigObject(tmp.configFile).custom_flag).toBe("keep-me");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("discoverLocalModels handles anthropic /v1/models and never sends completion requests", async () => {
    const calls: Array<{ method: string; url: string; ver: string | null }> = [];
    const models = await discoverLocalModels("http://127.0.0.1:8184", "anthropic", {
      fetchImpl: async (url, init) => {
        const urlStr =
          typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
        const headers = new Headers(init?.headers);
        calls.push({
          method: init?.method ?? "GET",
          url: urlStr,
          ver: headers.get("anthropic-version"),
        });
        return new Response(JSON.stringify({ data: [{ id: "qwen4-35b" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(models).toEqual(["qwen4-35b"]);
    expect(calls).toEqual([
      { method: "GET", url: "http://127.0.0.1:8184/v1/models", ver: "2023-06-01" },
    ]);
  });

  test("setConfigValueByPath sets and clears keybindings optional overrides and command_palette_alt", () => {
    const tmp = makeTempConfigFile();
    try {
      let raw = setConfigValueByPath({}, "keybindings.preset", "vim");
      raw = setConfigValueByPath(raw, "keybindings.nav_up", "w");
      raw = setConfigValueByPath(raw, "keybindings.command_palette_alt", "");
      let cfg = writeConfigObjectAtomic(tmp.configFile, raw);
      expect(cfg.keybindings.preset).toBe("vim");
      expect(cfg.keybindings.nav_up).toBe("w");
      expect(cfg.keybindings.command_palette_alt).toBe("");

      // Clearing optional nav_up with "" or "null" removes override
      raw = setConfigValueByPath(readRawConfigObject(tmp.configFile), "keybindings.nav_up", "");
      raw = setConfigValueByPath(raw, "keybindings.move_left", "H");
      raw = setConfigValueByPath(raw, "keybindings.move_left", "null");
      cfg = writeConfigObjectAtomic(tmp.configFile, raw);
      expect(cfg.keybindings.nav_up).toBeUndefined();
      expect(cfg.keybindings.move_left).toBeUndefined();
      expect(cfg.keybindings.command_palette_alt).toBe("");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});
