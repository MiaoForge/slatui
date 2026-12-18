export interface DesktopTemplateFile {
  filename: string;
  kind: "systemd" | "waybar" | "hyprland";
  content: string;
}

function escapeSystemdArg(value: string): string {
  return value.includes(" ") ? `"${value.replace(/"/g, '\\"')}"` : value;
}

/**
 * Statically inlined Linux/Hyprland desktop integration templates so both
 * `bun run` and `bun build --compile` work with zero external asset files.
 */
export function buildDesktopTemplates(sltBinPath: string): DesktopTemplateFile[] {
  const execBin = escapeSystemdArg(sltBinPath);

  return [
    {
      filename: "slatui-notify.service",
      kind: "systemd",
      content: `[Unit]
Description=slatui deadline and meeting notifications

[Service]
Type=oneshot
ExecStart=${execBin} notify
`,
    },
    {
      filename: "slatui-notify.timer",
      kind: "systemd",
      content: `[Unit]
Description=Run slatui notifications every minute

[Timer]
OnBootSec=1m
OnUnitActiveSec=1m
AccuracySec=10s
Unit=slatui-notify.service

[Install]
WantedBy=timers.target
`,
    },
    {
      filename: "slatui-sync.service",
      kind: "systemd",
      content: `[Unit]
Description=Sync ccf-ddl and custom conferences for slatui
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${execBin} sync --notify
`,
    },
    {
      filename: "slatui-sync.timer",
      kind: "systemd",
      content: `[Unit]
Description=Daily slatui conference sync

[Timer]
OnBootSec=5m
OnCalendar=daily
Persistent=true
Unit=slatui-sync.service

[Install]
WantedBy=timers.target
`,
    },
    {
      filename: "waybar-slatui.jsonc",
      kind: "waybar",
      content: `// Add "custom/slatui" to your Waybar modules-left / modules-center / modules-right.
{
  "custom/slatui": {
    "exec": ${JSON.stringify(`${execBin} waybar`)},
    "return-type": "json",
    "interval": 60,
    "tooltip": true,
    "on-click": "hyprctl dispatch togglespecialworkspace slatui"
  }
}

/* Suggested Waybar style.css snippets:
#custom-slatui.critical { color: #f38ba8; font-weight: bold; }
#custom-slatui.warning  { color: #f9e2af; }
#custom-slatui.normal   { color: #cdd6f4; }
#custom-slatui.idle     { color: #a6e3a1; }
*/
`,
    },
    {
      filename: "hyprland-slatui.conf",
      kind: "hyprland",
      content: `# slatui Hyprland scratchpad & translucent glass terminal rules
# Adjust the terminal launcher if you use kitty/alacritty instead of ghostty.

$slatui_cmd = ghostty --title=slatui -e ${execBin}

windowrule = float, title:^(slatui)$
windowrule = center, title:^(slatui)$
windowrule = size 82% 80%, title:^(slatui)$
windowrule = workspace special:slatui silent, title:^(slatui)$

bind = SUPER, S, togglespecialworkspace, slatui
exec-once = [workspace special:slatui silent] $slatui_cmd
`,
    },
  ];
}
