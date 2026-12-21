// Electron main process entry.
import { app, BrowserWindow, dialog, Menu, nativeImage, nativeTheme, protocol, session, shell, Tray } from 'electron';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRealFs } from './core/fsx';
import { NotebookService } from './core/service';
import { SearchIndex } from './core/search';
import { BackupService } from './core/backup';
import { classify } from './core/errors';
import { mimeOf } from './core/exportHtml';
import { registerIpc } from './ipc';
import { AppSettingsStore } from './core/settings';
import { initLog, log } from './logger';
import { isNetworkPath, loadDrives } from './drives';
import type { BackupResult } from '../shared/types';

// ---- process-level setup (before ready)
if (process.env.SHARENOTE_USERDATA) app.setPath('userData', path.resolve(process.env.SHARENOTE_USERDATA));
const allowMulti = process.env.SHARENOTE_ALLOW_MULTI === '1';
if (!allowMulti && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

protocol.registerSchemesAsPrivileged([{ scheme: 'sn-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

// No telemetry / crash upload: crashReporter is never started, no autoUpdater is used.

const DEV_URL = process.env.SHARENOTE_DEV_URL; // optional vite dev server (development only)
const rendererIndex = path.join(__dirname, '..', 'renderer', 'index.html');
const rendererBase = pathToFileURL(path.join(__dirname, '..', 'renderer')).toString();

function isAllowedSender(url: string) {
  if (DEV_URL && url.startsWith(DEV_URL)) return true;
  return url.startsWith(rendererBase);
}

let mainWindow: BrowserWindow | null = null;
let quitting = false;
let flushResolve: (() => void) | null = null;

const userData = app.getPath('userData');
const logDir = path.join(userData, 'logs');
initLog(logDir);

const identity = { instanceId: randomUUID(), user: os.userInfo().username, host: os.hostname() };
const fs = createRealFs(15000);
const localFs = createRealFs(30000);
const service = new NotebookService({ fs, localFs, userDataDir: userData, identity, isNetworkPath });
const search = new SearchIndex(localFs, path.join(userData, 'index'));
const backup = new BackupService(fs, `${identity.user}@${identity.host}`, identity.instanceId.slice(0, 8));
const changedSinceBackup = new Set<string>();

// Application preferences live next to the exe (settings.json), independent of notebooks.
//  - portable build: the exe the user started (electron-builder extracts to a temp folder,
//    PORTABLE_EXECUTABLE_DIR points at the original location)
//  - installed build: the install folder
//  - development (`electron .`): the userData folder, since the exe is node_modules' electron.exe
function appSettingsDir() {
  if (process.env.SHARENOTE_SETTINGS_DIR) return path.resolve(process.env.SHARENOTE_SETTINGS_DIR);
  if (process.env.PORTABLE_EXECUTABLE_DIR) return process.env.PORTABLE_EXECUTABLE_DIR;
  if (app.isPackaged) return path.dirname(process.execPath);
  return userData;
}
const appSettings = new AppSettingsStore(localFs, appSettingsDir(), userData, (msg, extra) => log('warn', msg, extra));

function send(channel: string, payload: unknown) {
  mainWindow?.webContents.send(`evt:${channel}`, payload);
}

service.on('notebookState', (info) => send('notebook-state', info));
service.on('treeChanged', (id) => {
  changedSinceBackup.add(id);
  send('tree-changed', id);
});
service.on('saveStatus', (e) => send('save-status', e));
service.on('recovery', (n) => send('recovery', n));
service.on('pageWritten', (nb, sid, page) => {
  changedSinceBackup.add(nb);
  search.upsert(nb, sid, page);
});
service.on('pagesRemoved', (nb, ids) => search.remove(nb, ids));
service.on('notebookClosed', (nb) => {
  search.dropNotebook(nb);
  send('notebooks-changed', null);
});
service.on('notebookLoaded', (nb) => {
  send('notebooks-changed', null);
  void indexNotebook(nb);
});

async function indexNotebook(nb: string) {
  try {
    await search.loadCache(nb);
    for await (const { sectionId, page } of service.iteratePages(nb)) search.upsert(nb, sectionId, page);
  } catch (e) {
    log('warn', 'indexing failed', e);
  }
}

async function runBackup(nbId: string): Promise<BackupResult> {
  const bs = service.workspace.get().backup[nbId];
  if (!bs) throw classify(Object.assign(new Error('バックアップ先が設定されていません'), { code: 'EINVAL' }));
  await service.flushAll();
  const r = await backup.backup(service.getRoot(nbId), { backupDir: bs.dir, keep: bs.keep });
  await service.workspace.update((s) => void (s.lastBackupAt[nbId] = new Date().toISOString()));
  changedSinceBackup.delete(nbId);
  log('info', 'backup created', r);
  return r;
}

// automatic backups (only when something changed since the last one)
let autoBusy = false;
setInterval(async () => {
  if (autoBusy) return;
  autoBusy = true;
  try {
    const st = service.workspace.get();
    for (const info of service.list()) {
      const bs = st.backup[info.id];
      if (!bs || !bs.autoIntervalMin || info.connection !== 'online') continue;
      const last = Date.parse(st.lastBackupAt[info.id] ?? '') || 0;
      if (Date.now() - last < bs.autoIntervalMin * 60000) continue;
      if (last && !changedSinceBackup.has(info.id)) continue;
      try {
        const r = await runBackup(info.id);
        send('backup-done', { notebookId: info.id, ok: true, file: r.file, auto: true });
      } catch (e) {
        const ae = classify(e);
        log('error', 'auto backup failed', ae.toInfo());
        send('backup-done', { notebookId: info.id, ok: false, error: ae.toInfo(), auto: true });
      }
    }
  } finally {
    autoBusy = false;
  }
}, 60000);

// ---- theme: 'system' follows the Windows setting; the renderer uses prefers-color-scheme,
// which Chromium derives from nativeTheme.themeSource.
const windowBg = () => (nativeTheme.shouldUseDarkColors ? '#181818' : '#f3f3f3');
function applyTheme(t: 'system' | 'light' | 'dark') {
  nativeTheme.themeSource = t;
}
function themeInfo() {
  return { setting: appSettings.get().theme, dark: nativeTheme.shouldUseDarkColors };
}
nativeTheme.on('updated', () => {
  mainWindow?.setBackgroundColor(windowBg());
  send('theme-changed', themeInfo());
});

// ---- notification-area (system tray): minimizing hides the window and shows a tray icon
// until the window is restored. Closing the window still quits the app.
let tray: Tray | null = null;
let trayHintShown = false;

function showWindow() {
  if (!mainWindow) return;
  if (!mainWindow.isVisible()) mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.setSkipTaskbar(false);
  mainWindow.focus();
  destroyTray();
}

function destroyTray() {
  tray?.destroy();
  tray = null;
}

function hideToTray() {
  if (!mainWindow || quitting) return;
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'tray.png')));
    tray.setToolTip('ShareNote');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'ShareNote を開く', click: showWindow },
        { type: 'separator' },
        { label: '終了', click: () => void shutdown() },
      ]),
    );
    tray.on('click', showWindow);
    tray.on('double-click', showWindow);
  }
  mainWindow.setSkipTaskbar(true);
  mainWindow.hide();
  if (!trayHintShown) {
    trayHintShown = true;
    tray.displayBalloon({ title: 'ShareNote', content: '通知領域で実行中です（保存も継続します）。アイコンをクリックすると再表示します。', iconType: 'info', noSound: true });
  }
}

function applyTray(on: boolean) {
  if (!on && tray) showWindow();
}

if (!app.isPackaged) {
  // test hook (development builds only): lets the E2E test inspect / click the tray icon
  (globalThis as Record<string, unknown>).__sharenoteTray = { exists: () => !!tray && !tray.isDestroyed(), click: () => tray?.emit('click') };
}

function hardenSession() {
  const ses = session.defaultSession;
  // Block every network request that is not the local dev server.
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, cb) => {
    const ok = !!DEV_URL && details.url.startsWith(DEV_URL.replace(/\/$/, ''));
    if (!ok) log('warn', 'blocked network request', details.url);
    cb({ cancel: !ok });
  });
  // deny everything (camera, mic, geolocation, notifications...) except writing text to the clipboard
  const allowed = new Set(['clipboard-sanitized-write']);
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed.has(perm)));
  ses.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));
  ses.setSpellCheckerEnabled(false);
  ses.setSpellCheckerDictionaryDownloadURL('http://127.0.0.1:9/'); // never download dictionaries
  ses.on('will-download', (e) => e.preventDefault());
}

function registerAssetProtocol() {
  // sn-asset://<notebookId>/<sha256.ext>  -> file inside that notebook's assets folder only
  protocol.handle('sn-asset', async (req) => {
    try {
      const u = new URL(req.url);
      const nb = u.hostname;
      const assetId = decodeURIComponent(u.pathname.replace(/^\//, ''));
      const data = await service.readAsset(nb, assetId);
      return new Response(new Uint8Array(data), { headers: { 'content-type': mimeOf(assetId), 'cache-control': 'max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
    } catch (e) {
      return new Response(classify(e).message, { status: 404 });
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: `ShareNote ${app.getVersion()}`,
    backgroundColor: windowBg(),
    icon: nativeImage.createFromPath(path.join(__dirname, 'icon.png')),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  // keep "ShareNote <version>": the page's <title> would otherwise replace it when it loads
  mainWindow.on('page-title-updated', (e) => e.preventDefault());
  const wc = mainWindow.webContents;
  wc.on('will-navigate', (e, url) => {
    if (!isAllowedSender(url)) e.preventDefault();
  });
  wc.on('will-redirect', (e, url) => {
    if (!isAllowedSender(url)) e.preventDefault();
  });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-attach-webview', (e) => e.preventDefault());

  if (DEV_URL) void mainWindow.loadURL(DEV_URL);
  else void mainWindow.loadFile(rendererIndex);

  mainWindow.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    void shutdown();
  });
  mainWindow.on('minimize', () => {
    if (appSettings.get().minimizeToTray) hideToTray();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    destroyTray();
  });
}

async function shutdown() {
  // 1) ask the renderer to save the page being edited
  await new Promise<void>((resolve) => {
    flushResolve = resolve;
    send('flush-request', null);
    setTimeout(resolve, 8000);
  });
  flushResolve = null;
  // 2) wait for in-flight writes
  const pending = await service.flushAll();
  if (pending > 0 && mainWindow) {
    showWindow(); // the warning must not be shown for a window hidden in the tray
    const r = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['終了する', 'キャンセル'],
      defaultId: 1,
      cancelId: 1,
      title: '未保存の変更',
      message: `${pending} ページの変更をノートブックの保存先に書き込めていません。`,
      detail: `変更内容はローカルの退避フォルダーに保持されており、次回起動時に自動で再保存されます。\n${path.join(userData, 'journal')}`,
    });
    if (r.response !== 0) return;
  }
  quitting = true;
  destroyTray();
  await service.stop().catch(() => 0);
  await search.persist().catch(() => undefined);
  app.quit();
}

app.on('second-instance', () => {
  showWindow();
});

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-navigate', (ev, url) => {
    if (!isAllowedSender(url)) ev.preventDefault();
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.on('window-all-closed', () => {
  if (quitting) app.quit();
});

app.whenReady().then(async () => {
  log('info', `ShareNote starting ${app.getVersion()} electron ${process.versions.electron} instance ${identity.instanceId}`);
  hardenSession();
  registerAssetProtocol();
  Menu.setApplicationMenu(
    app.isPackaged
      ? null
      : Menu.buildFromTemplate([{ label: '開発', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }] }]),
  );
  void loadDrives();
  registerIpc({
    service,
    search,
    backup,
    fs,
    localFs,
    getWindow: () => mainWindow,
    isAllowedSender,
    onFlushDone: () => flushResolve?.(),
    runBackup,
    journalDir: path.join(userData, 'journal'),
    logDir,
    applyTheme,
    themeInfo,
    applyTray,
    appSettings,
    info: { version: app.getVersion(), user: identity.user, host: identity.host, instanceId: identity.instanceId, userDataDir: userData, electron: process.versions.electron },
  });
  await service.init().catch((e) => log('error', 'init failed', e));
  // after service.init(): the workspace load migrates the old combined %APPDATA% settings.json
  await appSettings.load(service.workspace.legacyApp).catch((e) => log('error', 'app settings load failed', e));
  log('info', `app settings: ${appSettings.file}`);
  applyTheme(appSettings.get().theme);
  service.start();
  createWindow();
});

process.on('unhandledRejection', (e) => log('error', 'unhandledRejection', e));
process.on('uncaughtException', (e) => log('error', 'uncaughtException', e));
void shell;
