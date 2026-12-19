import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_INTAKE_YAML, loadIntakeSpec, parseIntakeYaml } from "../../src/config/intake.ts";
import { resolvePaths } from "../../src/config/paths.ts";

describe("config/intake & slt config intake CLI", () => {
  test("DEFAULT_INTAKE_YAML parses cleanly with all 4 archetypes", () => {
    const spec = parseIntakeYaml(DEFAULT_INTAKE_YAML);
    expect(spec.version).toBe(1);
    expect(spec.max_clarify_rounds).toBe(3);
    expect(spec.structure.single_event_as_checklist).toBe(true);
    expect(spec.structure.multi_task_mode).toBe("tree");
    expect(spec.structure.unrelated_tasks_mode).toBe("standalone");
    expect(Object.keys(spec.archetypes)).toEqual(["event", "deliverable", "plan", "chore"]);
    expect(spec.archetypes.event?.default_shape).toBe("single_card");
    expect(spec.archetypes.event?.slots.location_or_format?.required).toBe(false);
    expect(spec.archetypes.event?.slots.location_or_format?.ask_if_missing).toBe(false);
    expect(spec.archetypes.plan?.default_shape).toBe("tree");
    expect(spec.archetypes.chore?.default_area).toBe("life");
    expect(spec.archetypes.chore?.slots.area?.required).toBe(false);
    expect(spec.archetypes.chore?.slots.area?.ask_if_missing).toBe(false);
  });

  test("loadIntakeSpec honors SLATUI_INTAKE_SPEC override and rejects invalid YAML/schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-intake-"));
    try {
      const specPath = join(dir, "custom-intake.yaml");
      const paths = resolvePaths({
        HOME: dir,
        SLATUI_INTAKE_SPEC: specPath,
      });
      expect(paths.intakeSpecFile).toBe(specPath);

      const missing = loadIntakeSpec(undefined, { HOME: dir, SLATUI_INTAKE_SPEC: specPath });
      expect(missing.exists).toBe(false);
      expect(missing.spec.version).toBe(1);

      writeFileSync(
        specPath,
        `version: 1
max_clarify_rounds: 2
structure:
  single_event_as_checklist: true
  multi_task_mode: flat
  unrelated_tasks_mode: standalone
archetypes:
  event:
    label_zh: "会议"
    label_en: "Event"
    description: "Custom event"
    default_kind: meet
    default_shape: single_card
    slots:
      title:
        label_zh: "标题"
        label_en: "Title"
        required: true
        ask_if_missing: true
        allow_tbd: false
        ask_zh: "自定义标题问题？"
        ask_en: "Custom title?"
`,
        "utf8",
      );
      const custom = loadIntakeSpec(specPath);
      expect(custom.exists).toBe(true);
      expect(custom.spec.max_clarify_rounds).toBe(2);
      expect(custom.spec.structure.multi_task_mode).toBe("flat");
      expect(custom.spec.archetypes.event?.slots.title?.ask_zh).toBe("自定义标题问题？");

      expect(() => parseIntakeYaml("version: 2\narchetypes: {}", "bad.yaml")).toThrow(
        /Invalid intake spec/,
      );
      expect(() => parseIntakeYaml("version: [\nbroken", "syntax.yaml")).toThrow(
        /Failed to parse YAML/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("slt config intake init, show, and path work offline with isolated env", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-intake-cli-"));
    const specPath = join(dir, "intake.yaml");
    const env = {
      ...process.env,
      SLATUI_CONFIG: join(dir, "config.toml"),
      SLATUI_DATA_DIR: dir,
      SLATUI_INTAKE_SPEC: specPath,
    };

    try {
      const pathRes = Bun.spawnSync(
        [process.execPath, "run", "src/cli/index.ts", "config", "intake", "path"],
        { env },
      );
      expect(pathRes.exitCode).toBe(0);
      expect(pathRes.stdout.toString().trim()).toBe(specPath);

      const showDefault = Bun.spawnSync(
        [process.execPath, "run", "src/cli/index.ts", "config", "intake", "show"],
        { env },
      );
      expect(showDefault.exitCode).toBe(0);
      expect(showDefault.stdout.toString()).toContain("(defaults)");

      const initRes = Bun.spawnSync(
        [process.execPath, "run", "src/cli/index.ts", "config", "intake", "init"],
        { env },
      );
      expect(initRes.exitCode).toBe(0);
      expect(existsSync(specPath)).toBe(true);
      expect(readFileSync(specPath, "utf8")).toContain("max_clarify_rounds: 3");

      const showLoaded = Bun.spawnSync(
        [process.execPath, "run", "src/cli/index.ts", "config", "intake", "show"],
        { env },
      );
      expect(showLoaded.exitCode).toBe(0);
      expect(showLoaded.stdout.toString()).toContain("(loaded)");
      expect(showLoaded.stdout.toString()).toContain("event (single_card, kind=meet)");

      const cfgPath = Bun.spawnSync(
        [process.execPath, "run", "src/cli/index.ts", "config", "path"],
        { env },
      );
      expect(cfgPath.stdout.toString()).toContain(`intake_spec: ${specPath}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
