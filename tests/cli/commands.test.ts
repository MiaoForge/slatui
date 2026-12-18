import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_PATH = resolve(import.meta.dir, "../../src/cli/index.ts");

function runCli(args: string[], dir: string) {
  const result = Bun.spawnSync([process.execPath, "run", CLI_PATH, ...args], {
    env: {
      ...process.env,
      SLATUI_DATA_DIR: join(dir, "data"),
      SLATUI_CONFIG: join(dir, "config.toml"),
      SLATUI_CACHE_DIR: join(dir, "cache"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
  };
}

describe("cli/commands", () => {
  test("free text only selects a profile via a separate explicit argument", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-free-text-"));
    try {
      const explicit = runCli(["记下修复导出", "--profile", "missing"], dir);
      expect(explicit.exitCode).toBe(1);
      expect(explicit.stderr).toContain('AI profile "missing" not found');
      expect(runCli(["记下修复导出 --profile missing"], dir).stderr).toContain("No private AI");
      expect(runCli(["doctro", "--profile", "missing"], dir).stderr).toContain("Did you mean");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports add, ls, show, mv, done, undo, and doctor end-to-end", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-cli-e2e-"));
    try {
      const doctor = runCli(["doctor"], dir);
      expect(doctor.exitCode).toBe(0);
      expect(doctor.stdout).toMatch(/journal_mode:\s+wal/i);
      expect(doctor.stdout).toMatch(/schema_version:\s+v1/);
      expect(doctor.stdout).toContain("default_area:   research");

      // Create an OSS project -> inherits public privacy
      const projRes = runCli(
        ["add", "-t", "project", "-a", "oss", "--slug", "llvm", "LLVM Upstream", "--json"],
        dir,
      );
      expect(projRes.exitCode).toBe(0);
      const project = JSON.parse(projRes.stdout) as {
        seq_id: number;
        privacy: string;
        area_key: string;
      };
      expect(project.area_key).toBe("oss");
      expect(project.privacy).toBe("public");

      // Create task under @llvm using quick-capture + flags
      const taskRes = runCli(
        [
          "add",
          "Review Clang Lexer PR #pr @llvm !high ref:llvm/llvm-project#91240 +weekly",
          "--check",
          "Check diagnostics",
          "--check",
          "Run lit tests",
          "--tag",
          "compiler",
          "--link",
          "PR|url|https://github.com/llvm/llvm-project/pull/91240",
          "--json",
        ],
        dir,
      );
      expect(taskRes.exitCode).toBe(0);
      const task = JSON.parse(taskRes.stdout) as {
        seq_id: number;
        area_key: string;
        privacy: string;
        kind: string;
        external_ref: string;
        recurrence: string;
        checklists: Array<{ title: string }>;
      };
      expect(task.area_key).toBe("oss");
      expect(task.privacy).toBe("public");
      expect(task.kind).toBe("pr");
      expect(task.external_ref).toBe("llvm/llvm-project#91240");
      expect(task.recurrence).toBe("weekly");
      expect(task.checklists).toHaveLength(2);

      // Add a deferred life task -> inherits private privacy
      const deferredRes = runCli(["add", "Buy groceries #errand @life defer:7d", "--json"], dir);
      expect(deferredRes.exitCode).toBe(0);
      const deferredTask = JSON.parse(deferredRes.stdout) as { seq_id: number; privacy: string };
      expect(deferredTask.privacy).toBe("private");

      // Default ls hides deferred task and projects
      const lsDefault = runCli(["ls", "--json"], dir);
      expect(lsDefault.exitCode).toBe(0);
      const visibleTasks = JSON.parse(lsDefault.stdout) as Array<{ seq_id: number }>;
      expect(visibleTasks.map((t) => t.seq_id)).toEqual([task.seq_id]);

      // ls --deferred includes deferred task
      const lsDeferred = runCli(["ls", "--deferred", "--json"], dir);
      expect(lsDeferred.exitCode).toBe(0);
      const allActive = JSON.parse(lsDeferred.stdout) as Array<{ seq_id: number }>;
      expect(allActive.map((t) => t.seq_id)).toContain(deferredTask.seq_id);

      // ls -p @llvm works via @slug resolution and displays at: for scheduled meetings
      const meetRes = runCli(
        ["add", "Sync meeting #meet @llvm", "--at", "2026-12-21 15:00", "--json"],
        dir,
      );
      expect(meetRes.exitCode).toBe(0);
      const lsProject = runCli(["ls", "-p", "@llvm"], dir);
      expect(lsProject.exitCode).toBe(0);
      expect(lsProject.stdout).toContain("Sync meeting");
      expect(lsProject.stdout).toContain("at:2026-12-21 15:00");

      // ls --projects shows project
      const lsProjects = runCli(["ls", "--projects"], dir);
      expect(lsProjects.exitCode).toBe(0);
      expect(lsProjects.stdout).toContain("@llvm");

      // show displays full node detail
      const showRes = runCli(["show", `#${task.seq_id}`], dir);
      expect(showRes.exitCode).toBe(0);
      expect(showRes.stdout).toContain("llvm/llvm-project#91240");
      expect(showRes.stdout).toContain("Check diagnostics");
      expect(showRes.stdout).toContain("https://github.com/llvm/llvm-project/pull/91240");

      // mv to waiting with wait-note
      const mvRes = runCli(["mv", `#${task.seq_id}`, "waiting", "--wait-note", "Wait for CI"], dir);
      expect(mvRes.exitCode).toBe(0);
      expect(mvRes.stdout).toContain("backlog -> waiting");
      expect(mvRes.stdout).toContain("Wait for CI");

      // done spawns next weekly occurrence
      const doneRes = runCli(["done", `#${task.seq_id}`, "--json"], dir);
      expect(doneRes.exitCode).toBe(0);
      const donePayload = JSON.parse(doneRes.stdout) as {
        node: { status: string };
        spawnedNode: { seq_id: number } | null;
      };
      expect(donePayload.node.status).toBe("done");
      expect(donePayload.spawnedNode).not.toBeNull();

      // undo rolls back done and deletes spawned task
      const undoRes = runCli(["undo"], dir);
      expect(undoRes.exitCode).toBe(0);
      expect(undoRes.stdout).toContain("Undid done");

      const afterUndo = runCli(["show", `#${task.seq_id}`, "--json"], dir);
      const detail = JSON.parse(afterUndo.stdout) as { node: { status: string } };
      expect(detail.node.status).toBe("waiting");

      // Errors exit non-zero with error: prefix
      const badShow = runCli(["show", "#9999"], dir);
      expect(badShow.exitCode).toBe(1);
      expect(badShow.stderr).toContain("error:");

      // Invalid --check rolls back atomically without leaving a partial node behind
      const beforeInvalidAdd = JSON.parse(runCli(["ls", "--all", "--json"], dir).stdout) as Array<{
        seq_id: number;
      }>;
      const badCheck = runCli(
        ["add", "Atomic failure check", "--check", "valid step", "--check", "   "],
        dir,
      );
      expect(badCheck.exitCode).toBe(1);
      expect(badCheck.stderr).toContain("error:");
      const afterInvalidAdd = JSON.parse(runCli(["ls", "--all", "--json"], dir).stdout) as Array<{
        seq_id: number;
      }>;
      expect(afterInvalidAdd).toHaveLength(beforeInvalidAdd.length);

      // ls -t stage filters by -p/--scope
      const otherProjRes = runCli(
        ["add", "-t", "project", "-a", "research", "--slug", "cvpr27", "CVPR 27", "--json"],
        dir,
      );
      expect(otherProjRes.exitCode).toBe(0);
      const stageA = runCli(["add", "-t", "stage", "-p", "llvm", "Lexer Stage", "--json"], dir);
      const stageB = runCli(
        ["add", "-t", "stage", "-p", "cvpr27", "Ablation Stage", "--json"],
        dir,
      );
      expect(stageA.exitCode).toBe(0);
      expect(stageB.exitCode).toBe(0);
      const llvmStages = JSON.parse(
        runCli(["ls", "-t", "stage", "-p", "llvm", "--json"], dir).stdout,
      ) as Array<{ title: string }>;
      expect(llvmStages.map((s) => s.title)).toEqual(["Lexer Stage"]);

      // Case-insensitive @Area matching normalizes to configured lowercase area key
      const caseAreaRes = runCli(["add", "Read draft @Research", "--json"], dir);
      expect(caseAreaRes.exitCode).toBe(0);
      const caseAreaNode = JSON.parse(caseAreaRes.stdout) as { area_key: string; privacy: string };
      expect(caseAreaNode.area_key).toBe("research");
      expect(caseAreaNode.privacy).toBe("private");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("command help works without a database or model", () => {
  const dir = mkdtempSync(join(tmpdir(), "slt-help-"));
  try {
    for (const command of ["add", "ask", "do", "ingest", "triage", "config"]) {
      const out = runCli([command, "--help"], dir);
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toContain(`slt ${command} `);
      expect(out.stdout).toContain("Example");
      if (["ask", "do", "ingest", "triage"].includes(command))
        expect(out.stdout).toContain("--profile <name>");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
