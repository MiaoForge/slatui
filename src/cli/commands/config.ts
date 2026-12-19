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
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { DEFAULT_INTAKE_YAML, loadIntakeSpec, parseIntakeYaml } from "../../config/intake.ts";
import { loadConfig } from "../../config/loader.ts";
import { resolvePaths } from "../../config/paths.ts";
import { type AiProfileConfig, ConfigSchema } from "../../config/schema.ts";
import {
  AI_USE_TARGETS,
  type AiUseTarget,
  assertValidEnvVarName,
  DEFAULT_CONFIG_TOML_TEMPLATE,
  discoverLocalModels,
  getConfigValueByPath,
  readRawConfigObject,
  removeAiProfile,
  setConfigValueByPath,
  upsertAiProfile,
  useAiProfile,
  writeConfigObjectAtomic,
} from "../../config/writer.ts";
import { powershell } from "../../integrations/windows.ts";

const VALID_PROTOCOLS = new Set<AiProfileConfig["protocol"]>([
  "openai-compatible",
  "anthropic",
  "openai",
  "google",
]);

const VALID_TRUSTS = new Set<AiProfileConfig["trust"]>(["private", "cloud"]);

function parseProtocol(raw: string): AiProfileConfig["protocol"] {
  const lower = raw.trim().toLowerCase() as AiProfileConfig["protocol"];
  if (!VALID_PROTOCOLS.has(lower)) {
    throw new Error(
      `Invalid --protocol "${raw}". Expected openai-compatible | anthropic | openai | google.`,
    );
  }
  return lower;
}

function parseTrust(raw: string): AiProfileConfig["trust"] {
  const lower = raw.trim().toLowerCase() as AiProfileConfig["trust"];
  if (!VALID_TRUSTS.has(lower)) {
    throw new Error(`Invalid --trust "${raw}". Expected private | cloud.`);
  }
  return lower;
}

function formatValue(value: unknown): string {
  if (value === undefined) return "(unset)";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function runConfigShow(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      json: { type: "boolean", default: false },
    },
  });
  const { config, paths, exists } = loadConfig();
  if (values.json) {
    console.log(
      JSON.stringify(
        {
          config_file: paths.configFile,
          exists,
          config,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`config_file: ${paths.configFile} (${exists ? "loaded" : "defaults"})`);
  console.log(`general.default_area: ${config.general.default_area}`);
  console.log(`general.timezone: ${config.general.timezone}`);
  console.log(`ui.transparent: ${config.ui.transparent}`);
  console.log(`ui.default_board_group: ${config.ui.default_board_group}`);
  console.log(`keybindings.preset: ${config.keybindings.preset}`);
  console.log(`keybindings.command_palette: ${config.keybindings.command_palette}`);
  console.log(`waybar.areas: ${config.waybar.areas.join(", ")}`);
  console.log(`ai.default_privacy: ${config.ai.default_privacy}`);
  console.log(`ai.default_private_profile: ${config.ai.default_private_profile}`);
  console.log(`ai.default_cloud_profile: ${config.ai.default_cloud_profile}`);
  console.log(`ai.cli_write_mode: ${config.ai.cli_write_mode}`);
  console.log(`ai.timeout_ms: ${config.ai.timeout_ms}`);
  console.log(`ai.profiles: ${Object.keys(config.ai.profiles).join(", ") || "(none)"}`);
}

function runConfigPath(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      json: { type: "boolean", default: false },
    },
  });
  const paths = resolvePaths();
  if (values.json) {
    console.log(JSON.stringify(paths, null, 2));
    return;
  }
  console.log(`config_file: ${paths.configFile}`);
  console.log(`config_dir:  ${paths.configDir}`);
  console.log(`custom_conf: ${paths.customConferencesFile}`);
  console.log(`intake_spec: ${paths.intakeSpecFile}`);
  console.log(`data_dir:    ${paths.dataDir}`);
  console.log(`db_file:     ${paths.dbFile}`);
  console.log(`cache_dir:   ${paths.cacheDir}`);
}

function runConfigInit(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      force: { type: "boolean", default: false },
    },
  });
  const paths = resolvePaths();
  if (existsSync(paths.configFile) && !values.force) {
    throw new Error(
      `Config file already exists at ${paths.configFile}. Pass --force to overwrite.`,
    );
  }
  mkdirSync(dirname(paths.configFile), { recursive: true });
  writeFileSync(paths.configFile, DEFAULT_CONFIG_TOML_TEMPLATE, "utf8");
  console.log(`Initialized config template: ${paths.configFile}`);
}

function runConfigGet(argv: string[]): void {
  const keyPath = argv[0]?.trim();
  if (!keyPath || argv.length !== 1) {
    throw new Error("Usage: slt config get <key>");
  }
  const { config } = loadConfig();
  const value = getConfigValueByPath(config, keyPath);
  if (value === undefined) {
    throw new Error(`Config key not found: ${keyPath}`);
  }
  console.log(formatValue(value));
}

function runConfigSet(argv: string[]): void {
  const [keyPath, rawValue, ...extra] = argv;
  if (!keyPath || rawValue === undefined || extra.length > 0) {
    throw new Error("Usage: slt config set <key> <value>");
  }
  const paths = resolvePaths();
  const rawObj = readRawConfigObject(paths.configFile);
  const nextObj = setConfigValueByPath(rawObj, keyPath, rawValue);
  writeConfigObjectAtomic(paths.configFile, nextObj);
  console.log(`Updated ${keyPath} in ${paths.configFile}`);
}

async function runConfigEdit(): Promise<void> {
  const paths = resolvePaths();
  if (!existsSync(paths.configFile)) {
    mkdirSync(dirname(paths.configFile), { recursive: true });
    writeFileSync(paths.configFile, DEFAULT_CONFIG_TOML_TEMPLATE, "utf8");
  }

  const windows = process.platform === "win32";
  const editor =
    process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || (windows ? "notepad.exe" : "vi");
  const command = windows
    ? existsSync(editor) || editor === "notepad.exe"
      ? [editor, paths.configFile]
      : powershell(`& ${editor} $env:SLT_EDIT_FILE`)
    : ["sh", "-c", `${editor} "$1"`, "sh", paths.configFile];
  const proc = Bun.spawn(command, {
    env: { ...process.env, SLT_EDIT_FILE: paths.configFile },
    stdio: ["inherit", "inherit", "inherit"],
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`Editor exited with code ${exitCode}.`);
  }

  const rawText = readFileSync(paths.configFile, "utf8");
  const parsed = Bun.TOML.parse(rawText);
  ConfigSchema.parse(parsed);
  console.log(`Validated ${paths.configFile}`);
}

function runConfigAiList(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      json: { type: "boolean", default: false },
    },
  });
  const { config } = loadConfig();
  const entries = Object.entries(config.ai.profiles).map(([name, profile]) => {
    const tags: string[] = [];
    if (config.ai.default_private_profile === name) tags.push("default:private");
    if (config.ai.default_cloud_profile === name) tags.push("default:cloud");
    for (const [routeKey, routeProfile] of Object.entries(config.ai.routes)) {
      if (routeProfile === name) tags.push(`route:${routeKey}`);
    }
    const keySource = profile.api_key_env
      ? `env:${profile.api_key_env}`
      : profile.api_key_cmd
        ? "cmd"
        : "none";
    return {
      name,
      protocol: profile.protocol,
      trust: profile.trust,
      model: profile.model,
      base_url: profile.base_url ?? null,
      key_source: keySource,
      tags,
    };
  });

  if (values.json) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }

  if (entries.length === 0) {
    console.log("No AI profiles configured. Add one with `slt config ai add`.");
    return;
  }

  for (const item of entries) {
    const tagStr = item.tags.length > 0 ? ` [${item.tags.join(", ")}]` : "";
    const urlStr = item.base_url ? ` @ ${item.base_url}` : "";
    console.log(
      `${item.name} (${item.protocol} · ${item.trust}) model=${item.model}${urlStr} key=${item.key_source}${tagStr}`,
    );
  }
}

async function runConfigAiAdd(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      preset: { type: "string" },
      protocol: { type: "string" },
      trust: { type: "string" },
      "base-url": { type: "string" },
      model: { type: "string" },
      "api-key": { type: "string" },
      "api-key-env": { type: "string" },
      "api-key-cmd": { type: "string" },
      temperature: { type: "string" },
      "set-default": { type: "boolean", default: false },
      "no-probe": { type: "boolean", default: false },
    },
  });

  if (values["api-key"] !== undefined) {
    throw new Error(
      "Refusing to accept plaintext --api-key. Use --api-key-env <ENV_VAR> or --api-key-cmd <COMMAND> instead.",
    );
  }

  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let name = positionals[0]?.trim() ?? "";
  let protocolRaw = values.protocol;
  let trustRaw = values.trust;
  let baseUrl = values["base-url"]?.trim() || undefined;
  let model = values.model?.trim() || undefined;
  let apiKeyEnv = values["api-key-env"]?.trim() || undefined;
  let apiKeyCmd = values["api-key-cmd"]?.trim() || undefined;
  if (values.preset !== undefined) {
    if (values.preset !== "omp-kimi") throw new Error("Unknown AI preset. Available: omp-kimi");
    if (protocolRaw || trustRaw || baseUrl || model || apiKeyEnv || apiKeyCmd)
      throw new Error(
        "The omp-kimi preset fixes the cloud endpoint, trust, model and credential source.",
      );
    name ||= "omp-kimi";
    protocolRaw = "openai-compatible";
    trustRaw = "cloud";
    baseUrl = "https://api.kimi.com/coding/v1";
    model = "k3.2-flash";
    apiKeyCmd = "omp token kimi-code";
  }
  let temperature: number | undefined;
  let setDefault = values["set-default"];

  if (values.temperature !== undefined) {
    const parsedTemp = Number(values.temperature.trim());
    if (!Number.isFinite(parsedTemp)) {
      throw new Error(`Invalid --temperature "${values.temperature}".`);
    }
    temperature = parsedTemp;
  }

  if (apiKeyEnv) {
    assertValidEnvVarName(apiKeyEnv);
  }

  const needsWizard = !name || (!model && (!baseUrl || values["no-probe"]));
  if (needsWizard && isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      if (!name) {
        name = (await rl.question("Profile name (e.g. qwen-local): ")).trim();
      }
      if (!protocolRaw) {
        protocolRaw =
          (
            await rl.question(
              "Protocol [openai-compatible|anthropic|openai|google] (openai-compatible): ",
            )
          ).trim() || "openai-compatible";
      }
      if (!trustRaw) {
        trustRaw = (await rl.question("Trust [private|cloud] (private): ")).trim() || "private";
      }
      if (!baseUrl) {
        const entered = (await rl.question("Base URL (optional for cloud defaults): ")).trim();
        baseUrl = entered || undefined;
      }
      if (!model && baseUrl && !values["no-probe"]) {
        try {
          const discovered = await discoverLocalModels(baseUrl, parseProtocol(protocolRaw));
          if (discovered[0]) {
            model = discovered[0];
            process.stderr.write(`Discovered model: ${model}\n`);
          }
        } catch {
          // Fall through to prompt below.
        }
      }
      if (!model) {
        model = (await rl.question("Model ID: ")).trim();
      }
      if (!apiKeyEnv && !apiKeyCmd && parseTrust(trustRaw) === "cloud") {
        const enteredEnv = (
          await rl.question("API key env var name (e.g. MOONSHOT_API_KEY): ")
        ).trim();
        if (enteredEnv) {
          assertValidEnvVarName(enteredEnv);
          apiKeyEnv = enteredEnv;
        }
      }
      if (!setDefault) {
        const defAns = (await rl.question("Set as default for this trust level? [y/N]: "))
          .trim()
          .toLowerCase();
        setDefault = defAns === "y" || defAns === "yes";
      }
    } finally {
      rl.close();
    }
  }

  if (!name) {
    throw new Error(
      "Usage: slt config ai add <name> --protocol <p> --trust <private|cloud> [--base-url <url>] [--model <id>] [--api-key-env <VAR>] [--set-default]",
    );
  }

  const protocol = parseProtocol(protocolRaw ?? "openai-compatible");
  const trust = parseTrust(trustRaw ?? "private");

  if (!model && baseUrl && !values["no-probe"]) {
    const keyVal = apiKeyEnv ? process.env[apiKeyEnv]?.trim() : undefined;
    const discovered = await discoverLocalModels(baseUrl, protocol, { apiKey: keyVal });
    if (discovered.length === 0) {
      throw new Error(`No models returned by ${baseUrl}. Pass --model <id> explicitly.`);
    }
    model = discovered[0];
  }

  if (!model) {
    throw new Error("Missing --model <id> (or provide --base-url without --no-probe).");
  }

  const paths = resolvePaths();
  upsertAiProfile(
    paths.configFile,
    name,
    {
      protocol,
      trust,
      base_url: baseUrl,
      model,
      api_key_env: apiKeyEnv,
      api_key_cmd: apiKeyCmd,
      temperature,
    },
    { setDefault },
  );

  const defaultNote = setDefault ? ` (default:${trust})` : "";
  console.log(`Saved AI profile "${name}" [${protocol} · ${trust}] model=${model}${defaultNote}`);
}

function runConfigAiUse(argv: string[]): void {
  const [rawTarget, profileName, ...extra] = argv;
  if (!rawTarget || !profileName || extra.length > 0) {
    throw new Error(`Usage: slt config ai use <${AI_USE_TARGETS.join("|")}> <profile>`);
  }
  const target = rawTarget.trim().toLowerCase() as AiUseTarget;
  if (!AI_USE_TARGETS.includes(target)) {
    throw new Error(
      `Invalid target "${rawTarget}". Expected one of: ${AI_USE_TARGETS.join(", ")}.`,
    );
  }
  const paths = resolvePaths();
  // biome-ignore lint/correctness/useHookAtTopLevel: config helper, not a React hook
  useAiProfile(paths.configFile, target, profileName);
  console.log(`Set AI target "${target}" → "${profileName}"`);
}

function runConfigAiRm(argv: string[]): void {
  const [name, ...extra] = argv;
  if (!name || extra.length > 0) {
    throw new Error("Usage: slt config ai rm <profile>");
  }
  const paths = resolvePaths();
  const res = removeAiProfile(paths.configFile, name);
  console.log(`Removed AI profile "${name}".`);
  if (res.clearedRoutes.length > 0) {
    console.log(`Cleared routes: ${res.clearedRoutes.join(", ")}`);
  }
  for (const warning of res.warnings) {
    console.error(`warning: ${warning}`);
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmpFile, content, "utf8");
    renameSync(tmpFile, filePath);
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
}

async function runConfigIntakeCommand(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  const paths = resolvePaths();

  switch (sub) {
    case undefined:
    case "show": {
      const { values } = parseArgs({
        args: rest,
        allowPositionals: false,
        options: {
          json: { type: "boolean", default: false },
        },
      });
      const loaded = loadIntakeSpec(paths.intakeSpecFile);
      if (values.json) {
        console.log(
          JSON.stringify(
            { intake_spec: loaded.path, exists: loaded.exists, spec: loaded.spec },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`intake_spec: ${loaded.path} (${loaded.exists ? "loaded" : "defaults"})`);
      console.log(`version: ${loaded.spec.version}`);
      console.log(`max_clarify_rounds: ${loaded.spec.max_clarify_rounds}`);
      console.log(
        `structure.single_event_as_checklist: ${loaded.spec.structure.single_event_as_checklist}`,
      );
      console.log(`structure.multi_task_mode: ${loaded.spec.structure.multi_task_mode}`);
      console.log(`structure.unrelated_tasks_mode: ${loaded.spec.structure.unrelated_tasks_mode}`);
      console.log("archetypes:");
      for (const [key, arch] of Object.entries(loaded.spec.archetypes)) {
        const slotNames = Object.keys(arch.slots).join(", ");
        console.log(`  - ${key} (${arch.default_shape}, kind=${arch.default_kind}): ${slotNames}`);
      }
      return;
    }

    case "path": {
      console.log(paths.intakeSpecFile);
      return;
    }

    case "init": {
      const { values } = parseArgs({
        args: rest,
        allowPositionals: false,
        options: {
          force: { type: "boolean", default: false },
        },
      });
      if (existsSync(paths.intakeSpecFile) && !values.force) {
        throw new Error(
          `Intake spec already exists at ${paths.intakeSpecFile}. Pass --force to overwrite.`,
        );
      }
      writeFileAtomic(paths.intakeSpecFile, DEFAULT_INTAKE_YAML);
      console.log(`Initialized intake spec: ${paths.intakeSpecFile}`);
      return;
    }

    case "edit": {
      if (!existsSync(paths.intakeSpecFile)) {
        writeFileAtomic(paths.intakeSpecFile, DEFAULT_INTAKE_YAML);
      }
      const editor = process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || "vi";
      const proc = Bun.spawn(["sh", "-c", `${editor} "$1"`, "sh", paths.intakeSpecFile], {
        stdio: ["inherit", "inherit", "inherit"],
      });
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        throw new Error(`Editor exited with code ${exitCode}.`);
      }
      const rawText = readFileSync(paths.intakeSpecFile, "utf8");
      parseIntakeYaml(rawText, paths.intakeSpecFile);
      console.log(`Validated ${paths.intakeSpecFile}`);
      return;
    }

    default:
      throw new Error(
        `Unknown config intake subcommand "${sub}". Expected show | path | init | edit.`,
      );
  }
}

export async function runConfigCommand(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;

  if (!sub || sub === "show") {
    runConfigShow(rest);
    return;
  }

  switch (sub) {
    case "path":
      runConfigPath(rest);
      return;

    case "init":
      runConfigInit(rest);
      return;

    case "get":
      runConfigGet(rest);
      return;

    case "set":
      runConfigSet(rest);
      return;

    case "edit":
      await runConfigEdit();
      return;

    case "intake":
      await runConfigIntakeCommand(rest);
      return;

    case "ai": {
      const [aiSub, ...aiRest] = rest;
      switch (aiSub) {
        case undefined:
        case "list":
          runConfigAiList(aiRest);
          return;
        case "add":
          await runConfigAiAdd(aiRest);
          return;
        case "use":
          runConfigAiUse(aiRest);
          return;
        case "rm":
        case "remove":
          runConfigAiRm(aiRest);
          return;
        default:
          throw new Error(
            `Unknown config ai subcommand "${aiSub}". Expected list | add | use | rm.`,
          );
      }
    }

    default:
      throw new Error(
        `Unknown config subcommand "${sub}". Expected show | path | init | get | set | edit | intake | ai.`,
      );
  }
}
