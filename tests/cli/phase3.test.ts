import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_PATH = resolve(import.meta.dir, "../../src/cli/index.ts");

async function runCli(args: string[], dir: string) {
  const proc = Bun.spawn([process.execPath, "run", CLI_PATH, ...args], {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(dir, "xdg-config"),
      SLATUI_DATA_DIR: join(dir, "data"),
      SLATUI_CONFIG: join(dir, "xdg-config", "slatui", "config.toml"),
      SLATUI_CUSTOM_CONFS: join(dir, "conferences.toml"),
      SLATUI_CACHE_DIR: join(dir, "cache"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("cli/phase3 end-to-end", () => {
  test("runs waybar, notify --dry-run, report, export, init-desktop --print, and sync --notify", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-cli-p3-"));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          `
- title: CVPR
  sub: CV
  rank:
    ccf: A
  confs:
    - year: 2027
      id: cvpr27
      timeline:
        - deadline: "2026-12-28 23:59:59"
      timezone: AoE
`,
          { status: 200, headers: { etag: '"p3-v1"' } },
        );
      },
    });

    try {
      const cfgPath = join(dir, "xdg-config", "slatui", "config.toml");
      await Bun.write(
        cfgPath,
        `
[sync]
ccfddl_url = "http://127.0.0.1:${server.port}/allconf.yml"
`,
      );
      writeFileSync(join(dir, "conferences.toml"), "", "utf8");

      expect(
        (await runCli(["add", "Draft paper #paper @research due:12h", "--json"], dir)).exitCode,
      ).toBe(0);

      const waybar = await runCli(["waybar"], dir);
      expect(waybar.exitCode).toBe(0);
      const wbJson = JSON.parse(waybar.stdout) as { text: string; class: string; alt: string };
      expect(wbJson.class).toBe("critical");
      expect(wbJson.alt).toBe("research");

      const notify = await runCli(["notify", "--dry-run", "--json"], dir);
      expect(notify.exitCode).toBe(0);
      const nJson = JSON.parse(notify.stdout) as { dryRun: boolean; pending: unknown[] };
      expect(nJson.dryRun).toBe(true);
      expect(nJson.pending.length).toBeGreaterThanOrEqual(1);

      const report = await runCli(["report", "--since", "7d", "--area", "research"], dir);
      expect(report.exitCode).toBe(0);
      expect(report.stdout).toContain("# slatui Report (research)");

      const exported = await runCli(["export", "--format", "json"], dir);
      expect(exported.exitCode).toBe(0);
      const snap = JSON.parse(exported.stdout) as { schema_version: number; nodes: unknown[] };
      expect(snap.schema_version).toBe(1);
      expect(snap.nodes).toHaveLength(1);

      // -o creates missing parent directories automatically
      const nestedOut = join(dir, "nested", "sub", "snap.json");
      const exportedFile = await runCli(["export", "--format", "json", "-o", nestedOut], dir);
      expect(exportedFile.exitCode).toBe(0);
      expect(await Bun.file(nestedOut).exists()).toBe(true);

      const initPrint = await runCli(["init-desktop", "--print", "--bin", "/opt/slt"], dir);
      expect(initPrint.exitCode).toBe(0);
      expect(initPrint.stdout).toContain("slatui-notify.timer");
      expect(initPrint.stdout).toContain("hyprland-slatui.conf");

      const synced = await runCli(["sync", "--force", "--notify", "--json"], dir);
      expect(synced.exitCode).toBe(0);
      const sJson = JSON.parse(synced.stdout) as { notifications: { dryRun: boolean } };
      expect(sJson.notifications.dryRun).toBe(false);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
