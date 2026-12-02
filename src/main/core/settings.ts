// Locally stored settings, in two files:
//
//  - AppSettingsStore  : application preferences that do not depend on any notebook
//                        (theme, minimize-to-tray). `settings.json` next to ShareNote.exe
//                        (portable build: next to the portable exe). If that folder is not
//                        writable (e.g. installed under Program Files) it falls back to
//                        %APPDATA%\ShareNote\settings.json.
//  - WorkspaceStore    : per-user state about notebooks (list of opened notebooks, backup
//                        settings per notebook). %APPDATA%\ShareNote\workspace.json.
//
// Before v0.1 both lived in %APPDATA%\ShareNote\settings.json; it is migrated on first start.
import * as path from 'node:path';
import type { BackupSettings } from '../../shared/types';
import type { Fsx } from './fsx';
import { atomicWrite, mkdirParent, readJson, toJson } from './atomic';
import { classify } from './errors';

export interface KnownNotebook {
  id: string;
  name: string;
  path: string;
}

export type ThemeSetting = 'system' | 'light' | 'dark';

// ------------------------------------------------------------------ app settings

export interface AppSettings {
  /** 'system' follows the Windows light/dark setting */
  theme: ThemeSetting;
  /** minimizing the window hides it into the notification area (system tray) */
  minimizeToTray: boolean;
}

export const APP_SETTINGS_FILE = 'settings.json';
export const defaultAppSettings = (): AppSettings => ({ theme: 'system', minimizeToTray: true });

export function normalizeAppSettings(v: Partial<AppSettings> | null | undefined): AppSettings {
  const d = defaultAppSettings();
  if (!v || typeof v !== 'object') return d;
  return {
    theme: v.theme === 'light' || v.theme === 'dark' || v.theme === 'system' ? v.theme : d.theme,
    minimizeToTray: typeof v.minimizeToTray === 'boolean' ? v.minimizeToTray : d.minimizeToTray,
  };
}

const PERMISSION = new Set(['EACCES', 'EPERM', 'EROFS']);
const isPermission = (e: unknown) => {
  const code = (e as NodeJS.ErrnoException)?.code ?? classify(e).code;
  return !!code && PERMISSION.has(code);
};

export class AppSettingsStore {
  private data = defaultAppSettings();
  private chain: Promise<void> = Promise.resolve();
  private current: string;
  private log: (msg: string, extra?: unknown) => void;

  /**
   * @param appDir      preferred folder (the exe's folder)
   * @param fallbackDir used when appDir is not writable
   */
  constructor(
    private fs: Fsx,
    private appDir: string,
    private fallbackDir: string,
    log?: (msg: string, extra?: unknown) => void,
  ) {
    this.current = path.join(appDir, APP_SETTINGS_FILE);
    this.log = log ?? (() => undefined);
  }

  /** the file currently in use */
  get file() {
    return this.current;
  }
  get usingFallback() {
    return this.current !== path.join(this.appDir, APP_SETTINGS_FILE);
  }

  /** @param legacy values migrated from the pre-split %APPDATA% settings.json (used only if no settings.json exists yet) */
  async load(legacy?: Partial<AppSettings> | null): Promise<AppSettings> {
    const primary = path.join(this.appDir, APP_SETTINGS_FILE);
    const fallback = path.join(this.fallbackDir, APP_SETTINGS_FILE);
    if (await this.fs.exists(primary)) {
      this.current = primary;
      this.data = await this.readOrDefault(primary);
      // the exe folder may be read-only while an older fallback holds newer values
      if (!(await this.writable(primary)) && (await this.fs.exists(fallback))) {
        this.current = fallback;
        this.data = await this.readOrDefault(fallback);
      }
      return this.data;
    }
    // no file next to the exe yet: create it (from the fallback / legacy values if any)
    const seed = (await this.fs.exists(fallback)) ? await this.readOrDefault(fallback) : normalizeAppSettings(legacy);
    this.data = seed;
    try {
      await atomicWrite(this.fs, primary, toJson(this.data));
      this.current = primary;
    } catch (e) {
      this.log('app settings: exe folder not writable, using fallback', { primary, err: classify(e).code });
      this.current = fallback;
      await atomicWrite(this.fs, fallback, toJson(this.data), { ensureDir: mkdirParent(this.fs, fallback) }).catch(() => undefined);
    }
    return this.data;
  }

  get(): AppSettings {
    return this.data;
  }

  update(fn: (s: AppSettings) => void): Promise<void> {
    fn(this.data);
    const snapshot = toJson(this.data);
    this.chain = this.chain
      .then(async () => {
        try {
          await atomicWrite(this.fs, this.current, snapshot, { ensureDir: mkdirParent(this.fs, this.current) });
        } catch (e) {
          if (this.usingFallback || !isPermission(e)) throw e;
          this.log('app settings: cannot write next to the exe, switching to fallback', { file: this.current, err: classify(e).code });
          this.current = path.join(this.fallbackDir, APP_SETTINGS_FILE);
          await atomicWrite(this.fs, this.current, snapshot, { ensureDir: mkdirParent(this.fs, this.current) });
        }
      })
      .catch((e) => this.log('app settings: save failed', { file: this.current, err: classify(e).code }));
    return this.chain;
  }

  private async readOrDefault(p: string): Promise<AppSettings> {
    try {
      return normalizeAppSettings(await readJson<Partial<AppSettings>>(this.fs, p));
    } catch (e) {
      // a hand-edited file with a syntax error: use defaults, keep the file until the next change
      this.log('app settings: unreadable, using defaults', { file: p, err: classify(e).code });
      return defaultAppSettings();
    }
  }

  private async writable(p: string): Promise<boolean> {
    const probe = `${p}.probe-${process.pid}`;
    try {
      await this.fs.writeFileSync(probe, Buffer.from('x'));
      await this.fs.unlink(probe).catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  }
}

// ------------------------------------------------------------------ workspace (notebooks)

export interface Workspace {
  notebooks: KnownNotebook[];
  backup: Record<string, BackupSettings>;
  lastBackupAt: Record<string, string>;
}

export const WORKSPACE_FILE = 'workspace.json';
const LEGACY_FILE = 'settings.json';

export class WorkspaceStore {
  private data: Workspace = { notebooks: [], backup: {}, lastBackupAt: {} };
  private chain: Promise<void> = Promise.resolve();
  /** app preferences found in the legacy combined file (handed to AppSettingsStore once) */
  legacyApp: Partial<AppSettings> | null = null;
  constructor(private fs: Fsx, private dir: string) {}

  get file() {
    return path.join(this.dir, WORKSPACE_FILE);
  }

  async load(): Promise<Workspace> {
    let v: Partial<Workspace> | null = null;
    try {
      v = await readJson<Partial<Workspace>>(this.fs, this.file);
    } catch {
      v = await this.migrateLegacy();
    }
    if (v) this.data = { notebooks: Array.isArray(v.notebooks) ? v.notebooks : [], backup: v.backup ?? {}, lastBackupAt: v.lastBackupAt ?? {} };
    return this.data;
  }

  /** %APPDATA%\ShareNote\settings.json (old combined format) -> workspace.json + app prefs */
  private async migrateLegacy(): Promise<Partial<Workspace> | null> {
    const legacy = path.join(this.dir, LEGACY_FILE);
    let old: (Partial<Workspace> & Partial<AppSettings>) | null = null;
    try {
      old = await readJson(this.fs, legacy);
    } catch {
      return null; // first run
    }
    if (!old || !('notebooks' in old)) return null; // already the new app-settings format (fallback file)
    this.legacyApp = { theme: old.theme, minimizeToTray: old.minimizeToTray };
    const ws: Workspace = { notebooks: old.notebooks ?? [], backup: old.backup ?? {}, lastBackupAt: old.lastBackupAt ?? {} };
    try {
      await atomicWrite(this.fs, this.file, toJson(ws), { ensureDir: mkdirParent(this.fs, this.file) });
      await this.fs.rename(legacy, `${legacy}.migrated`);
    } catch {
      /* keep the legacy file; migration is retried next start */
    }
    return ws;
  }

  get(): Workspace {
    return this.data;
  }

  update(fn: (s: Workspace) => void): Promise<void> {
    fn(this.data);
    const snapshot = toJson(this.data);
    this.chain = this.chain.then(() => atomicWrite(this.fs, this.file, snapshot, { ensureDir: mkdirParent(this.fs, this.file) })).catch(() => undefined);
    return this.chain;
  }
}
