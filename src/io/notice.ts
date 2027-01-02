import * as processes from './process.js';

// ---------------------------------------------------------------------------
// io/notice — a desktop notification (Desktop Notice Adapter, sdd_io)
//
// The platform's notification program started detached through the process
// adapter: a Windows toast through PowerShell, osascript on macOS, notify-send
// on Linux. Fire-and-forget: a platform with no notification service shows
// nothing, and no text of the notice is ever read as a command (no shell; the
// Windows script is passed encoded, its text only inside escaped XML).
// ---------------------------------------------------------------------------

/** The app id Windows shows PowerShell's toasts under: registered on every Windows 10 and 11 install. */
const POWERSHELL_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

/**
 * Text escaped for an XML attribute or element. Every quote, the typographic single quotes PowerShell
 * also reads as quotes included, becomes an entity, so the escaped text holds no quote at all.
 */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/[\u2018\u2019\u201a\u201b]/g, (c) => `&#x${c.charCodeAt(0).toString(16)};`);
}

/** The toast XML: title and message, and with a link, opening it on click (protocol activation). */
export function toastXml(title: string, message: string, link?: string): string {
  const launch = link ? ` activationType="protocol" launch="${escapeXml(link)}"` : '';
  return `<toast${launch}><visual><binding template="ToastGeneric"><text>${escapeXml(title)}</text><text>${escapeXml(message)}</text></binding></visual></toast>`;
}

/** The PowerShell script showing the toast; the XML sits inside a single-quoted string and holds no quote. */
export function toastScript(title: string, message: string, link?: string): string {
  return [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$x.LoadXml('${toastXml(title, message, link)}')`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($x))`,
  ].join('\n');
}

/** The AppleScript run handler: its first argument is the title, its second the message. */
const MAC_HANDLER = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv)', 'end run'];

/** The program and arguments that show the notice on a platform; none where the platform has no notification service. */
export function noticeCommand(platform: string, title: string, message: string, link?: string): { command: string; args: string[] } | null {
  switch (platform) {
    case 'win32': {
      // Step 2: the script passed encoded (UTF-16LE base64), so nothing in it is parsed from the command line.
      const encoded = Buffer.from(toastScript(title, message, link), 'utf16le').toString('base64');
      return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded] };
    }
    case 'darwin':
      // Step 5.
      return { command: 'osascript', args: [...MAC_HANDLER.flatMap((line) => ['-e', line]), title, message] };
    case 'linux':
      return { command: 'notify-send', args: [title, message] };
    default:
      return null;
  }
}

/** Show a desktop notification, without waiting for it; a link opens on click where the platform supports it. */
export function notify(title: string, message: string, link?: string): void {
  // Step 1.
  const cmd = noticeCommand(process.platform, title, message, link);
  // Steps 3, 6, 8: started detached.
  if (cmd) processes.start(cmd.command, cmd.args);
  // Step 9: fire-and-forget.
}
