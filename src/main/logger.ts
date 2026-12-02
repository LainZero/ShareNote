// Local log file (%APPDATA%\ShareNote\logs\app.log). Never sent anywhere.
import * as fs from 'node:fs';
import * as path from 'node:path';

let file = '';

export function initLog(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'app.log');
  try {
    if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, `${file}.1`);
  } catch {
    /* no log yet */
  }
}

export function log(level: 'info' | 'warn' | 'error', msg: string, extra?: unknown) {
  const line = `${new Date().toISOString()} [${level}] ${msg}${extra !== undefined ? ' ' + safe(extra) : ''}\n`;
  if (level === 'error') console.error(line.trim());
  if (!file) return;
  try {
    fs.appendFileSync(file, line);
  } catch {
    /* ignore */
  }
}

function safe(v: unknown) {
  try {
    if (v instanceof Error) return JSON.stringify({ message: v.message, code: (v as NodeJS.ErrnoException).code, stack: v.stack });
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
