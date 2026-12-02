import { describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createRealFs, type Fsx } from '../../src/main/core/fsx';
import { AppSettingsStore, WorkspaceStore } from '../../src/main/core/settings';
import { tmpDir } from '../helpers';

const readJ = async (p: string) => JSON.parse(await fsp.readFile(p, 'utf8'));

/** real fs, but every write inside `denyDir` fails with EACCES (e.g. Program Files) */
function denyWrites(denyDir: string): Fsx {
  const real = createRealFs();
  const deny = (p: string) => {
    if (path.resolve(p).toLowerCase().startsWith(path.resolve(denyDir).toLowerCase() + path.sep)) throw Object.assign(new Error(`EACCES: ${p}`), { code: 'EACCES' });
  };
  return {
    ...real,
    writeFileSync: async (p, d, f) => (deny(p), real.writeFileSync(p, d, f)),
    rename: async (a, b) => (deny(b), real.rename(a, b)),
  };
}

describe('app settings (settings.json next to the exe)', () => {
  it('creates settings.json in the app folder with defaults and persists changes there', async () => {
    const appDir = await tmpDir('sn-app-');
    const ud = await tmpDir('sn-ud-');
    const s = new AppSettingsStore(createRealFs(), appDir, ud);
    await s.load();
    expect(s.file).toBe(path.join(appDir, 'settings.json'));
    expect(await readJ(s.file)).toEqual({ theme: 'system', minimizeToTray: true });
    await s.update((v) => ((v.theme = 'dark'), (v.minimizeToTray = false)));
    expect(await readJ(path.join(appDir, 'settings.json'))).toEqual({ theme: 'dark', minimizeToTray: false });
    expect(await fsp.readdir(ud)).toEqual([]); // nothing written to %APPDATA%

    const again = new AppSettingsStore(createRealFs(), appDir, ud);
    expect(await again.load()).toEqual({ theme: 'dark', minimizeToTray: false });
  });

  it('ignores invalid values and keeps a broken (hand-edited) file until the next change', async () => {
    const appDir = await tmpDir('sn-app-');
    await fsp.writeFile(path.join(appDir, 'settings.json'), '{"theme":"blue","minimizeToTray":"yes"}');
    expect(await new AppSettingsStore(createRealFs(), appDir, appDir).load()).toEqual({ theme: 'system', minimizeToTray: true });
    await fsp.writeFile(path.join(appDir, 'settings.json'), '{ broken');
    const s = new AppSettingsStore(createRealFs(), appDir, appDir);
    expect(await s.load()).toEqual({ theme: 'system', minimizeToTray: true });
    expect(await fsp.readFile(path.join(appDir, 'settings.json'), 'utf8')).toBe('{ broken');
  });

  it('falls back to %APPDATA% when the app folder is not writable', async () => {
    const appDir = await tmpDir('sn-app-');
    const ud = await tmpDir('sn-ud-');
    const s = new AppSettingsStore(denyWrites(appDir), appDir, ud);
    await s.load();
    expect(s.file).toBe(path.join(ud, 'settings.json'));
    await s.update((v) => void (v.theme = 'light'));
    expect(await readJ(path.join(ud, 'settings.json'))).toMatchObject({ theme: 'light' });
    expect(await fsp.readdir(appDir)).toEqual([]);
  });

  it('switches to the fallback when an existing settings.json becomes read-only', async () => {
    const appDir = await tmpDir('sn-app-');
    const ud = await tmpDir('sn-ud-');
    await fsp.writeFile(path.join(appDir, 'settings.json'), '{"theme":"dark","minimizeToTray":true}');
    const s = new AppSettingsStore(denyWrites(appDir), appDir, ud);
    expect(await s.load()).toMatchObject({ theme: 'dark' }); // still read from the exe folder
    await s.update((v) => void (v.minimizeToTray = false));
    expect(await readJ(path.join(ud, 'settings.json'))).toEqual({ theme: 'dark', minimizeToTray: false });
  });
});

describe('workspace + migration from the old combined %APPDATA% settings.json', () => {
  it('splits the old file into workspace.json and app settings', async () => {
    const appDir = await tmpDir('sn-app-');
    const ud = await tmpDir('sn-ud-');
    const old = { notebooks: [{ id: 'a', name: 'n', path: 'C:\\x' }], backup: { a: { dir: 'D:\\b', keep: 3, autoIntervalMin: 0 } }, lastBackupAt: {}, theme: 'dark', minimizeToTray: false };
    await fsp.writeFile(path.join(ud, 'settings.json'), JSON.stringify(old));
    const fs = createRealFs();
    const ws = new WorkspaceStore(fs, ud);
    expect((await ws.load()).notebooks).toEqual(old.notebooks);
    expect(await readJ(path.join(ud, 'workspace.json'))).toEqual({ notebooks: old.notebooks, backup: old.backup, lastBackupAt: {} });
    expect(await fsp.readdir(ud)).toContain('settings.json.migrated');

    const app = new AppSettingsStore(fs, appDir, ud);
    expect(await app.load(ws.legacyApp)).toEqual({ theme: 'dark', minimizeToTray: false });
    expect(await readJ(path.join(appDir, 'settings.json'))).toEqual({ theme: 'dark', minimizeToTray: false });

    // second start: no re-migration, values come from the files
    const ws2 = new WorkspaceStore(fs, ud);
    expect((await ws2.load()).backup).toEqual(old.backup);
    expect(ws2.legacyApp).toBeNull();
  });
});
