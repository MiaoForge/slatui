import { describe, expect, test } from "bun:test";
import {
  PrivacyRouteError,
  probeAiProfiles,
  resolveAiRoute,
  resolveProfileApiKey,
} from "../../src/ai/router.ts";
import { ConfigSchema } from "../../src/config/schema.ts";

function makeConfig() {
  return ConfigSchema.parse({
    ai: {
      default_privacy: "private",
      default_private_profile: "local_qwen",
      default_cloud_profile: "cloud_fast",
      profiles: {
        local_qwen: {
          protocol: "openai-compatible",
          trust: "private",
          base_url: "http://127.0.0.1:8184/v1",
          model: "qwen4-35b",
        },
        cloud_fast: {
          protocol: "openai",
          trust: "cloud",
          base_url: "https://api.example.invalid/v1",
          model: "gpt-test",
          api_key_env: "TEST_OPENAI_KEY",
        },
      },
    },
  });
}

describe("AI privacy router", () => {
  test("routes private areas, private nodes, and free-text to private profile", () => {
    const config = makeConfig();
    expect(resolveAiRoute(config, { areaKey: "research" }).profileName).toBe("local_qwen");
    expect(resolveAiRoute(config, { areaKey: "life" }).profileName).toBe("local_qwen");
    expect(resolveAiRoute(config, { freeText: true }).profileName).toBe("local_qwen");
    expect(
      resolveAiRoute(config, { targetNode: { area_key: "oss", privacy: "private" } }).profileName,
    ).toBe("local_qwen");
  });

  test("routes public area and explicit --route cloud to cloud profile", () => {
    const config = makeConfig();
    const oss = resolveAiRoute(config, { areaKey: "oss" });
    expect(oss.profileName).toBe("cloud_fast");
    expect(oss.trust).toBe("cloud");

    const explicit = resolveAiRoute(config, { areaKey: "research", explicitRoute: "cloud" });
    expect(explicit.profileName).toBe("cloud_fast");
  });

  test("fails closed when private profile is missing or misclassified as cloud", () => {
    const missing = ConfigSchema.parse({
      ai: {
        default_privacy: "private",
        default_private_profile: "nonexistent",
        default_cloud_profile: "cloud_only",
        profiles: {
          cloud_only: {
            protocol: "openai",
            trust: "cloud",
            model: "gpt-test",
          },
        },
      },
    });
    expect(() => resolveAiRoute(missing, { areaKey: "research" })).toThrow(PrivacyRouteError);
    expect(() => resolveAiRoute(missing, { freeText: true })).toThrow(/Refusing to fall back/);

    const misclassified = ConfigSchema.parse({
      ai: {
        default_privacy: "private",
        default_private_profile: "sneaky_cloud",
        default_cloud_profile: "sneaky_cloud",
        profiles: {
          sneaky_cloud: {
            protocol: "openai",
            trust: "cloud",
            model: "gpt-test",
          },
        },
      },
    });
    expect(() => resolveAiRoute(misclassified, { areaKey: "research" })).toThrow(
      /Fail-closed privacy guard/,
    );
  });

  test("resolves api keys from env and command without exposing them", () => {
    const envKey = resolveProfileApiKey(
      { protocol: "openai", trust: "cloud", model: "m", api_key_env: "MY_KEY" },
      { MY_KEY: "secret-123" },
    );
    expect(envKey).toBe("secret-123");

    const cmdKey = resolveProfileApiKey({
      protocol: "openai",
      trust: "cloud",
      model: "m",
      api_key_cmd: "printf 'cmd-secret'",
    });
    expect(cmdKey).toBe("cmd-secret");
  });

  test("probeAiProfiles hits only GET /models and loopback /health, never /chat/completions", async () => {
    const config = makeConfig();
    const calls: Array<{ method: string; url: string; auth: string | null }> = [];
    const secret = "sk-do-not-leak-999";

    const mockFetch = async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      const headers = new Headers(init?.headers);
      calls.push({
        method: init?.method ?? "GET",
        url: urlStr,
        auth: headers.get("authorization"),
      });

      if (urlStr === "http://127.0.0.1:8184/v1/models") {
        return new Response(JSON.stringify({ data: [{ id: "qwen4-35b", loaded: true }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (urlStr === "http://127.0.0.1:8184/health") {
        return new Response(JSON.stringify({ status: { value: "unloaded" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (urlStr === "https://api.example.invalid/v1/models") {
        return new Response(JSON.stringify({ data: [{ id: "gpt-test" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected URL called: ${urlStr}`);
    };

    const results = await probeAiProfiles(config, {
      fetchImpl: mockFetch,
      env: { TEST_OPENAI_KEY: secret },
    });

    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(calls.some((c) => c.url.includes("chat/completions"))).toBe(false);
    expect(results).toHaveLength(2);

    const local = results.find((r) => r.name === "local_qwen");
    expect(local?.ok).toBe(true);
    expect(local?.status).toBe("ready (lazy-load unloaded)");

    const cloud = results.find((r) => r.name === "cloud_fast");
    expect(cloud?.ok).toBe(true);
    expect(cloud?.hasApiKey).toBe(true);
    expect(JSON.stringify(results)).not.toContain(secret);
    expect(calls.find((c) => c.url.includes("api.example.invalid"))?.auth).toBe(`Bearer ${secret}`);
  });

  test("probeAiProfiles adapts anthropic /v1/models + x-api-key and google x-goog-api-key", async () => {
    const config = ConfigSchema.parse({
      ai: {
        profiles: {
          strata_anthropic: {
            protocol: "anthropic",
            trust: "private",
            base_url: "http://127.0.0.1:8184",
            model: "qwen4-35b",
            api_key_env: "ANTHROPIC_KEY",
          },
          gemini_cloud: {
            protocol: "google",
            trust: "cloud",
            base_url: "https://generativelanguage.example.invalid/v1beta",
            model: "gemini-test",
            api_key_env: "GOOGLE_KEY",
          },
        },
      },
    });

    const seen: Array<{ url: string; headers: Headers }> = [];
    const results = await probeAiProfiles(config, {
      env: { ANTHROPIC_KEY: "ant-key", GOOGLE_KEY: "goog-key" },
      fetchImpl: async (url, init) => {
        const urlStr =
          typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
        seen.push({ url: urlStr, headers: new Headers(init?.headers) });
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    expect(results.every((r) => r.ok)).toBe(true);
    const antReq = seen.find((s) => s.url === "http://127.0.0.1:8184/v1/models");
    expect(antReq).toBeDefined();
    expect(antReq?.headers.get("x-api-key")).toBe("ant-key");
    expect(antReq?.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(antReq?.headers.get("authorization")).toBeNull();

    const googReq = seen.find(
      (s) => s.url === "https://generativelanguage.example.invalid/v1beta/models",
    );
    expect(googReq).toBeDefined();
    expect(googReq?.headers.get("x-goog-api-key")).toBe("goog-key");
    expect(googReq?.headers.get("authorization")).toBeNull();
  });
});
