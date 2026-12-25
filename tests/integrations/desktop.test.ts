import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultNotifySendDispatcher } from "../../src/integrations/notify.ts";
import { openExternalTarget } from "../../src/integrations/open.ts";
import { buildDesktopTemplates } from "../../src/integrations/templates.ts";

const CLI_PATH = resolve(import.meta.dir, "../../src/cli/index.ts");

function runCli(args: string[], dir: string) {
  const result = Bun.spawnSync([process.execPath, "run", CLI_PATH, ...args], {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(dir, "xdg-config"),
      SLATUI_DATA_DIR: join(dir, "data"),
      SLATUI_CONFIG: join(dir, "xdg-config", "slatui", "config.toml"),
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

describe("integrations/desktop & init-desktop", () => {
  test("injects binary path into all 6 inline templates", () => {
    const templates = buildDesktopTemplates("/opt/bin/slt");
    expect(templates.map((t) => t.filename)).toEqual([
      "slatui-notify.service",
      "slatui-notify.timer",
      "slatui-sync.service",
      "slatui-sync.timer",
      "waybar-slatui.jsonc",
      "hyprland-slatui.conf",
    ]);
    expect(templates[0]?.content).toContain("ExecStart=/opt/bin/slt notify");
    expect(templates[2]?.content).toContain("ExecStart=/opt/bin/slt sync --notify");
    expect(templates[4]?.content).toContain('"/opt/bin/slt waybar"');
    expect(templates[5]?.content).toContain("special:slatui");

    // Binary paths with spaces must remain valid JSON in waybar-slatui.jsonc and quoted in systemd/hyprland
    const spaced = buildDesktopTemplates("/opt/my tools/slt");
    expect(spaced[0]?.content).toContain('ExecStart="/opt/my tools/slt" notify');
    expect(spaced[5]?.content).toContain('ghostty --title=slatui -e "/opt/my tools/slt"');
    const jsonc = spaced[4]?.content ?? "";
    const jsonOnly = jsonc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const parsedWaybar = JSON.parse(jsonOnly) as { "custom/slatui": { exec: string } };
    expect(parsedWaybar["custom/slatui"].exec).toBe('"/opt/my tools/slt" waybar');
  });

  test("decouples --install-systemd directory from custom SLATUI_CONFIG", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-desktop-customcfg-"));
    try {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "run",
          CLI_PATH,
          "init-desktop",
          "--bin",
          "/opt/slt",
          "--install-systemd",
        ],
        {
          env: {
            ...process.env,
            XDG_CONFIG_HOME: join(dir, "xdg"),
            SLATUI_CONFIG: join(dir, "custom.toml"),
            SLATUI_DATA_DIR: join(dir, "data"),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(dir, "xdg", "systemd", "user", "slatui-notify.service"))).toBe(true);
      expect(existsSync(join(dir, "systemd", "user", "slatui-notify.service"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("respects XDG_CONFIG_HOME isolation and refuses overwrite without --force", () => {
    const dir = mkdtempSync(join(tmpdir(), "slatui-desktop-"));
    try {
      const desktopDir = join(dir, "xdg-config", "slatui", "desktop");
      const systemdDir = join(dir, "xdg-config", "systemd", "user");

      const first = runCli(
        ["init-desktop", "--bin", "/usr/local/bin/slt", "--install-systemd"],
        dir,
      );
      expect(first.exitCode).toBe(0);
      expect(existsSync(join(desktopDir, "hyprland-slatui.conf"))).toBe(true);
      expect(existsSync(join(systemdDir, "slatui-notify.timer"))).toBe(true);
      expect(first.stdout).toContain("systemctl --user enable --now");

      // Sentinel content must survive without --force
      const notifySvc = join(systemdDir, "slatui-notify.service");
      writeFileSync(notifySvc, "CUSTOM CONTENT\n", "utf8");
      const second = runCli(["init-desktop", "--bin", "/new/slt", "--install-systemd"], dir);
      expect(second.exitCode).toBe(0);
      expect(readFileSync(notifySvc, "utf8")).toBe("CUSTOM CONTENT\n");
      expect(second.stdout).toContain("skipped:");

      // --force overwrites with updated binary path
      const third = runCli(
        ["init-desktop", "--bin", "/new/slt", "--install-systemd", "--force"],
        dir,
      );
      expect(third.exitCode).toBe(0);
      expect(readFileSync(notifySvc, "utf8")).toContain("ExecStart=/new/slt notify");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.if(process.platform === "win32")(
  "Windows passes links and notification text as data and reports spawn failures",
  () => {
    const target = "https://example.org/?q=$test&other='quoted'";
    const title = "Research <a> & $b";
    const fail = () => {
      throw new Error("mock desktop unavailable");
    };
    const open = spyOn(Bun, "spawn").mockImplementation(fail);
    const notify = spyOn(Bun, "spawnSync").mockImplementation(fail);
    try {
      const failure = { ok: false, error: "mock desktop unavailable" };
      expect(openExternalTarget(target)).toEqual(failure);
      expect(
        defaultNotifySendDispatcher({
          target_type: "node_due",
          target_id: "1",
          trigger_window: "24h",
          urgency: "normal",
          summary: title,
          body: target,
          area_key: null,
        }),
      ).toEqual(failure);
      for (const mock of [open, notify]) {
        const [cmd, options] = mock.mock.calls[0] ?? [];
        expect(JSON.stringify(cmd)).toContain("powershell.exe");
        expect(JSON.stringify(cmd)).not.toContain(target);
        expect(JSON.stringify(cmd)).not.toContain(title);
        if (mock === open) {
          expect(options?.env?.SLT_TARGET).toBe(target);
        } else {
          expect(options?.env?.SLT_TITLE).toBe(title);
          expect(options?.env?.SLT_BODY).toBe(target);
        }
      }
    } finally {
      open.mockRestore();
      notify.mockRestore();
    }
  },
);
