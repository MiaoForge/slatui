import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suggestReservedCommand } from "../../src/cli/typo.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "src", "cli", "index.ts");

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "slatui-ai-cli-"));
  const dataDir = join(dir, "data");
  const cacheDir = join(dir, "cache");
  const configFile = join(dir, "config.toml");
  return { dir, dataDir, cacheDir, configFile };
}

async function runCli(args: string[], envOverrides: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, "run", CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: {
      ...process.env,
      ...envOverrides,
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("CLI AI routing & typo guard", () => {
  test("suggestReservedCommand catches common typos without touching AI", () => {
    expect(suggestReservedCommand("doctro")).toBe("doctor");
    expect(suggestReservedCommand("syncc")).toBe("sync");
    expect(suggestReservedCommand("wyabar")).toBe("waybar");
    expect(suggestReservedCommand("--unknown")).toBeNull();
    expect(suggestReservedCommand("hi")).toBeNull();
  });

  test("typo and unknown flags fail immediately without invoking AI", async () => {
    const tmp = makeTempEnv();
    try {
      const env = {
        SLATUI_DATA_DIR: tmp.dataDir,
        SLATUI_CACHE_DIR: tmp.cacheDir,
        SLATUI_CONFIG: tmp.configFile,
      };
      const typoRes = await runCli(["doctro"], env);
      expect(typoRes.exitCode).toBe(1);
      expect(typoRes.stderr).toContain("Did you mean `slt doctor`?");

      const flagRes = await runCli(["--not-a-flag"], env);
      expect(flagRes.exitCode).toBe(1);
      expect(flagRes.stderr).toContain("Unknown option: --not-a-flag");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("slt doctor --ai only calls GET /v1/models and reports lazy-load unloaded", async () => {
    const tmp = makeTempEnv();
    const seenRequests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seenRequests.push(`${req.method} ${url.pathname}`);
        if (req.method === "GET" && url.pathname === "/v1/models") {
          return new Response(JSON.stringify({ data: [{ id: "qwen4-35b" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (req.method === "GET" && url.pathname === "/health") {
          return new Response(JSON.stringify({ loaded: false }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    try {
      writeFileSync(
        tmp.configFile,
        `
[ai]
default_privacy = "private"
default_private_profile = "qwen_local"

[ai.profiles.qwen_local]
protocol = "openai-compatible"
trust = "private"
base_url = "http://127.0.0.1:${server.port}/v1"
model = "qwen4-35b"
`,
      );

      const res = await runCli(["doctor", "--ai"], {
        SLATUI_DATA_DIR: tmp.dataDir,
        SLATUI_CACHE_DIR: tmp.cacheDir,
        SLATUI_CONFIG: tmp.configFile,
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("qwen_local");
      expect(res.stdout).toContain("ready (lazy-load unloaded)");
      expect(seenRequests).toContain("GET /v1/models");
      expect(seenRequests).toContain("GET /health");
      expect(seenRequests.some((r) => r.includes("chat/completions"))).toBe(false);
    } finally {
      server.stop(true);
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});
