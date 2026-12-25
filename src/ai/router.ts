import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { type AiProfileConfig, resolveAreaPrivacy, type SlatuiConfig } from "../config/schema.ts";
import type { NodeRecord, PrivacyLevel } from "../core/types.ts";
import { powershell } from "../integrations/windows.ts";
import type { FetchLike } from "../sync/ccfddl.ts";
import type { AiTaskRouteKey, ExplicitRouteChoice } from "./schemas.ts";

export class PrivacyRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrivacyRouteError";
  }
}

export interface ResolveAiRouteOptions {
  task?: AiTaskRouteKey;
  explicitRoute?: ExplicitRouteChoice;
  explicitProfile?: string;
  targetNode?: Pick<NodeRecord, "privacy" | "area_key"> | null;
  areaKey?: string | null;
  /** True for unspecified free-text CLI inputs (`slt <text>`). Forces private unless overridden. */
  freeText?: boolean;
}

export interface ResolvedAiRoute {
  profileName: string;
  profile: AiProfileConfig;
  requiredPrivacy: PrivacyLevel;
  trust: "private" | "cloud";
  reason: string;
}

export type LanguageModelFactory = (
  profile: AiProfileConfig,
  profileName: string,
  env?: NodeJS.ProcessEnv,
) => LanguageModel;

export function resolveProfileApiKey(
  profile: AiProfileConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (profile.api_key_env) {
    const val = env[profile.api_key_env]?.trim();
    if (val) return val;
  }

  if (profile.api_key_cmd) {
    const proc = Bun.spawnSync(
      process.platform === "win32"
        ? powershell(profile.api_key_cmd)
        : ["sh", "-c", profile.api_key_cmd],
      {
        windowsHide: true,
        stdout: "pipe",
        stderr: "pipe",
        env,
      },
    );
    if (proc.exitCode === 0) {
      const secret = proc.stdout.toString("utf8").trim();
      if (secret) return secret;
    } else {
      throw new Error(
        `Failed to resolve api_key_cmd for model "${profile.model}" (exit ${proc.exitCode}).`,
      );
    }
  }

  return undefined;
}

export function resolveAiRoute(
  config: SlatuiConfig,
  options: ResolveAiRouteOptions = {},
): ResolvedAiRoute {
  const profiles = config.ai.profiles;
  const taskProfileName = options.task ? config.ai.routes[options.task] : undefined;

  let requiredPrivacy: PrivacyLevel;
  let reason: string;

  if (options.explicitRoute === "cloud") {
    requiredPrivacy = "public";
    reason = "explicit --route cloud";
  } else if (options.explicitRoute === "local") {
    requiredPrivacy = "private";
    reason = "explicit --route local";
  } else if (options.explicitProfile) {
    const chosen = profiles[options.explicitProfile];
    if (!chosen) {
      throw new PrivacyRouteError(
        `AI profile "${options.explicitProfile}" not found in config.toml. Run \`slt doctor --ai\` to inspect configured profiles.`,
      );
    }
    if (chosen.trust === "cloud") {
      // Explicit profile selection can override only when no private target node blocks it?
      // Per AI-DESIGN §4.1: explicit override is step 1 of the decision chain.
      return {
        profileName: options.explicitProfile,
        profile: chosen,
        requiredPrivacy: "public",
        trust: "cloud",
        reason: `explicit profile "${options.explicitProfile}"`,
      };
    }
    return {
      profileName: options.explicitProfile,
      profile: chosen,
      requiredPrivacy: "private",
      trust: "private",
      reason: `explicit profile "${options.explicitProfile}"`,
    };
  } else if (options.targetNode) {
    requiredPrivacy = options.targetNode.privacy;
    reason = `target node privacy (${options.targetNode.privacy})`;
  } else if (options.areaKey?.trim()) {
    requiredPrivacy = resolveAreaPrivacy(config, options.areaKey.trim());
    reason = `area "${options.areaKey.trim()}" default_privacy (${requiredPrivacy})`;
  } else if (options.freeText) {
    requiredPrivacy = "private";
    reason = "unspecified free-text CLI input defaults to private";
  } else {
    requiredPrivacy = config.ai.default_privacy;
    reason = `global ai.default_privacy (${requiredPrivacy})`;
  }

  let candidateName: string | undefined;
  if (options.explicitProfile) {
    candidateName = options.explicitProfile;
  } else if (options.explicitRoute === "local") {
    candidateName =
      (taskProfileName && profiles[taskProfileName]?.trust === "private"
        ? taskProfileName
        : undefined) ?? config.ai.default_private_profile;
  } else if (options.explicitRoute === "cloud") {
    candidateName =
      (taskProfileName && profiles[taskProfileName]?.trust === "cloud"
        ? taskProfileName
        : undefined) ?? config.ai.default_cloud_profile;
  } else if (requiredPrivacy === "private") {
    candidateName =
      (taskProfileName && profiles[taskProfileName]?.trust === "private"
        ? taskProfileName
        : undefined) ?? config.ai.default_private_profile;
  } else {
    candidateName = taskProfileName ?? config.ai.default_cloud_profile;
  }

  const profile = candidateName ? profiles[candidateName] : undefined;
  if (!candidateName || !profile) {
    throw new PrivacyRouteError(
      requiredPrivacy === "private"
        ? `No private AI profile available (tried "${candidateName ?? "none"}"). Refusing to fall back to cloud. Add one with \`slt config ai add <name> --trust private --base-url <url> --set-default\` or inspect with \`slt doctor --ai\`.`
        : `No AI profile configured for "${candidateName ?? "none"}". Add one with \`slt config ai add <name> --trust cloud --set-default\` or inspect with \`slt doctor --ai\`.`,
    );
  }

  if (requiredPrivacy === "private" && profile.trust !== "private") {
    throw new PrivacyRouteError(
      `Fail-closed privacy guard: request requires trust="private" (${reason}), but profile "${candidateName}" has trust="${profile.trust}". Refusing to route to cloud. Fix with \`slt config ai add <name> --trust private --base-url <url> --set-default\`.`,
    );
  }

  return {
    profileName: candidateName,
    profile,
    requiredPrivacy,
    trust: profile.trust,
    reason,
  };
}

export const defaultLanguageModelFactory: LanguageModelFactory = (
  profile,
  profileName,
  env = process.env,
) => {
  const apiKey = resolveProfileApiKey(profile, env);

  switch (profile.protocol) {
    case "openai-compatible": {
      if (!profile.base_url) {
        throw new Error(
          `AI profile "${profileName}" uses protocol "openai-compatible" and requires base_url.`,
        );
      }
      const provider = createOpenAICompatible({
        name: profileName,
        baseURL: profile.base_url,
        apiKey: apiKey ?? "local",
      });
      return provider.chatModel(profile.model);
    }

    case "anthropic": {
      const provider = createAnthropic({
        baseURL: profile.base_url,
        apiKey,
      });
      return provider(profile.model);
    }

    case "openai": {
      const provider = createOpenAI({
        baseURL: profile.base_url,
        apiKey,
      });
      return provider(profile.model);
    }

    case "google": {
      const provider = createGoogleGenerativeAI({
        baseURL: profile.base_url,
        apiKey,
      });
      return provider(profile.model);
    }
  }
};

export interface ProfileProbeResult {
  name: string;
  protocol: AiProfileConfig["protocol"];
  trust: AiProfileConfig["trust"];
  model: string;
  baseUrl: string | null;
  hasApiKey: boolean;
  ok: boolean;
  status: string;
  latencyMs: number | null;
}

function isLocalUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

function detectUnloadedState(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const obj = payload as Record<string, unknown>;
  if (obj.loaded === false) return true;
  if (obj.state === "unloaded") return true;
  if (obj.status && typeof obj.status === "object") {
    const st = obj.status as Record<string, unknown>;
    if (st.value === "unloaded") return true;
  }
  if (Array.isArray(obj.data)) {
    return obj.data.some((item) => detectUnloadedState(item));
  }
  return false;
}

/**
 * Lightweight profile probe used by `slt doctor --ai`.
 * Strictly issues GET `/models` (and GET `/health` for loopback endpoints) —
 * NEVER issues inference completion requests (`POST /chat/completions`) so
 * lazy-loaded local GPU models (e.g. Strata Qwen4 35B) are not woken up.
 */
export async function probeAiProfiles(
  config: SlatuiConfig,
  options: { fetchImpl?: FetchLike; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ProfileProbeResult[]> {
  const fetchFn: FetchLike = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 5000;
  const results: ProfileProbeResult[] = [];

  for (const [name, profile] of Object.entries(config.ai.profiles)) {
    let resolvedKey: string | undefined;
    let keyError: string | null = null;
    try {
      resolvedKey = resolveProfileApiKey(profile, env);
    } catch (error) {
      keyError = error instanceof Error ? error.message : String(error);
    }
    const hasApiKey = resolvedKey !== undefined;

    if (keyError) {
      results.push({
        name,
        protocol: profile.protocol,
        trust: profile.trust,
        model: profile.model,
        baseUrl: profile.base_url ?? null,
        hasApiKey: false,
        ok: false,
        status: `key error: ${keyError}`,
        latencyMs: null,
      });
      continue;
    }

    if (!profile.base_url) {
      results.push({
        name,
        protocol: profile.protocol,
        trust: profile.trust,
        model: profile.model,
        baseUrl: null,
        hasApiKey,
        ok: hasApiKey,
        status: hasApiKey ? "configured (no base_url probe)" : "missing api_key_env / api_key_cmd",
        latencyMs: null,
      });
      continue;
    }

    const trimmedBase = profile.base_url.replace(/\/+$/, "");
    const modelsUrl =
      profile.protocol === "anthropic" && !trimmedBase.endsWith("/v1")
        ? `${trimmedBase}/v1/models`
        : `${trimmedBase}/models`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (profile.protocol === "anthropic") {
      headers["anthropic-version"] = "2023-06-01";
      if (resolvedKey) {
        headers["x-api-key"] = resolvedKey;
      }
    } else if (profile.protocol === "google") {
      if (resolvedKey) {
        headers["x-goog-api-key"] = resolvedKey;
      }
    } else if (resolvedKey) {
      headers.Authorization = `Bearer ${resolvedKey}`;
    }

    const start = performance.now();
    try {
      const resp = await fetchFn(modelsUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Math.round(performance.now() - start);

      if (!resp.ok) {
        results.push({
          name,
          protocol: profile.protocol,
          trust: profile.trust,
          model: profile.model,
          baseUrl: profile.base_url,
          hasApiKey,
          ok: false,
          status: `HTTP ${resp.status} ${resp.statusText}`.trim(),
          latencyMs,
        });
        continue;
      }

      let unloaded = false;
      try {
        const json: unknown = await resp.json();
        unloaded = detectUnloadedState(json);
      } catch {
        // Non-JSON /models body is still reachable.
      }

      if (!unloaded && isLocalUrl(profile.base_url)) {
        try {
          const healthUrl = `${new URL(profile.base_url).origin}/health`;
          const healthResp = await fetchFn(healthUrl, {
            method: "GET",
            signal: AbortSignal.timeout(Math.min(timeoutMs, 1500)),
          });
          if (healthResp.ok) {
            const healthJson: unknown = await healthResp.json();
            unloaded = detectUnloadedState(healthJson);
          }
        } catch {
          // Optional health endpoint; ignore if unavailable.
        }
      }

      results.push({
        name,
        protocol: profile.protocol,
        trust: profile.trust,
        model: profile.model,
        baseUrl: profile.base_url,
        hasApiKey,
        ok: true,
        status: unloaded ? "ready (lazy-load unloaded)" : "ready",
        latencyMs,
      });
    } catch (error) {
      const latencyMs = Math.round(performance.now() - start);
      results.push({
        name,
        protocol: profile.protocol,
        trust: profile.trust,
        model: profile.model,
        baseUrl: profile.base_url,
        hasApiKey,
        ok: false,
        status: `unreachable: ${error instanceof Error ? error.message : String(error)}`,
        latencyMs,
      });
    }
  }

  return results;
}
