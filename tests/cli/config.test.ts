import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "src", "cli", "index.ts");

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "slatui-config-cli-"));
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

describe("cli/config end-to-end", () => {
  test("config edit passes the config path as one literal argument", async () => {
    const tmp = makeTempEnv();
    try {
      const configFile = join(tmp.dir, "a & $b", "config.toml");
      const result = await runCli(["config", "edit"], {
        SLATUI_CONFIG: configFile,
        SLATUI_DATA_DIR: tmp.dataDir,
        SLATUI_CACHE_DIR: tmp.cacheDir,
        VISUAL: `"${process.execPath}" -e 'console.log(process.argv.at(-1))'`,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim().split(/\r?\n/)).toEqual([configFile, `Validated ${configFile}`]);
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("supports path, init/--force, set/get/show, ai add auto-discover, ai list/use/rm, plaintext rejection, and confgi typo guard", async () => {
    const tmp = makeTempEnv();
    const seenRequests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seenRequests.push(`${req.method} ${url.pathname}`);
        if (req.method === "GET" && url.pathname === "/v1/models") {
          return new Response(JSON.stringify({ data: [{ id: "qwen4-35b-strata" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    const env = {
      SLATUI_DATA_DIR: tmp.dataDir,
      SLATUI_CACHE_DIR: tmp.cacheDir,
      SLATUI_CONFIG: tmp.configFile,
    };

    try {
      // path
      const pathRes = await runCli(["config", "path", "--json"], env);
      expect(pathRes.exitCode).toBe(0);
      expect(JSON.parse(pathRes.stdout).configFile).toBe(tmp.configFile);

      // init & refuse overwrite without --force
      const init1 = await runCli(["config", "init"], env);
      expect(init1.exitCode).toBe(0);
      expect(existsSync(tmp.configFile)).toBe(true);

      const initFail = await runCli(["config", "init"], env);
      expect(initFail.exitCode).toBe(1);
      expect(initFail.stderr).toContain("--force");

      const initForce = await runCli(["config", "init", "--force"], env);
      expect(initForce.exitCode).toBe(0);

      // set / get / show
      const setRes = await runCli(["config", "set", "ui.transparent", "false"], env);
      expect(setRes.exitCode).toBe(0);
      const getRes = await runCli(["config", "get", "ui.transparent"], env);
      expect(getRes.stdout.trim()).toBe("false");

      const showRes = await runCli(["config", "show", "--json"], env);
      expect(showRes.exitCode).toBe(0);
      expect(JSON.parse(showRes.stdout).config.ui.transparent).toBe(false);

      // reject plaintext --api-key and secret-like --api-key-env
      const badKeyFlag = await runCli(
        ["config", "ai", "add", "bad", "--model", "m", "--api-key", "sk-123"],
        env,
      );
      expect(badKeyFlag.exitCode).toBe(1);
      expect(badKeyFlag.stderr).toContain("plaintext --api-key");

      // ai add auto-discovers model via GET /v1/models without calling /chat/completions
      const addLocal = await runCli(
        [
          "config",
          "ai",
          "add",
          "qwen-local",
          "--protocol",
          "openai-compatible",
          "--trust",
          "private",
          "--base-url",
          `http://127.0.0.1:${server.port}/v1`,
          "--set-default",
        ],
        env,
      );
      expect(addLocal.exitCode).toBe(0);
      expect(addLocal.stdout).toContain("qwen4-35b-strata");
      expect(seenRequests).toEqual(["GET /v1/models"]);
      expect(seenRequests.some((r) => r.includes("chat/completions"))).toBe(false);

      // non-TTY ai add missing required args fails immediately without hanging
      const missingArgs = await runCli(["config", "ai", "add"], env);
      expect(missingArgs.exitCode).toBe(1);
      expect(missingArgs.stderr).toContain("Usage:");

      // ai list & use & rm
      const listRes = await runCli(["config", "ai", "list", "--json"], env);
      expect(listRes.exitCode).toBe(0);
      const listData = JSON.parse(listRes.stdout) as Array<{ name: string; model: string }>;
      expect(listData[0]?.name).toBe("qwen-local");
      expect(listData[0]?.model).toBe("qwen4-35b-strata");

      const useRes = await runCli(["config", "ai", "use", "triage", "qwen-local"], env);
      expect(useRes.exitCode).toBe(0);
      expect(readFileSync(tmp.configFile, "utf8")).toContain('triage = "qwen-local"');

      const rmRes = await runCli(["config", "ai", "rm", "qwen-local"], env);
      expect(rmRes.exitCode).toBe(0);
      expect(rmRes.stdout).toContain("Cleared routes: triage");

      // typo guard for config
      const typoRes = await runCli(["confgi"], env);
      expect(typoRes.exitCode).toBe(1);
      expect(typoRes.stderr).toContain("Did you mean `slt config`?");
    } finally {
      server.stop(true);
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});

test("OMP Kimi preset is opt-in, cloud-only and stores no credential", async () => {
  const tmp = makeTempEnv();
  const env = {
    SLATUI_CONFIG: tmp.configFile,
    SLATUI_DATA_DIR: tmp.dataDir,
    SLATUI_CACHE_DIR: tmp.cacheDir,
  };
  try {
    const add = await runCli(["config", "ai", "add", "--preset", "omp-kimi"], env);
    expect(add.exitCode).toBe(0);
    const raw = Bun.TOML.parse(readFileSync(tmp.configFile, "utf8"));
    expect(raw).toMatchObject({
      ai: {
        profiles: {
          "omp-kimi": {
            model: "k3.2-flash",
            trust: "cloud",
            base_url: "https://api.kimi.com/coding/v1",
            api_key_cmd: "omp token kimi-code",
          },
        },
      },
    });
    const invalid = await runCli(
      ["config", "ai", "add", "--preset", "omp-kimi", "--trust", "private"],
      env,
    );
    expect(invalid.exitCode).not.toBe(0);
    const edit = await runCli(["config", "set", "ai.profiles.omp-kimi.trust", "private"], env);
    expect(edit.exitCode).not.toBe(0);
    const redirect = await runCli(
      ["config", "set", "ai.profiles.omp-kimi.base_url", "https://example.invalid/v1"],
      env,
    );
    expect(redirect.exitCode).not.toBe(0);
  } finally {
    rmSync(tmp.dir, { recursive: true, force: true });
  }
});
