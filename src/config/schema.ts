import { z } from "zod";

export const AiProfileSchema = z.object({
  provider: z
    .enum(["openai-compatible", "openai", "anthropic", "google", "openrouter"])
    .default("openai-compatible"),
  base_url: z.string().optional(),
  model: z.string().default("qwen3-14b-instruct"),
  api_key_env: z.string().optional(),
});

export const ConfigSchema = z.object({
  general: z
    .object({
      timezone: z.string().default("local"),
      archive_done_after_days: z.number().int().min(0).default(14),
    })
    .default({
      timezone: "local",
      archive_done_after_days: 14,
    }),
  ui: z
    .object({
      theme: z.string().default("catppuccin-mocha"),
      board_wide_cols: z.number().int().min(80).default(130),
      board_medium_cols: z.number().int().min(60).default(90),
    })
    .default({
      theme: "catppuccin-mocha",
      board_wide_cols: 130,
      board_medium_cols: 90,
    }),
  sync: z
    .object({
      ccfddl_url: z
        .string()
        .url()
        .default("https://ccfddl.com/conference/allconf.yml"),
      auto_sync_interval_hours: z.number().int().min(1).default(24),
      notify_on_conf_change: z.boolean().default(true),
    })
    .default({
      ccfddl_url: "https://ccfddl.com/conference/allconf.yml",
      auto_sync_interval_hours: 24,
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
  ai: z
    .object({
      default_privacy: z.enum(["private", "public"]).default("private"),
      default_local_profile: z.string().default("local"),
      default_cloud_profile: z.string().default("cloud"),
      profiles: z.record(z.string(), AiProfileSchema).default({}),
    })
    .default({
      default_privacy: "private",
      default_local_profile: "local",
      default_cloud_profile: "cloud",
      profiles: {},
    }),
});

export type SlatuiConfig = z.infer<typeof ConfigSchema>;
export type AiProfileConfig = z.infer<typeof AiProfileSchema>;
