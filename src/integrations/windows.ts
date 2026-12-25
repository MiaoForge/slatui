import { join } from "node:path";

export function powershell(script: string): string[] {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  return [
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n" +
      script +
      "\nif ($LASTEXITCODE) { exit $LASTEXITCODE }",
  ];
}

// Keep task content out of PowerShell source and XML markup.
export const toastScript = `
$manager = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
$null = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]
$xml = $manager::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$text = $xml.GetElementsByTagName('text')
$null = $text.Item(0).AppendChild($xml.CreateTextNode($env:SLT_TITLE))
$null = $text.Item(1).AppendChild($xml.CreateTextNode($env:SLT_BODY))
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$manager::CreateToastNotifier('slatui').Show($toast)
`;
