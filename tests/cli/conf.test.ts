import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_PATH = resolve(import.meta.dir, "../../src/cli/index.ts");

const FIXTURE_YAML = `
- title: CVPR
  description: Computer Vision
  sub: CV
  rank:
    ccf: A
  confs:
    - year: 2027
      id: cvpr27
      timeline:
        - abstract_deadline: "2026-11-08 23:59:59"
          deadline: "2026-11-15 23:59:59"
      timezone: AoE
- title: ICCV
  description: International Conference on Computer Vision
  sub: CV
  rank:
    ccf: A
  confs:
    - year: 2027
      id: iccv27
      timeline:
        - deadline: "2027-03-08 23:59:59"
      timezone: AoE
`;

async function runCli(args: string[], dir: string) {
  const proc = Bun.spawn([process.execPath, "run", CLI_PATH, ...args], {
    env: {
      ...process.env,
      SLATUI_DATA_DIR: join(dir, "data"),
      SLATUI_CONFIG: join(dir, "config.toml"),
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

describe("cli/conf, sync, and milestone", () => {
  test("supports local sync, conf watch/list/bind/retarget/changes, and cross-area milestones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-cli-conf-"));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(FIXTURE_YAML, {
          status: 200,
          headers: { etag: '"fixture-v1"' },
        });
      },
    });

    try {
      writeFileSync(
        join(dir, "config.toml"),
        `
[sync]
ccfddl_url = "http://127.0.0.1:${server.port}/allconf.yml"
`,
      );
      writeFileSync(
        join(dir, "conferences.toml"),
        `
[[conferences]]
conf_key = "LABWS"
title = "Lab Workshop"
sub = "AI"
year = 2027
edition_id = "labws27"
timezone = "AoE"
deadline = "2027-01-20"
`,
      );

      // Sync from local fixture server + custom conferences.toml
      const syncRes = await runCli(["sync", "--force", "--json"], dir);
      expect(syncRes.exitCode).toBe(0);
      const report = JSON.parse(syncRes.stdout) as { upserted: number; customCount: number };
      expect(report.upserted).toBe(3);
      expect(report.customCount).toBe(1);

      // Filter catalog
      const listRes = await runCli(["conf", "list", "--sub", "CV", "--rank", "A", "--json"], dir);
      expect(listRes.exitCode).toBe(0);
      const cvList = JSON.parse(listRes.stdout) as Array<{ edition_id: string }>;
      expect(cvList.map((c) => c.edition_id).sort()).toEqual(["cvpr27", "iccv27"]);

      // Combined <abbr> <year> and explicit --year filter
      const combinedRes = await runCli(["conf", "list", "--query", "CVPR 2027", "--json"], dir);
      expect(combinedRes.exitCode).toBe(0);
      expect(
        (JSON.parse(combinedRes.stdout) as Array<{ edition_id: string }>).map((c) => c.edition_id),
      ).toEqual(["cvpr27"]);
      const yearMissRes = await runCli(
        ["conf", "list", "--query", "CVPR", "--year", "2026", "--json"],
        dir,
      );
      expect(yearMissRes.exitCode).toBe(0);
      expect(JSON.parse(yearMissRes.stdout)).toEqual([]);

      // Watch LABWS and confirm --watched applies --query / --sub / --rank / --year filters
      expect((await runCli(["conf", "watch", "labws"], dir)).exitCode).toBe(0);
      expect((await runCli(["conf", "watch", "cvpr"], dir)).exitCode).toBe(0);
      const watchedRes = await runCli(["conf", "list", "--watched"], dir);
      expect(watchedRes.exitCode).toBe(0);
      expect(watchedRes.stdout).toContain("LABWS");
      const watchedCv = await runCli(
        [
          "conf",
          "list",
          "--watched",
          "--sub",
          "CV",
          "--rank",
          "A",
          "--query",
          "cvpr",
          "--year",
          "2027",
          "--json",
        ],
        dir,
      );
      expect(watchedCv.exitCode).toBe(0);
      const watchedCvItems = JSON.parse(watchedCv.stdout) as Array<{ watch: { conf_key: string } }>;
      expect(watchedCvItems.map((i) => i.watch.conf_key)).toEqual(["CVPR"]);
      const watchedMiss = await runCli(
        ["conf", "list", "--watched", "--year", "2026", "--json"],
        dir,
      );
      expect(watchedMiss.exitCode).toBe(0);
      expect(JSON.parse(watchedMiss.stdout)).toEqual([]);

      // Create project, bind cvpr27, then retarget iccv27
      expect(
        (
          await runCli(
            ["add", "-t", "project", "-a", "research", "--slug", "paper1", "Paper 1"],
            dir,
          )
        ).exitCode,
      ).toBe(0);
      const bindRes = await runCli(["conf", "bind", "paper1", "cvpr27"], dir);
      expect(bindRes.exitCode).toBe(0);
      expect(bindRes.stdout).toContain("CVPR '27");

      const retargetRes = await runCli(
        ["conf", "retarget", "paper1", "iccv27", "--status", "rejected", "--note", "Try ICCV"],
        dir,
      );
      expect(retargetRes.exitCode).toBe(0);
      expect(retargetRes.stdout).toContain("ICCV '27");

      // Standalone Life milestone
      const msAdd = await runCli(
        ["milestone", "add", "Apartment Lease", "--area", "life", "--due", "2026-12-25"],
        dir,
      );
      expect(msAdd.exitCode).toBe(0);
      const msLs = await runCli(["milestone", "ls", "--area", "life", "--json"], dir);
      expect(msLs.exitCode).toBe(0);
      const lifeMs = JSON.parse(msLs.stdout) as Array<{ venue: string; area_key: string }>;
      expect(lifeMs).toHaveLength(1);
      expect(lifeMs[0]?.venue).toBe("Apartment Lease");

      // Changes ack works cleanly
      const changesRes = await runCli(["conf", "changes", "--ack"], dir);
      expect(changesRes.exitCode).toBe(0);

      // Error handling
      const badBind = await runCli(["conf", "bind", "nonexistent", "cvpr27"], dir);
      expect(badBind.exitCode).toBe(1);
      expect(badBind.stderr).toContain("error:");

      const conflictArea = await runCli(
        ["milestone", "add", "Bad Ms", "--area", "life", "--project", "paper1", "--due", "3d"],
        dir,
      );
      expect(conflictArea.exitCode).toBe(1);
      expect(conflictArea.stderr).toContain("conflicts with project");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
