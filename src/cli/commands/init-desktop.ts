import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolvePaths } from "../../config/paths.ts";
import { buildDesktopTemplates } from "../../integrations/templates.ts";

function defaultBinaryPath(): string {
  if (process.platform === "win32") return "/usr/local/bin/slt";
  const execBase = process.execPath.split("/").pop() ?? "";
  if (execBase === "slt") {
    return process.execPath;
  }
  return join(process.env.HOME || "~", ".local", "bin", "slt");
}

function writeTemplateFile(
  targetPath: string,
  content: string,
  force: boolean,
): "written" | "skipped" {
  if (existsSync(targetPath) && !force) {
    return "skipped";
  }
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, content, "utf8");
  return "written";
}

export function runInitDesktopCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      dir: { type: "string" },
      bin: { type: "string" },
      "install-systemd": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      print: { type: "boolean", default: false },
    },
  });

  const paths = resolvePaths();
  // Templates always run on Linux, including when exported from Windows.
  const bin = values.bin?.trim();
  const sltBinPath = bin && posix.isAbsolute(bin) ? bin : resolve(bin || defaultBinaryPath());
  const templates = buildDesktopTemplates(sltBinPath);

  if (values.print) {
    for (const tpl of templates) {
      console.log(`=== ${tpl.filename} ===`);
      process.stdout.write(tpl.content);
      if (!tpl.content.endsWith("\n")) {
        console.log();
      }
      console.log();
    }
    return;
  }

  const outDir = resolve(values.dir?.trim() || join(paths.configDir, "desktop"));
  mkdirSync(outDir, { recursive: true });

  const written: string[] = [];
  const skipped: string[] = [];

  for (const tpl of templates) {
    const dest = join(outDir, tpl.filename);
    const status = writeTemplateFile(dest, tpl.content, values.force);
    if (status === "written") {
      written.push(dest);
    } else {
      skipped.push(dest);
    }
  }

  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const systemdDir = join(xdgConfigHome, "systemd", "user");
  if (values["install-systemd"]) {
    mkdirSync(systemdDir, { recursive: true });
    for (const tpl of templates) {
      if (tpl.kind !== "systemd") continue;
      const dest = join(systemdDir, tpl.filename);
      const status = writeTemplateFile(dest, tpl.content, values.force);
      if (status === "written") {
        written.push(dest);
      } else {
        skipped.push(dest);
      }
    }
  }

  console.log(`Desktop templates generated (bin: ${sltBinPath})`);
  for (const file of written) {
    console.log(`  wrote:   ${file}`);
  }
  for (const file of skipped) {
    console.log(`  skipped: ${file} (exists; pass --force to overwrite)`);
  }

  if (values["install-systemd"]) {
    console.log("\nEnable systemd user timers with:");
    console.log("  systemctl --user daemon-reload");
    console.log("  systemctl --user enable --now slatui-notify.timer slatui-sync.timer");
  }
}
