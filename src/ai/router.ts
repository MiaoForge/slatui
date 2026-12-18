import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import type { AiProfileConfig, SlatuiConfig } from "../config/schema.ts";
import { powershell } from "../integrations/windows.ts";
import type { FetchLike } from "../sync/ccfddl.ts";

export * from "./route.ts";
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
      if (profile.api_key_cmd === "omp token opencode-go")
        throw new Error("OMP returned no OpenCode Go credential.");
      if (profile.api_key_cmd === "omp token kimi-code")
        throw new Error("OMP returned no Kimi Code credential.");
    } else {
      throw new Error(
        `Failed to resolve api_key_cmd for model "${profile.model}" (exit ${proc.exitCode}).`,
      );
    }
  }

  return undefined;
}

export const defaultLanguageModelFactory: LanguageModelFactory = (
  profile,
  profileName,
  env = process.env,
) => {
  (globalThis as Record<string, unknown>).AI_SDK_LOG_WARNINGS = false;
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
        supportsStructuredOutputs: true,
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
