import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  type AiProfileConfig,
  AiProfileSchema,
  ConfigSchema,
  type SlatuiConfig,
} from "./schema.ts";

export type AiUseTarget =
  "private" | "cloud" | "cli_nl" | "decompose" | "ingest" | "triage" | "report";

export const AI_USE_TARGETS: readonly AiUseTarget[] = [
  "private",
  "cloud",
  "cli_nl",
  "decompose",
  "ingest",
  "triage",
  "report",
];

export const DEFAULT_CONFIG_TOML_TEMPLATE = `# slatui (slt) configuration
# API keys must NEVER be stored in plaintext here — use api_key_env or api_key_cmd.

[general]
timezone = "local"
default_area = "research"
archive_done_after_days = 14

[ui]
theme = "catppuccin-mocha"
transparent = true
default_board_group = "area"
board_wide_cols = 130
board_medium_cols = 90

[keybindings]
preset = "ijkl" # ijkl | vim
command_palette = "?"
command_palette_alt = ":" # set "" to disable
search = "/"
ai_decompose = "ctrl+k"
add = "a"
edit = "e"
delete = "d"
step_status = "space"
group_toggle = "g"
scope = "f"
undo = "u"
quit = "q"
view_board = "1"
view_tree = "2"
view_radar = "3"
view_inbox = "4"
# Optional overrides (unset follows preset):
# nav_up = "i"
# nav_down = "k"
# nav_left = "j"
# nav_right = "l"
# move_left = "J"
# move_right = "L"

[waybar]
areas = ["all"]

[sync]
ccfddl_url = "https://ccfddl.com/conference/allconf.yml"
auto_sync_interval_hours = 24
ai_conference_lookup = true
notify_on_conf_change = true

[notifications]
ddl_windows = ["7d", "3d", "24h"]
meeting_windows = ["15m"]
critical_within_hours = 24

[ai]
default_privacy = "private"
default_private_profile = "qwen-local"
default_cloud_profile = "kimi"
cli_write_mode = "confirm" # confirm | smart | inbox
max_tool_steps = 5
timeout_ms = 120000

# [ai.routes]
# cli_nl = "qwen-local"
# decompose = "qwen-local"
# ingest = "qwen-local"
# triage = "qwen-local"
# report = "qwen-local"

# Example: local Strata Qwen4-35B (or llama.cpp / vLLM / Ollama)
# [ai.profiles.qwen-local]
# protocol = "openai-compatible"
# trust = "private"
# base_url = "http://127.0.0.1:8184/v1"
# model = "qwen4-35b"
# temperature = 0.2

# Example: cloud provider (used only for public areas or explicit --route cloud / Tab)
# [ai.profiles.kimi]
# protocol = "openai-compatible"
# trust = "cloud"
# base_url = "https://api.moonshot.cn/v1"
# model = "kimi-k2.5"
# api_key_env = "MOONSHOT_API_KEY"
`;

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLAINTEXT_KEY_PREFIX_RE = /^(sk-|aiza|gsk_|hf_|ghp_|gho_|xai-|ant-)/i;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const PLAINTEXT_API_KEY_SEGMENT_RE = /^api[_-]?key$/i;

const BOOLEAN_KEYS = new Set([
  "ui.transparent",
  "sync.ai_conference_lookup",
  "sync.notify_on_conf_change",
]);

const INT_KEYS = new Set([
  "general.archive_done_after_days",
  "ui.board_wide_cols",
  "ui.board_medium_cols",
  "sync.auto_sync_interval_hours",
  "notifications.critical_within_hours",
  "ai.max_tool_steps",
  "ai.timeout_ms",
]);

const STRING_ARRAY_KEYS = new Set([
  "waybar.areas",
  "notifications.ddl_windows",
  "notifications.meeting_windows",
]);

const OPTIONAL_KEYBINDING_KEYS = new Set([
  "keybindings.nav_up",
  "keybindings.nav_down",
  "keybindings.nav_left",
  "keybindings.nav_right",
  "keybindings.move_left",
  "keybindings.move_right",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatTomlKey(key: string): string {
  return BARE_KEY_RE.test(key) ? key : formatTomlString(key);
}

function formatTomlString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? "";
    const code = value.charCodeAt(i);
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\b":
        out += "\\b";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      default:
        if (code < 0x20 || code === 0x7f) {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        } else {
          out += ch;
        }
    }
  }
  out += '"';
  return out;
}

function formatTomlScalar(value: unknown): string {
  if (typeof value === "string") return formatTomlString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Cannot serialize non-finite number to TOML: ${String(value)}`);
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlScalar(item)).join(", ")}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${formatTomlKey(k)} = ${formatTomlScalar(v)}`);
    return `{ ${entries.join(", ")} }`;
  }
  throw new Error(`Unsupported TOML value type: ${typeof value}`);
}

function isArrayOfTables(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.length > 0 && value.every((item) => isPlainObject(item));
}

function emitTableBody(obj: Record<string, unknown>, path: string[], sections: string[]): void {
  const scalars: string[] = [];
  const subTables: Array<[string, Record<string, unknown>]> = [];
  const arrayTables: Array<[string, Array<Record<string, unknown>>]> = [];

  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    if (isPlainObject(val)) {
      subTables.push([key, val]);
    } else if (isArrayOfTables(val)) {
      arrayTables.push([key, val]);
    } else {
      scalars.push(`${formatTomlKey(key)} = ${formatTomlScalar(val)}`);
    }
  }

  if (path.length === 0) {
    if (scalars.length > 0) {
      sections.push(scalars.join("\n"));
    }
  } else if (scalars.length > 0 || (subTables.length === 0 && arrayTables.length === 0)) {
    const header = `[${path.map(formatTomlKey).join(".")}]`;
    sections.push(scalars.length > 0 ? `${header}\n${scalars.join("\n")}` : header);
  }

  for (const [key, sub] of subTables) {
    emitTableBody(sub, [...path, key], sections);
  }

  for (const [key, items] of arrayTables) {
    const header = `[[${[...path, key].map(formatTomlKey).join(".")}]]`;
    for (const item of items) {
      const itemScalars: string[] = [];
      const itemSubTables: Array<[string, Record<string, unknown>]> = [];
      const itemArrayTables: Array<[string, Array<Record<string, unknown>>]> = [];
      for (const [ik, iv] of Object.entries(item)) {
        if (iv === undefined) continue;
        if (isPlainObject(iv)) {
          itemSubTables.push([ik, iv]);
        } else if (isArrayOfTables(iv)) {
          itemArrayTables.push([ik, iv]);
        } else {
          itemScalars.push(`${formatTomlKey(ik)} = ${formatTomlScalar(iv)}`);
        }
      }
      sections.push(itemScalars.length > 0 ? `${header}\n${itemScalars.join("\n")}` : header);
      for (const [sk, sv] of itemSubTables) {
        emitTableBody(sv, [...path, key, sk], sections);
      }
      for (const [ak, av] of itemArrayTables) {
        const subHeader = `[[${[...path, key, ak].map(formatTomlKey).join(".")}]]`;
        for (const subItem of av) {
          const lines = Object.entries(subItem)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => `${formatTomlKey(k)} = ${formatTomlScalar(v)}`);
          sections.push(lines.length > 0 ? `${subHeader}\n${lines.join("\n")}` : subHeader);
        }
      }
    }
  }
}

export function serializeConfigToml(rawConfig: Record<string, unknown>): string {
  const sections: string[] = [];
  emitTableBody(rawConfig, [], sections);
  return sections.length > 0 ? `${sections.join("\n\n")}\n` : "";
}

export function assertValidEnvVarName(value: string): void {
  const trimmed = value.trim();
  if (PLAINTEXT_KEY_PREFIX_RE.test(trimmed)) {
    throw new Error(
      `Refusing to store what looks like a plaintext API key in api_key_env. Pass the environment variable name (e.g. OPENAI_API_KEY) via --api-key-env or use --api-key-cmd.`,
    );
  }
  if (!ENV_VAR_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid environment variable name "${value}". Expected e.g. MOONSHOT_API_KEY or OPENAI_API_KEY (never a plaintext secret).`,
    );
  }
}

function splitKeyPath(keyPath: string): string[] {
  const segments = keyPath
    .trim()
    .split(".")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) {
    throw new Error("Config key path cannot be empty.");
  }
  for (const seg of segments) {
    if (FORBIDDEN_SEGMENTS.has(seg)) {
      throw new Error(`Invalid config key segment: "${seg}".`);
    }
  }
  return segments;
}

export function readRawConfigObject(configFile: string): Record<string, unknown> {
  if (!existsSync(configFile)) {
    return {};
  }
  const text = readFileSync(configFile, "utf8");
  const parsed: unknown = Bun.TOML.parse(text);
  if (!isPlainObject(parsed)) {
    throw new Error(`Config file "${configFile}" must parse to a TOML table.`);
  }
  return parsed;
}

export function writeConfigObjectAtomic(
  configFile: string,
  rawObj: Record<string, unknown>,
): SlatuiConfig {
  const validated = ConfigSchema.parse(rawObj);
  const toml = serializeConfigToml(rawObj);

  const dir = dirname(configFile);
  mkdirSync(dir, { recursive: true });
  const tmpFile = `${configFile}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmpFile, toml, "utf8");
    renameSync(tmpFile, configFile);
  } catch (error) {
    if (existsSync(tmpFile)) {
      try {
        unlinkSync(tmpFile);
      } catch {
        // Ignore cleanup failure.
      }
    }
    throw error;
  }
  return validated;
}

export function getConfigValueByPath(config: SlatuiConfig, keyPath: string): unknown {
  const segments = splitKeyPath(keyPath);
  let cursor: unknown = config;
  for (const seg of segments) {
    if (cursor === null || typeof cursor !== "object") {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

function coerceValueForPath(keyPath: string, rawValue: string): unknown {
  if (BOOLEAN_KEYS.has(keyPath)) {
    const lower = rawValue.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
    throw new Error(`Invalid boolean for "${keyPath}": "${rawValue}". Expected "true" or "false".`);
  }

  if (INT_KEYS.has(keyPath)) {
    const num = Number(rawValue.trim());
    if (!Number.isInteger(num)) {
      throw new Error(`Invalid integer for "${keyPath}": "${rawValue}".`);
    }
    return num;
  }

  if (/^ai\.profiles\.[^.]+\.temperature$/.test(keyPath)) {
    const num = Number(rawValue.trim());
    if (!Number.isFinite(num)) {
      throw new Error(`Invalid number for "${keyPath}": "${rawValue}".`);
    }
    return num;
  }

  if (STRING_ARRAY_KEYS.has(keyPath)) {
    return rawValue
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return rawValue;
}

export function setConfigValueByPath(
  rawObj: Record<string, unknown>,
  keyPath: string,
  rawValue: string,
): Record<string, unknown> {
  const segments = splitKeyPath(keyPath);
  const normalizedPath = segments.join(".");

  if (segments.some((s) => PLAINTEXT_API_KEY_SEGMENT_RE.test(s))) {
    throw new Error(
      "Refusing to store plaintext api_key in config.toml. Use api_key_env or api_key_cmd instead.",
    );
  }

  if (normalizedPath.endsWith(".api_key_env") && rawValue.trim()) {
    assertValidEnvVarName(rawValue);
  }

  const next = structuredClone(rawObj) as Record<string, unknown>;

  if (normalizedPath === "ai.default_private_profile") {
    const aiSection = isPlainObject(next.ai) ? next.ai : undefined;
    const profiles =
      aiSection && isPlainObject(aiSection.profiles) ? aiSection.profiles : undefined;
    const target = profiles?.[rawValue.trim()];
    if (isPlainObject(target) && target.trust === "cloud") {
      throw new Error(
        `Fail-closed privacy guard: profile "${rawValue.trim()}" has trust="cloud" and cannot be set as ai.default_private_profile.`,
      );
    }
  }

  let cursor: Record<string, unknown> = next;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    const existing = cursor[seg];
    if (isPlainObject(existing)) {
      cursor = existing;
    } else if (existing === undefined) {
      const child: Record<string, unknown> = {};
      cursor[seg] = child;
      cursor = child;
    } else {
      throw new Error(
        `Cannot traverse non-table config key "${segments.slice(0, i + 1).join(".")}".`,
      );
    }
  }

  const leaf = segments[segments.length - 1];
  if (!leaf) {
    throw new Error("Config key path cannot be empty.");
  }

  const isOptionalClear =
    (rawValue === "" || rawValue === "null") &&
    (normalizedPath.startsWith("ai.routes.") ||
      normalizedPath.endsWith(".api_key_env") ||
      normalizedPath.endsWith(".api_key_cmd") ||
      normalizedPath.endsWith(".base_url") ||
      normalizedPath.endsWith(".temperature") ||
      OPTIONAL_KEYBINDING_KEYS.has(normalizedPath));

  if (isOptionalClear) {
    delete cursor[leaf];
  } else if (normalizedPath === "keybindings.command_palette_alt" && rawValue === "null") {
    cursor[leaf] = "";
  } else {
    cursor[leaf] = coerceValueForPath(normalizedPath, rawValue);
  }

  // Validate before returning so callers fail fast without mutating disk.
  const validated = ConfigSchema.parse(next);
  if (!isOptionalClear && getConfigValueByPath(validated, normalizedPath) === undefined) {
    throw new Error(
      `Unknown config key "${normalizedPath}". Run \`slt config show\` to inspect valid keys.`,
    );
  }
  return next;
}

function ensureAiTables(rawObj: Record<string, unknown>): {
  ai: Record<string, unknown>;
  profiles: Record<string, unknown>;
  routes: Record<string, unknown>;
} {
  const ai = isPlainObject(rawObj.ai) ? rawObj.ai : {};
  rawObj.ai = ai;
  const profiles = isPlainObject(ai.profiles) ? ai.profiles : {};
  ai.profiles = profiles;
  const routes = isPlainObject(ai.routes) ? ai.routes : {};
  ai.routes = routes;
  return { ai, profiles, routes };
}

export function upsertAiProfile(
  configFile: string,
  name: string,
  profile: AiProfileConfig,
  options: { setDefault?: boolean } = {},
): SlatuiConfig {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error("Profile name cannot be empty.");
  }
  if (FORBIDDEN_SEGMENTS.has(trimmedName)) {
    throw new Error(`Invalid profile name: "${trimmedName}".`);
  }
  if (profile.api_key_env) {
    assertValidEnvVarName(profile.api_key_env);
  }

  const validatedProfile = AiProfileSchema.parse(profile);
  if (validatedProfile.protocol === "openai-compatible" && !validatedProfile.base_url?.trim()) {
    throw new Error(
      `AI profile "${trimmedName}" uses protocol "openai-compatible" and requires base_url.`,
    );
  }
  const cleanProfile: Record<string, unknown> = {
    protocol: validatedProfile.protocol,
    trust: validatedProfile.trust,
    model: validatedProfile.model,
  };
  if (validatedProfile.base_url) cleanProfile.base_url = validatedProfile.base_url;
  if (validatedProfile.api_key_env) cleanProfile.api_key_env = validatedProfile.api_key_env;
  if (validatedProfile.api_key_cmd) cleanProfile.api_key_cmd = validatedProfile.api_key_cmd;
  if (validatedProfile.temperature !== undefined) {
    cleanProfile.temperature = validatedProfile.temperature;
  }

  const rawObj = readRawConfigObject(configFile);
  const { ai, profiles } = ensureAiTables(rawObj);
  profiles[trimmedName] = cleanProfile;

  if (options.setDefault) {
    if (validatedProfile.trust === "private") {
      ai.default_private_profile = trimmedName;
    } else {
      ai.default_cloud_profile = trimmedName;
    }
  }

  return writeConfigObjectAtomic(configFile, rawObj);
}

export function useAiProfile(
  configFile: string,
  target: AiUseTarget,
  profileName: string,
): SlatuiConfig {
  const trimmedName = profileName.trim();
  const rawObj = readRawConfigObject(configFile);
  const { ai, profiles, routes } = ensureAiTables(rawObj);
  const profile = profiles[trimmedName];
  if (!isPlainObject(profile)) {
    throw new Error(
      `AI profile "${trimmedName}" not found. Inspect configured profiles with \`slt config ai list\`.`,
    );
  }

  if (target === "private") {
    if (profile.trust !== "private") {
      throw new Error(
        `Fail-closed privacy guard: profile "${trimmedName}" has trust="${String(profile.trust)}" and cannot be assigned as default private profile.`,
      );
    }
    ai.default_private_profile = trimmedName;
  } else if (target === "cloud") {
    ai.default_cloud_profile = trimmedName;
  } else {
    routes[target] = trimmedName;
  }

  return writeConfigObjectAtomic(configFile, rawObj);
}

export interface RemoveAiProfileResult {
  config: SlatuiConfig;
  clearedRoutes: string[];
  warnings: string[];
}

export function removeAiProfile(configFile: string, name: string): RemoveAiProfileResult {
  const trimmedName = name.trim();
  const rawObj = readRawConfigObject(configFile);
  const { ai, profiles, routes } = ensureAiTables(rawObj);
  if (!(trimmedName in profiles)) {
    throw new Error(`AI profile "${trimmedName}" not found.`);
  }

  delete profiles[trimmedName];

  const clearedRoutes: string[] = [];
  for (const [routeKey, val] of Object.entries(routes)) {
    if (val === trimmedName) {
      delete routes[routeKey];
      clearedRoutes.push(routeKey);
    }
  }

  const warnings: string[] = [];
  if (ai.default_private_profile === trimmedName) {
    warnings.push(
      `Removed profile "${trimmedName}" is still referenced by ai.default_private_profile; update it with \`slt config ai use private <profile>\`.`,
    );
  }
  if (ai.default_cloud_profile === trimmedName) {
    warnings.push(
      `Removed profile "${trimmedName}" is still referenced by ai.default_cloud_profile; update it with \`slt config ai use cloud <profile>\`.`,
    );
  }

  const config = writeConfigObjectAtomic(configFile, rawObj);
  return { config, clearedRoutes, warnings };
}

export type MinimalFetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Lightweight GET `/models` discovery for `slt config ai add`.
 * Never issues completion/inference requests so lazy-loaded local GPUs are not woken.
 */
export async function discoverLocalModels(
  baseUrl: string,
  protocol: AiProfileConfig["protocol"],
  options: { fetchImpl?: MinimalFetch; timeoutMs?: number; apiKey?: string } = {},
): Promise<string[]> {
  const fetchFn: MinimalFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const modelsUrl =
    protocol === "anthropic" && !trimmedBase.endsWith("/v1")
      ? `${trimmedBase}/v1/models`
      : `${trimmedBase}/models`;

  const headers: Record<string, string> = { Accept: "application/json" };
  if (protocol === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (options.apiKey) headers["x-api-key"] = options.apiKey;
  } else if (protocol === "google") {
    if (options.apiKey) headers["x-goog-api-key"] = options.apiKey;
  } else if (options.apiKey) {
    headers.Authorization = `Bearer ${options.apiKey}`;
  }

  const resp = await fetchFn(modelsUrl, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    throw new Error(`Model discovery failed: HTTP ${resp.status} ${resp.statusText}`.trim());
  }

  const payload: unknown = await resp.json();
  if (!isPlainObject(payload)) return [];

  const ids: string[] = [];
  if (Array.isArray(payload.data)) {
    for (const item of payload.data) {
      if (isPlainObject(item) && typeof item.id === "string" && item.id.trim()) {
        ids.push(item.id.trim());
      }
    }
  } else if (Array.isArray(payload.models)) {
    for (const item of payload.models) {
      if (!isPlainObject(item)) continue;
      if (typeof item.id === "string" && item.id.trim()) {
        ids.push(item.id.trim());
      } else if (typeof item.name === "string" && item.name.trim()) {
        ids.push(item.name.trim());
      }
    }
  }
  return ids;
}
