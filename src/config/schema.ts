import { z } from "zod";

export type CliWriteMode = "smart" | "confirm" | "inbox";

export const AreaConfigSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  short: z.string().min(1),
  color: z.string().min(1),
  default_privacy: z.enum(["private", "public"]).default("private"),
});

export const KindConfigSchema = z.object({
  color: z.string().min(1),
});

export const DEFAULT_AREAS: AreaConfig[] = [
  {
    key: "research",
    label: "Research",
    short: "RES",
    color: "#cba6f7",
    default_privacy: "private",
  },
  {
    key: "oss",
    label: "OSS",
    short: "OSS",
    color: "#74c7ec",
    default_privacy: "public",
  },
  {
    key: "life",
    label: "Life",
    short: "LIFE",
    color: "#a6e3a1",
    default_privacy: "private",
  },
];

export const DEFAULT_KINDS: Record<string, KindConfig> = {
  paper: { color: "#cba6f7" },
  exp: { color: "#74c7ec" },
  meet: { color: "#f9e2af" },
  read: { color: "#b4befe" },
  pr: { color: "#89b4fa" },
  issue: { color: "#fab387" },
  review: { color: "#f5c2e7" },
  release: { color: "#94e2d5" },
  code: { color: "#89b4fa" },
  doc: { color: "#bac2de" },
  errand: { color: "#a6e3a1" },
  finance: { color: "#f9e2af" },
  health: { color: "#f38ba8" },
  trip: { color: "#94e2d5" },
  misc: { color: "#a6adc8" },
};

export const AiProfileSchema = z
  .object({
    protocol: z
      .enum(["openai-compatible", "anthropic", "openai", "google"])
      .default("openai-compatible"),
    trust: z.enum(["private", "cloud"]).default("private"),
    base_url: z.string().optional(),
    model: z.string().min(1),
    api_key_env: z.string().optional(),
    api_key_cmd: z.string().optional(),
    temperature: z.number().min(0).max(2).optional(),
  })
  .refine(
    (p) =>
      p.api_key_cmd !== "omp token opencode-go" ||
      (p.trust === "cloud" &&
        p.protocol === "openai-compatible" &&
        p.base_url === "https://opencode.ai/inference/go/v1"),
    "OMP OpenCode Go credentials require the OpenCode Go cloud endpoint",
  )
  .refine(
    (p) =>
      p.api_key_cmd !== "omp token kimi-code" ||
      (p.trust === "cloud" &&
        p.protocol === "openai-compatible" &&
        p.base_url === "https://api.kimi.com/coding/v1" &&
        !p.api_key_env),
    "OMP Kimi Code credentials require the Kimi Code cloud endpoint",
  );

export const AiRoutesSchema = z.object({
  cli_nl: z.string().optional(),
  decompose: z.string().optional(),
  ingest: z.string().optional(),
  triage: z.string().optional(),
  report: z.string().optional(),
});

export const KeybindingsPresetSchema = z.enum(["ijkl", "vim"]);
export type KeybindingsPreset = z.infer<typeof KeybindingsPresetSchema>;

export const DEFAULT_KEYBINDINGS = {
  preset: "ijkl" as const,
  command_palette: "?",
  command_palette_alt: ":",
  search: "/",
  ai_decompose: "ctrl+k",
  add: "a",
  edit: "e",
  delete: "d",
  step_status: "space",
  group_toggle: "g",
  scope: "f",
  undo: "u",
  quit: "q",
  view_board: "1",
  view_tree: "2",
  view_radar: "3",
  view_inbox: "4",
};

export const KeybindingsConfigSchema = z.object({
  preset: KeybindingsPresetSchema.default("ijkl"),
  command_palette: z.string().min(1).default("?"),
  command_palette_alt: z.string().default(":"),
  search: z.string().min(1).default("/"),
  ai_decompose: z.string().min(1).default("ctrl+k"),
  add: z.string().min(1).default("a"),
  edit: z.string().min(1).default("e"),
  delete: z.string().min(1).default("d"),
  step_status: z.string().min(1).default("space"),
  group_toggle: z.string().min(1).default("g"),
  scope: z.string().min(1).default("f"),
  undo: z.string().min(1).default("u"),
  quit: z.string().min(1).default("q"),
  view_board: z.string().min(1).default("1"),
  view_tree: z.string().min(1).default("2"),
  view_radar: z.string().min(1).default("3"),
  view_inbox: z.string().min(1).default("4"),
  nav_up: z.string().optional(),
  nav_down: z.string().optional(),
  nav_left: z.string().optional(),
  nav_right: z.string().optional(),
  move_left: z.string().optional(),
  move_right: z.string().optional(),
});

export const ConfigSchema = z.object({
  general: z
    .object({
      timezone: z.string().default("local"),
      default_area: z.string().min(1).default("research"),
      archive_done_after_days: z.number().int().min(0).default(14),
    })
    .default({
      timezone: "local",
      default_area: "research",
      archive_done_after_days: 14,
    }),
  ui: z
    .object({
      theme: z.string().default("catppuccin-mocha"),
      transparent: z.boolean().default(true),
      default_board_group: z.enum(["area", "status"]).default("area"),
      board_wide_cols: z.number().int().min(80).default(130),
      board_medium_cols: z.number().int().min(60).default(90),
    })
    .default({
      theme: "catppuccin-mocha",
      transparent: true,
      default_board_group: "area",
      board_wide_cols: 130,
      board_medium_cols: 90,
    }),
  keybindings: KeybindingsConfigSchema.default(DEFAULT_KEYBINDINGS),
  areas: z.array(AreaConfigSchema).min(1).default(DEFAULT_AREAS),
  kinds: z
    .record(z.string(), KindConfigSchema)
    .default(DEFAULT_KINDS)
    .transform((userKinds) => ({ ...DEFAULT_KINDS, ...userKinds })),
  sync: z
    .object({
      ccfddl_url: z.string().url().default("https://ccfddl.com/conference/allconf.yml"),
      auto_sync_interval_hours: z.number().int().min(1).default(24),
      ai_conference_lookup: z.boolean().default(true),
      notify_on_conf_change: z.boolean().default(true),
    })
    .default({
      ccfddl_url: "https://ccfddl.com/conference/allconf.yml",
      auto_sync_interval_hours: 24,
      ai_conference_lookup: true,
      notify_on_conf_change: true,
    }),
  notifications: z
    .object({
      ddl_windows: z.array(z.string()).default(["7d", "3d", "24h"]),
      meeting_windows: z.array(z.string()).default(["15m"]),
      critical_within_hours: z.number().int().min(1).default(24),
    })
    .default({
      ddl_windows: ["7d", "3d", "24h"],
      meeting_windows: ["15m"],
      critical_within_hours: 24,
    }),
  waybar: z
    .object({
      areas: z.array(z.string().min(1)).default(["all"]),
    })
    .default({
      areas: ["all"],
    }),
  ai: z
    .object({
      default_privacy: z.enum(["private", "public"]).default("private"),
      default_private_profile: z.string().default("qwen-local"),
      default_cloud_profile: z.string().default("kimi"),
      cli_write_mode: z.enum(["smart", "confirm", "inbox"]).default("confirm"),
      max_tool_steps: z.number().int().min(1).max(20).default(5),
      timeout_ms: z.number().int().min(1000).default(120000),
      routes: AiRoutesSchema.default({}),
      profiles: z.record(z.string(), AiProfileSchema).default({}),
    })
    .default({
      default_privacy: "private",
      default_private_profile: "qwen-local",
      default_cloud_profile: "kimi",
      cli_write_mode: "confirm",
      max_tool_steps: 5,
      timeout_ms: 120000,
      routes: {},
      profiles: {},
    }),
});

export type AreaConfig = z.infer<typeof AreaConfigSchema>;
export type KindConfig = z.infer<typeof KindConfigSchema>;
export type AiProfileConfig = z.infer<typeof AiProfileSchema>;
export type AiRoutesConfig = z.infer<typeof AiRoutesSchema>;
export type KeybindingsConfig = z.infer<typeof KeybindingsConfigSchema>;
export type SlatuiConfig = z.infer<typeof ConfigSchema>;

export function getAreaConfig(config: SlatuiConfig, areaKey: string): AreaConfig | undefined {
  const normalized = areaKey.trim().toLowerCase();
  return config.areas.find((area) => area.key.toLowerCase() === normalized);
}

export function resolveAreaPrivacy(config: SlatuiConfig, areaKey: string): "private" | "public" {
  return getAreaConfig(config, areaKey)?.default_privacy ?? config.ai.default_privacy;
}
