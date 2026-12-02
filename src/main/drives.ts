// Detects which drive letters are network drives (Win32_LogicalDisk.DriveType = 4),
// so the UI can show "network" vs "local". Runs a local PowerShell query once.
import { execFile } from 'node:child_process';

const network = new Map<string, string>(); // 'Z:' -> '\\\\server\\share'

export function loadDrives(): Promise<void> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType,ProviderName | ConvertTo-Json -Compress'],
      { timeout: 15000, windowsHide: true },
      (err, stdout) => {
        if (!err) {
          try {
            const v = JSON.parse(stdout);
            for (const d of Array.isArray(v) ? v : [v]) if (d.DriveType === 4) network.set(String(d.DeviceID).toUpperCase(), d.ProviderName ?? '');
          } catch {
            /* ignore */
          }
        }
        resolve();
      },
    );
  });
}

export function isNetworkPath(p: string): boolean {
  if (/^\\\\/.test(p)) return true;
  const m = /^([a-zA-Z]:)/.exec(p);
  return !!m && network.has(m[1].toUpperCase());
}

export function uncOf(p: string): string | null {
  const m = /^([a-zA-Z]:)(.*)$/.exec(p);
  if (!m) return null;
  const r = network.get(m[1].toUpperCase());
  return r ? r + m[2] : null;
}
