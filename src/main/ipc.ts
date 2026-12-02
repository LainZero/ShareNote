// IPC handlers. Every argument is validated with zod; every result is wrapped as
// IpcResult so errors reach the UI with kind / message / code / path / hint.
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { API_SHAPE, type AppInfo, type ImportedAsset } from '../shared/api';
import type { BackupSettings, IpcResult, NotebookInfo, Page } from '../shared/types';
import { AppError, classify } from './core/errors';
import type { NotebookService } from './core/service';
import { safeFolderName } from './core/service';
import type { SearchIndex } from './core/search';
import type { BackupService } from './core/backup';
import { atomicWrite, toJson } from './core/atomic';
import { pageToHtml } from './core/exportHtml';
import type { Fsx } from './core/fsx';
import { log } from './logger';
import { zAbsPath, zAssetId, zBackupSettings, zId, zName, zPage, zSearch, zSectionPatch, zTagDefs, zTitle } from './schemas';

export interface IpcDeps {
  service: NotebookService;
  search: SearchIndex;
  backup: BackupService;
  localFs: Fsx;
  fs: Fsx;
  getWindow: () => BrowserWindow | null;
  isAllowedSender: (url: string) => boolean;
  onFlushDone: () => void;
  runBackup: (nbId: string) => Promise<import('../shared/types').BackupResult>;
  journalDir: string;
  logDir: string;
  applyTheme: (t: 'system' | 'light' | 'dark') => void;
  themeInfo: () => import('../shared/api').ThemeInfo;
  applyTray: (on: boolean) => void;
  appSettings: import('./core/settings').AppSettingsStore;
  info: Omit<AppInfo, 'journalDir' | 'userDataDir' | 'settingsFile'> & { userDataDir: string };
}

const MAX_IMPORT = 200 * 1024 * 1024;
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'];
const RISKY_EXT = /\.(exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|msi|msp|scr|pif|lnk|hta|cpl|jar|reg|dll|sys|url|application|appref-ms)$/i;

export function registerIpc(d: IpcDeps) {
  const registered = new Set<string>();

  function handle<A extends z.ZodTypeAny[]>(channel: string, schemas: [...A], fn: (...args: { [K in keyof A]: z.infer<A[K]> }) => Promise<unknown> | unknown) {
    registered.add(channel);
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...raw: unknown[]): Promise<IpcResult<unknown>> => {
      if (!d.isAllowedSender(event.senderFrame?.url ?? '')) {
        log('warn', 'IPC from unexpected sender rejected', { channel, url: event.senderFrame?.url });
        return { ok: false, error: { kind: 'invalid', message: '不正な送信元です' } };
      }
      if (raw.length > schemas.length) return { ok: false, error: { kind: 'invalid', message: `引数が多すぎます (${channel})` } };
      const args: unknown[] = [];
      for (let i = 0; i < schemas.length; i++) {
        const r = schemas[i].safeParse(raw[i]);
        if (!r.success) {
          log('warn', 'IPC validation failed', { channel, issue: r.error.issues[0] });
          return { ok: false, error: { kind: 'invalid', message: `入力値が不正です (${channel}): ${r.error.issues[0]?.path.join('.')} ${r.error.issues[0]?.message}` } };
        }
        args.push(r.data);
      }
      try {
        const data = await (fn as (...a: unknown[]) => unknown)(...args);
        return { ok: true, data: data === undefined ? null : data };
      } catch (e) {
        const ae = classify(e);
        log(ae.kind === 'readOnly' || ae.kind === 'invalid' ? 'warn' : 'error', `${channel} failed: ${ae.message}`, { code: ae.code, path: ae.filePath, err: e instanceof AppError ? undefined : e });
        return { ok: false, error: ae.toInfo() };
      }
    });
  }

  const s = d.service;
  const win = () => d.getWindow() ?? undefined;
  const nullable = <T extends z.ZodTypeAny>(t: T) => t.nullable();

  // ---------------- app
  handle('app:info', [], () => ({ ...d.info, journalDir: d.journalDir, settingsFile: d.appSettings.file }));
  handle('app:openJournalFolder', [], async () => {
    await fsp.mkdir(d.journalDir, { recursive: true });
    await shell.openPath(d.journalDir);
  });
  handle('app:openLogFolder', [], () => shell.openPath(d.logDir).then(() => undefined));
  handle('app:flushDone', [], () => d.onFlushDone());
  handle('app:getTheme', [], () => d.themeInfo());
  handle('app:setTheme', [z.enum(['system', 'light', 'dark'])], async (t) => {
    await d.appSettings.update((st) => void (st.theme = t));
    d.applyTheme(t);
    return d.themeInfo();
  });
  handle('app:getMinimizeToTray', [], () => d.appSettings.get().minimizeToTray);
  handle('app:setMinimizeToTray', [z.boolean()], async (on) => {
    await d.appSettings.update((st) => void (st.minimizeToTray = on));
    d.applyTray(on);
    return on;
  });

  // ---------------- notebooks
  handle('notebooks:list', [], () => s.list());
  handle('notebooks:pickFolder', [z.string().max(200)], async (title) => {
    const r = await dialog.showOpenDialog(win()!, { title, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  handle('notebooks:create', [zAbsPath, zName], (parent, name) => s.createNotebook(parent, name));
  handle('notebooks:open', [zAbsPath], (p) => s.openNotebook(p));
  handle('notebooks:close', [zId], (id) => s.closeNotebook(id, true));
  handle('notebooks:tree', [zId], (id) => s.getTree(id));
  handle('notebooks:refresh', [zId], (id) => s.refreshTree(id));
  handle('notebooks:rename', [zId, zName], (id, name) => s.renameNotebook(id, name));
  handle('notebooks:remove', [zId], async (id) => {
    const bs = s.workspace.get().backup[id];
    if (bs) await d.runBackup(id); // safety backup before deletion; aborts deletion on failure
    await s.deleteNotebook(id);
    await s.workspace.update((st) => void delete st.backup[id]);
  });
  handle('notebooks:reveal', [zId], async (id) => {
    const err = await shell.openPath(s.getRoot(id));
    if (err) throw new AppError('notFound', `フォルダーを開けません: ${err}`, 'EOPEN', s.getRoot(id));
  });
  handle('notebooks:setTags', [zId, zTagDefs], (id, defs) => s.setTagDefinitions(id, defs));
  handle('notebooks:retry', [zId], (id) => s.retryNow(id));
  handle('notebooks:sync', [zId], (id) => s.syncNow(id));

  // ---------------- sections
  handle('sections:create', [zId, zName], (nb, name) => s.createSection(nb, name));
  handle('sections:update', [zId, zId, zSectionPatch], (nb, sid, patch) => s.updateSection(nb, sid, patch));
  handle('sections:remove', [zId, zId], (nb, sid) => s.deleteSection(nb, sid));
  handle('sections:reorder', [zId, z.array(zId).max(1000)], (nb, order) => s.reorderSections(nb, order));

  // ---------------- pages
  handle('pages:create', [zId, zId, zTitle, nullable(zId), nullable(zId)], (nb, sid, title, parent, after) => s.createPage(nb, sid, title, parent, after ?? undefined));
  handle('pages:get', [zId, zId, zId], (nb, sid, pid) => s.getPage(nb, sid, pid));
  handle('pages:save', [zId, zId, zPage, z.number().int().min(0)], (nb, sid, page, base) => s.savePage(nb, sid, page as Page, base));
  handle('pages:rename', [zId, zId, zId, zTitle], (nb, sid, pid, t) => s.renamePage(nb, sid, pid, t));
  handle('pages:remove', [zId, zId, zId], (nb, sid, pid) => s.deletePage(nb, sid, pid));
  handle('pages:duplicate', [zId, zId, zId], (nb, sid, pid) => s.duplicatePage(nb, sid, pid));
  handle('pages:move', [zId, zId, zId, zId, nullable(zId), z.number().int().min(0).max(100000)], (nb, from, pid, to, parent, i) => s.movePage(nb, from, pid, to, parent, i));
  handle('pages:acquire', [zId, zId, z.boolean()], (nb, pid, force) => s.acquirePage(nb, pid, force));
  handle('pages:release', [zId, zId], (nb, pid) => s.releasePage(nb, pid));
  handle('pages:poll', [zId, nullable(zId), nullable(zId)], (nb, sid, pid) => s.poll(nb, sid ?? undefined, pid ?? undefined));
  handle('pages:exportHtml', [zId, zPage], async (nb, page) => {
    const r = await dialog.showSaveDialog(win()!, { title: 'HTML としてエクスポート', defaultPath: `${safeFolderName(page.title || 'page')}.html`, filters: [{ name: 'HTML', extensions: ['html'] }] });
    if (r.canceled || !r.filePath) return null;
    const html = await pageToHtml(page as Page, (a) => s.readAsset(nb, a));
    await atomicWrite(d.localFs, r.filePath, html);
    return r.filePath;
  });
  handle('pages:saveCopyAs', [zId, zPage], async (nb, page) => {
    // recovery path when the notebook location cannot be written
    const r = await dialog.showOpenDialog(win()!, { title: 'ページのコピーを保存するフォルダーを選択', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const base = path.join(r.filePaths[0], `${safeFolderName(page.title || 'page')}_${page.id.slice(0, 8)}`);
    await atomicWrite(d.localFs, `${base}.json`, toJson(page));
    const html = await pageToHtml(page as Page, (a) => s.readAsset(nb, a)).catch(() => null);
    if (html) await atomicWrite(d.localFs, `${base}.html`, html);
    return `${base}.json`;
  });

  // ---------------- assets
  async function importFile(nb: string, filePath: string): Promise<ImportedAsset> {
    const st = await fsp.stat(filePath);
    if (!st.isFile()) throw new AppError('invalid', 'ファイルではありません', 'EINVAL', filePath);
    if (st.size > MAX_IMPORT) throw new AppError('invalid', `ファイルが大きすぎます（上限 ${MAX_IMPORT / 1024 / 1024}MB）`, 'E2BIG', filePath);
    const data = await fsp.readFile(filePath);
    const fileName = path.basename(filePath);
    const ext = path.extname(fileName).slice(1).toLowerCase();
    const assetId = await s.importAsset(nb, data, /^[a-z0-9]{1,10}$/.test(ext) ? ext : '');
    return { assetId, fileName, size: st.size, isImage: IMAGE_EXT.includes(ext) };
  }
  handle('assets:pickAndImport', [zId, z.enum(['image', 'file'])], async (nb, kind) => {
    const r = await dialog.showOpenDialog(win()!, {
      title: kind === 'image' ? '画像を挿入' : 'ファイルを添付',
      properties: ['openFile', 'multiSelections'],
      filters: kind === 'image' ? [{ name: '画像', extensions: IMAGE_EXT }] : [{ name: 'すべてのファイル', extensions: ['*'] }],
    });
    if (r.canceled) return [];
    const out: ImportedAsset[] = [];
    for (const f of r.filePaths) out.push(await importFile(nb, f));
    return out;
  });
  handle('assets:importData', [zId, z.instanceof(Uint8Array), z.string().min(1).max(260)], async (nb, data, fileName) => {
    if (data.byteLength > MAX_IMPORT) throw new AppError('invalid', 'ファイルが大きすぎます', 'E2BIG');
    const clean = path.basename(fileName).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
    const ext = path.extname(clean).slice(1).toLowerCase();
    const assetId = await s.importAsset(nb, Buffer.from(data), /^[a-z0-9]{1,10}$/.test(ext) ? ext : '');
    return { assetId, fileName: clean, size: data.byteLength, isImage: IMAGE_EXT.includes(ext) };
  });
  handle('assets:openAttachment', [zId, zAssetId, z.string().min(1).max(260)], async (nb, assetId, fileName) => {
    const clean = safeFolderName(path.basename(fileName)) || 'attachment';
    if (RISKY_EXT.test(clean)) {
      const r = await dialog.showMessageBox(win()!, {
        type: 'warning',
        buttons: ['開く', 'キャンセル'],
        defaultId: 1,
        cancelId: 1,
        title: '実行可能なファイル',
        message: `「${clean}」は実行可能な種類のファイルです。`,
        detail: '信頼できる作成者のファイルであることを確認してから開いてください。',
      });
      if (r.response !== 0) return;
    }
    const data = await s.readAsset(nb, assetId);
    const dir = path.join(os.tmpdir(), 'ShareNote-open', randomUUID().slice(0, 8));
    await fsp.mkdir(dir, { recursive: true });
    const p = path.join(dir, clean);
    await fsp.writeFile(p, data);
    const err = await shell.openPath(p);
    if (err) throw new AppError('unknown', `ファイルを開けませんでした: ${err}`, 'EOPEN', p);
  });

  // ---------------- search
  handle('search:query', [zSearch], (q) =>
    d.search.search(q, {
      notebookName: (id) => s.list().find((n) => n.id === id)?.name ?? '',
      sectionName: (nb, sid) => {
        try {
          return s.getTree(nb).sections.find((x) => x.id === sid)?.name ?? '';
        } catch {
          return '';
        }
      },
    }),
  );

  // ---------------- backup
  handle('backup:getSettings', [zId], (nb) => s.workspace.get().backup[nb] ?? null);
  handle('backup:setSettings', [zId, zBackupSettings], (nb, bs) => s.workspace.update((st) => void (st.backup[nb] = bs as BackupSettings)));
  handle('backup:pickDir', [], async () => {
    const r = await dialog.showOpenDialog(win()!, { title: 'バックアップ先フォルダー', properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  handle('backup:run', [zId], (nb) => d.runBackup(nb));
  handle('backup:list', [zId], async (nb) => {
    const bs = s.workspace.get().backup[nb];
    if (!bs) return [];
    const tree = s.getTree(nb);
    return d.backup.list(bs.dir, tree.manifest.name);
  });
  handle('backup:pickArchive', [], async () => {
    const r = await dialog.showOpenDialog(win()!, { title: 'バックアップ / エクスポートファイルを選択', properties: ['openFile'], filters: [{ name: 'ShareNote アーカイブ', extensions: ['zip'] }] });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  handle('backup:restore', [zId, zAbsPath, z.enum(['new', 'replace']), nullable(zAbsPath)], async (nb, file, mode, parentDir): Promise<NotebookInfo> => {
    if (mode === 'new') {
      const parent = parentDir ?? path.dirname(s.getRoot(nb));
      const root = await d.backup.restoreAsNew(file, parent);
      return s.openNotebook(root);
    }
    const root = s.getRoot(nb);
    const others = await s.otherSessions(nb);
    if (others.length) throw new AppError('conflict', `他のユーザーが開いているため置き換えできません: ${others.map((o) => `${o.user}(${o.host})`).join(', ')}`, 'ELOCKED', root);
    await d.backup.verify(file);
    // safety backup of the current state first
    const bs = s.workspace.get().backup[nb];
    await d.backup.backup(root, bs ? { backupDir: bs.dir, keep: 0 } : { outFile: path.join(path.dirname(file), `before-restore_${Date.now()}.sharenote.zip`) });
    await s.closeNotebook(nb, false);
    try {
      await d.backup.restoreReplace(file, root, nb);
    } finally {
      await s.openNotebook(root).catch(() => undefined);
    }
    return s.list().find((n) => n.id === nb)!;
  });
  handle('backup:exportNotebook', [zId], async (nb) => {
    const tree = s.getTree(nb);
    const r = await dialog.showSaveDialog(win()!, { title: 'ノートブックをエクスポート', defaultPath: `${safeFolderName(tree.manifest.name)}.sharenote.zip`, filters: [{ name: 'ShareNote アーカイブ', extensions: ['zip'] }] });
    if (r.canceled || !r.filePath) return null;
    await s.flushAll();
    await d.backup.backup(s.getRoot(nb), { outFile: r.filePath });
    return r.filePath;
  });
  handle('backup:importNotebook', [zAbsPath, zAbsPath], async (file, parent) => {
    const m = await d.backup.readManifest(file);
    let root: string;
    try {
      root = await d.backup.restoreAsNew(file, parent, m.notebookName);
    } catch (e) {
      if (classify(e).code !== 'EEXIST') throw e;
      root = await d.backup.restoreAsNew(file, parent);
    }
    return s.openNotebook(root);
  });

  // ---------------- shell
  handle('shell:openExternal', [z.string().max(2000)], async (url) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new AppError('invalid', '不正な URL です', 'EINVAL');
    }
    if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) throw new AppError('invalid', 'この種類のリンクは開けません', 'EINVAL');
    const r = await dialog.showMessageBox(win()!, {
      type: 'question',
      buttons: ['ブラウザーで開く', 'キャンセル'],
      defaultId: 1,
      cancelId: 1,
      title: '外部リンク',
      message: '外部のリンクを既定のブラウザーで開きます（ShareNote 自体は外部と通信しません）。',
      detail: u.toString(),
    });
    if (r.response === 0) await shell.openExternal(u.toString());
  });

  // sanity: every API method has a handler
  for (const [ns, methods] of Object.entries(API_SHAPE)) {
    for (const m of methods) if (!registered.has(`${ns}:${m}`)) throw new Error(`IPC handler missing: ${ns}:${m}`);
  }
  void app;
}
