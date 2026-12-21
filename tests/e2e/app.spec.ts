// End-to-end test driving the real Electron app.
// Storage location: E2E_STORAGE (e.g. a UNC path on a NAS) or a local temp folder.
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const STORAGE_BASE = process.env.E2E_STORAGE || fs.mkdtempSync(path.join(os.tmpdir(), 'sn-e2e-store-'));
const STORAGE = path.join(STORAGE_BASE, `run-${Date.now()}`);
const USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-e2e-ud-'));
const BACKUP = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-e2e-bk-'));
const APPDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-e2e-app-')); // stands in for the exe folder
const appSettingsJson = () => JSON.parse(fs.readFileSync(path.join(APPDIR, 'settings.json'), 'utf8'));

async function launch(): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    args: [ROOT],
    cwd: ROOT,
    env: { ...process.env, SHARENOTE_USERDATA: USERDATA, SHARENOTE_ALLOW_MULTI: '1', SHARENOTE_SETTINGS_DIR: APPDIR },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  return { app, win };
}

async function waitSaved(win: Page) {
  await expect(win.locator('.statusbar .st.save')).toContainText('保存済み', { timeout: 20000 });
}

async function answerPrompt(win: Page, value: string) {
  const input = win.locator('.modal input.text-input').first();
  await input.fill(value);
  await input.press('Enter');
}

function pageFiles(nbRoot: string): string[] {
  const out: string[] = [];
  for (const s of fs.readdirSync(path.join(nbRoot, 'sections'))) {
    const d = path.join(nbRoot, 'sections', s, 'pages');
    if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) if (f.endsWith('.json')) out.push(path.join(d, f));
  }
  return out;
}
const allPageText = (nbRoot: string) => pageFiles(nbRoot).map((f) => fs.readFileSync(f, 'utf8')).join('\n');

test.beforeAll(async () => {
  await fsp.mkdir(STORAGE, { recursive: true });
});

test.afterAll(async () => {
  await fsp.rm(STORAGE, { recursive: true, force: true }).catch(() => undefined);
});

test('full workflow', async () => {
  const nbRoot = path.join(STORAGE, 'E2Eノート.sharenote');
  let { app, win } = await launch();
  const blocked: string[] = [];
  win.on('request', (r) => {
    if (/^https?:/.test(r.url())) blocked.push(r.url());
  });

  // ---- security: no Node.js in the renderer, only the preload API
  const sec = await win.evaluate(() => ({
    require: typeof (window as unknown as { require?: unknown }).require,
    process: typeof (window as unknown as { process?: unknown }).process,
    api: typeof window.shareNote,
    apiKeys: Object.keys(window.shareNote).sort(),
  }));
  expect(sec).toEqual({ require: 'undefined', process: 'undefined', api: 'object', apiKeys: ['app', 'assets', 'backup', 'events', 'notebooks', 'pages', 'search', 'sections', 'shell'] });
  // IPC input validation: a path traversal / malformed argument is rejected
  const bad = await win.evaluate(() => window.shareNote.pages.get('../../etc', 'x', 'y'));
  expect(bad).toMatchObject({ ok: false, error: { kind: 'invalid' } });

  // ---- window title shows the version
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version as string;
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle())).toBe(`ShareNote ${version}`);

  // ---- create notebook
  await win.getByRole('button', { name: '新しいノートブック' }).click();
  await win.locator('.modal input.text-input').first().fill('E2Eノート');
  await win.locator('.modal .path-field input').fill(STORAGE);
  await win.locator('.modal').getByRole('button', { name: '作成' }).click();
  await expect(win.locator('.notebook-button')).toContainText('E2Eノート');
  expect(fs.existsSync(path.join(nbRoot, 'notebook.json'))).toBe(true);

  // ---- type text in the first text container
  await win.locator('.obj-text .tt').first().click();
  await win.keyboard.type('最初のメモ ShareNote テスト');
  await win.keyboard.press('Control+B');
  await win.keyboard.type(' 太字');
  await waitSaved(win);
  expect(allPageText(nbRoot)).toContain('最初のメモ ShareNote テスト');
  expect(allPageText(nbRoot)).toContain('"bold"');

  // ---- no Yu Gothic / Yu Mincho: not in the font list, not the default font, and text pasted
  // with a Yu font gets Meiryo instead
  const fontBox = win.locator('select.tb-select.font');
  const fontNames = await fontBox.locator('option').allTextContents();
  expect(fontNames.some((f) => /^Yu /.test(f))).toBe(false);
  expect(await win.locator('.obj-text .tt').first().evaluate((el) => getComputedStyle(el).fontFamily)).not.toMatch(/Yu /);
  await win.keyboard.press('Control+B'); // bold off
  await win.keyboard.press('End');
  await win.keyboard.press('Enter');
  await win.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData('text/html', `<p><span style="font-family: 'Yu Gothic UI'">游フォント</span></p>`);
    dt.setData('text/plain', '游フォント');
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(win.locator('.obj-text .tt', { hasText: '游フォント' })).toBeVisible();
  await expect(fontBox).toHaveValue('Meiryo');
  await expect(win.locator('.obj-text .tt span', { hasText: '游フォント' })).toHaveCSS('font-family', 'Meiryo');
  await win.keyboard.press('Enter');
  await win.keyboard.type('メイリオ');
  await win.keyboard.press('Shift+Home');
  await fontBox.selectOption('');
  await win.keyboard.press('End');
  await expect(fontBox).toHaveValue('');
  await waitSaved(win);
  expect(allPageText(nbRoot)).toContain('游フォント');
  expect(allPageText(nbRoot)).not.toMatch(/Yu (Gothic|Mincho)/);

  // ---- Tab: inserts a tab character (caret stays in the text box), Shift+Tab removes one,
  // inside a list (2nd item onwards) Tab still nests the item
  await win.keyboard.press('Control+B'); // bold off
  await win.keyboard.press('End');
  await win.keyboard.press('Enter');
  await win.keyboard.press('Tab');
  await win.keyboard.press('Tab');
  await win.keyboard.press('Shift+Tab');
  await win.keyboard.type('タブ字下げ');
  expect(await win.evaluate(() => !!document.activeElement?.closest('.obj-text'))).toBe(true);
  await win.keyboard.press('Enter');
  await win.getByRole('button', { name: '箇条書き' }).click();
  await win.keyboard.type('項目1');
  await win.keyboard.press('Enter');
  await win.keyboard.press('Tab');
  await win.keyboard.type('項目2');
  await expect(win.locator('.obj-text').first().locator('ul ul li')).toHaveText('項目2');
  await waitSaved(win);
  expect(allPageText(nbRoot)).toContain('"text": "\\tタブ字下げ"');

  // ---- new text container by clicking empty canvas, with a checklist
  const surface = win.locator('.canvas-surface');
  await surface.click({ position: { x: 80, y: 260 } });
  await win.keyboard.type('買い物');
  await win.getByRole('button', { name: 'チェックリスト' }).click();
  await win.keyboard.type('牛乳');
  await waitSaved(win);
  expect(allPageText(nbRoot)).toContain('taskItem');
  const textCount = await win.locator('.obj-text').count();
  expect(textCount).toBe(2);

  // ---- move the container by its handle
  const second = win.locator('.obj-text').nth(1);
  const before = await second.boundingBox();
  await second.hover();
  const handle = second.locator('.obj-handle');
  const hb = (await handle.boundingBox())!;
  await win.mouse.move(hb.x + 10, hb.y + 5);
  await win.mouse.down();
  await win.mouse.move(hb.x + 150, hb.y + 65, { steps: 5 });
  await win.mouse.up();
  const after = await second.boundingBox();
  expect(Math.round(after!.x - before!.x)).toBeGreaterThan(100);

  // ---- undo the move, redo it
  await win.locator('.page-title-input').click(); // leave text editing
  await win.locator('.canvas-surface').click({ position: { x: 5, y: 5 } }).catch(() => undefined);
  await win.getByRole('button', { name: '元に戻す (Ctrl+Z)' }).click();
  await expect.poll(async () => Math.round((await second.boundingBox())!.x)).toBe(Math.round(before!.x));
  await win.getByRole('button', { name: 'やり直し (Ctrl+Y)' }).click();
  await expect.poll(async () => Math.round((await second.boundingBox())!.x)).toBe(Math.round(after!.x));
  // clicking the canvas created an empty draft (not saved); press Escape
  await win.keyboard.press('Escape');

  // ---- table
  await win.getByRole('button', { name: '表を挿入' }).click();
  const table = win.locator('.obj-table');
  await expect(table).toHaveCount(1);
  await table.locator('.cell').first().click();
  await win.keyboard.type('セルA1');
  await table.getByRole('button', { name: '下に行を挿入' }).click();
  await expect(table.locator('tr')).toHaveCount(4);
  await table.getByRole('button', { name: '右に列を挿入' }).click();
  await expect(table.locator('tr').first().locator('td')).toHaveCount(4);
  await waitSaved(win);
  expect(allPageText(nbRoot)).toContain('セルA1');

  // ---- image via paste
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNAMDAwMAZQ0H+dq2HA0AAAAASUVORK5CYII=';
  await win.evaluate(async (b64) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bin], 'pasted.png', { type: 'image/png' }));
    document.querySelector('.canvas-scroll')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
  }, png);
  await expect(win.locator('.obj-image img')).toHaveCount(1);
  await expect.poll(() => win.locator('.obj-image img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(2);
  expect(fs.readdirSync(path.join(nbRoot, 'assets')).length).toBe(1);

  // ---- attachment via drop
  await win.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new TextEncoder().encode('hello attachment')], '仕様書.txt', { type: 'text/plain' }));
    const target = document.querySelector('.canvas-scroll')!;
    target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, clientX: 700, clientY: 300 }));
  });
  await expect(win.locator('.obj-attachment')).toContainText('仕様書.txt');

  // ---- pen drawing and eraser
  await win.getByRole('button', { name: 'ペン', exact: true }).click();
  const sb = (await surface.boundingBox())!;
  await win.mouse.move(sb.x + 500, sb.y + 420);
  await win.mouse.down();
  for (let i = 1; i <= 10; i++) await win.mouse.move(sb.x + 500 + i * 12, sb.y + 420 + Math.sin(i) * 20);
  await win.mouse.up();
  await expect(win.locator('.obj-ink')).toHaveCount(1);
  await win.getByRole('button', { name: '蛍光ペン' }).click();
  await win.mouse.move(sb.x + 500, sb.y + 520);
  await win.mouse.down();
  await win.mouse.move(sb.x + 650, sb.y + 520, { steps: 8 });
  await win.mouse.up();
  await expect(win.locator('.obj-ink')).toHaveCount(2);
  await win.getByRole('button', { name: '消しゴム（描画を削除）' }).click();
  await win.mouse.move(sb.x + 560, sb.y + 520);
  await win.mouse.down();
  await win.mouse.move(sb.x + 600, sb.y + 520, { steps: 4 });
  await win.mouse.up();
  await expect(win.locator('.obj-ink')).toHaveCount(1);
  await win.getByRole('button', { name: '選択 / テキスト入力' }).click();
  await waitSaved(win);

  // ---- tag the first text container
  await win.locator('.obj-text').first().click({ button: 'right' });
  await win.locator('.ctx-item', { hasText: 'タグ' }).hover();
  await win.getByRole('menuitem', { name: '重要', exact: true }).click();
  await expect(win.locator('.obj-text').first().locator('.tag-chip')).toHaveText('重要');
  await waitSaved(win);

  // ---- page title
  await win.locator('.page-title-input').fill('E2E ページ');
  await win.locator('.page-title-input').press('Enter');
  await waitSaved(win);
  await expect(win.locator('.page-item.active')).toHaveText('E2E ページ');

  // ---- sections & pages
  await win.getByRole('button', { name: 'セクションを追加' }).click();
  await answerPrompt(win, '議事録');
  await expect(win.locator('.section-item.active')).toContainText('議事録');
  await win.locator('.page-item').first().click({ button: 'right' });
  await win.locator('.ctx-item', { hasText: 'サブページを追加' }).click();
  await expect(win.locator('.page-item')).toHaveCount(2);
  await expect(win.locator('.page-item[aria-level="2"]')).toHaveClass(/active/); // wait until the new page is loaded
  await expect(win.locator('.page-title-input')).toHaveValue('無題のページ');
  await win.locator('.page-title-input').fill('サブページ');
  await win.locator('.obj-text .tt').first().click();
  await win.keyboard.type('リンク元のテキスト ');
  // insert a page link to the first page
  await win.getByRole('button', { name: 'ページへのリンク' }).click();
  await win.locator('.link-row', { hasText: 'E2E ページ' }).click();
  await expect(win.locator('.tt a[href^="sharenote://"]')).toHaveText('E2E ページ');
  await waitSaved(win);
  await expect(win.locator('.page-item[aria-level="2"]')).toHaveText('サブページ');

  // ---- fold / unfold subpages (parent = first page of this section)
  const parentItem = win.locator('.page-item[aria-level="1"]').first();
  await win.getByRole('button', { name: 'サブページを折りたたむ' }).click();
  await expect(win.locator('.page-item[aria-level="2"]')).toHaveCount(0);
  await expect(parentItem).toHaveAttribute('aria-expanded', 'false');
  await win.getByRole('button', { name: /サブページを展開/ }).click();
  await expect(win.locator('.page-item[aria-level="2"]')).toHaveText('サブページ');
  // a folded subpage is revealed when it is opened from search
  await win.getByRole('button', { name: 'サブページを折りたたむ' }).click();
  await expect(win.locator('.page-item[aria-level="2"]')).toHaveCount(0);
  await win.locator('.search-input').fill('リンク元');
  await win.locator('.search-input').press('Enter');
  await win.locator('.search-hit', { hasText: 'サブページ' }).click();
  await expect(win.locator('.page-item[aria-level="2"]')).toHaveClass(/active/);
  await expect(parentItem).toHaveAttribute('aria-expanded', 'true');
  await win.locator('.search-panel .icon-button').click();

  // ---- depth limit: top level = 1, subpages down to level 3
  await win.locator('.page-item[aria-level="2"]').click({ button: 'right' });
  await win.getByRole('menuitem', { name: 'サブページを追加', exact: true }).click();
  await expect(win.locator('.page-item[aria-level="3"]')).toHaveClass(/active/);
  await win.locator('.page-item[aria-level="3"]').click({ button: 'right' });
  await expect(win.getByRole('menuitem', { name: 'サブページを追加（3 階層まで）' })).toHaveClass(/disabled/);
  await win.keyboard.press('Escape');
  // the main process refuses it too (e.g. if the UI were bypassed)
  const deep = await win.evaluate(async () => {
    const list = await window.shareNote.notebooks.list();
    if (!list.ok) return list;
    const nb = list.data[0].id;
    const tree = await window.shareNote.notebooks.tree(nb);
    if (!tree.ok) return tree;
    const sec = tree.data.sections.find((x) => x.pages.some((p) => p.children.some((c) => c.children.length)))!;
    const level3 = sec.pages.flatMap((p) => p.children).flatMap((c) => c.children)[0];
    return window.shareNote.pages.create(nb, sec.id, 'too deep', level3.id, null);
  });
  expect(deep).toMatchObject({ ok: false, error: { code: 'EDEPTH' } });
  await win.locator('.page-item[aria-level="2"]').click();
  await expect(win.locator('.page-title-input')).toHaveValue('サブページ');

  // follow the link (Ctrl+click)
  await win.locator('.tt a[href^="sharenote://"]').click({ modifiers: ['Control'] });
  await expect(win.locator('.page-title-input')).toHaveValue('E2E ページ');

  // ---- duplicate + move page to the other section
  await win.locator('.page-item', { hasText: 'E2E ページ' }).click({ button: 'right' });
  await win.locator('.ctx-item', { hasText: '複製' }).click();
  await expect(win.locator('.page-item', { hasText: 'E2E ページ（コピー）' })).toHaveCount(1);
  await win.locator('.page-item', { hasText: 'E2E ページ（コピー）' }).click({ button: 'right' });
  await win.locator('.ctx-item', { hasText: '別のセクションへ移動' }).hover();
  await win.getByRole('menuitem', { name: '議事録', exact: true }).click();
  await win.locator('.section-item', { hasText: '議事録' }).click();
  await expect(win.locator('.page-item', { hasText: 'E2E ページ（コピー）' })).toHaveCount(1);

  // ---- search (Japanese, tag)
  await win.locator('.search-input').fill('メモ');
  await win.locator('.search-box select').first().selectOption('notebook');
  await win.locator('.search-input').press('Enter');
  await expect(win.locator('.search-hit')).toHaveCount(2); // original + copy
  await win.locator('.search-box select').nth(1).selectOption({ label: 'タグ: 重要' });
  await win.locator('.search-input').fill('');
  await win.getByRole('button', { name: '検索', exact: true }).click();
  await expect(win.locator('.search-hit').first()).toBeVisible();
  await win.locator('.search-hit').first().click();
  await expect(win.locator('.obj.highlighted')).toHaveCount(1);
  await win.locator('.search-panel .icon-button').click();

  // ---- theme: follows the OS by default, can be forced to light / dark
  const bodyBg = () => win.evaluate(() => getComputedStyle(document.querySelector('.editor')!).backgroundColor);
  await win.emulateMedia({ colorScheme: 'light' });
  expect(await bodyBg()).toBe('rgb(255, 255, 255)');
  await win.emulateMedia({ colorScheme: 'dark' }); // OS switched to dark
  expect(await bodyBg()).toBe('rgb(31, 31, 31)');
  await win.emulateMedia({ colorScheme: null });
  const pickTheme = async (label: string) => {
    await win.locator('.notebook-button').click();
    await win.locator('.ctx-item', { hasText: 'テーマ' }).hover();
    await win.getByRole('menuitem', { name: label, exact: true }).click();
  };
  expect(appSettingsJson()).toEqual({ theme: 'system', minimizeToTray: true }); // created at startup
  await pickTheme('ダーク');
  await expect.poll(bodyBg).toBe('rgb(31, 31, 31)');
  await expect.poll(() => appSettingsJson().theme).toBe('dark');
  expect(fs.existsSync(path.join(USERDATA, 'settings.json'))).toBe(false); // not in %APPDATA%
  expect(fs.existsSync(path.join(USERDATA, 'workspace.json'))).toBe(true); // notebook list stays there
  await pickTheme('ライト');
  await expect.poll(bodyBg).toBe('rgb(255, 255, 255)');
  await pickTheme('システムに合わせる（Windows の設定）');
  await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('system');

  // ---- minimize to the notification area (tray), restore by clicking the tray icon
  type TrayHook = { exists(): boolean; click(): void };
  const trayState = () =>
    app.evaluate(({ BrowserWindow }) => ({
      visible: BrowserWindow.getAllWindows()[0].isVisible(),
      tray: ((globalThis as Record<string, unknown>).__sharenoteTray as TrayHook).exists(),
    }));
  expect(await trayState()).toEqual({ visible: true, tray: false });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  await expect.poll(trayState).toEqual({ visible: false, tray: true });
  await app.evaluate(() => ((globalThis as Record<string, unknown>).__sharenoteTray as TrayHook).click());
  await expect.poll(trayState).toEqual({ visible: true, tray: false });
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized())).toBe(false);
  // turned off: minimizing keeps the window on the taskbar
  const trayItem = () => win.getByRole('menuitem', { name: '最小化時にタスクトレイへ収納' });
  await win.locator('.notebook-button').click();
  await trayItem().click();
  const trayPref = () => win.evaluate(() => window.shareNote.app.getMinimizeToTray());
  await expect.poll(trayPref).toEqual({ ok: true, data: false });
  await expect.poll(() => appSettingsJson().minimizeToTray).toBe(false);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  await win.waitForTimeout(300);
  expect((await trayState()).tray).toBe(false); // (a minimized window reports isVisible() = false on Windows)
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized())).toBe(true);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore());
  await win.locator('.notebook-button').click();
  await trayItem().click(); // back on
  await expect.poll(trayPref).toEqual({ ok: true, data: true });

  // ---- page list pane: resize by dragging the edge, collapse / expand
  const pane = win.locator('.pages');
  const w0 = (await pane.boundingBox())!.width;
  const rz = (await win.locator('.pane-resizer').boundingBox())!;
  await win.mouse.move(rz.x + rz.width / 2, rz.y + 200);
  await win.mouse.down();
  await win.mouse.move(rz.x + rz.width / 2 + 120, rz.y + 200, { steps: 6 });
  await win.mouse.up();
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(Math.round(w0 + 120));
  await win.getByRole('button', { name: 'ページ一覧を閉じる' }).click();
  await expect(win.locator('.pages.collapsed')).toHaveCount(1);
  await expect(win.locator('.page-item')).toHaveCount(0);
  await win.getByRole('button', { name: 'ページ一覧を開く' }).click();
  await expect(win.locator('.page-item').first()).toBeVisible();
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(Math.round(w0 + 120));

  // ---- external network access / new windows are blocked
  const ext = await win.evaluate(async () => {
    const fetched = await fetch('https://example.com/').then(
      () => 'reached',
      () => 'blocked',
    );
    const popup = window.open('https://example.com/');
    return { fetched, popup: popup === null ? 'blocked' : 'opened' };
  });
  expect(ext).toEqual({ fetched: 'blocked', popup: 'blocked' });
  expect(app.windows().length).toBe(1);
  expect(win.url()).toMatch(/^file:/);

  // ---- backup
  await win.locator('.notebook-button').click();
  await win.locator('.ctx-item', { hasText: '「E2Eノート」' }).hover();
  await win.getByRole('menuitem', { name: 'バックアップと復元…', exact: true }).click();
  await win.locator('.modal .form-grid input.text-input').first().fill(BACKUP);
  await win.getByRole('button', { name: '今すぐバックアップ' }).click();
  await expect(win.locator('.backup-row')).toHaveCount(1, { timeout: 30000 });
  await win.locator('.modal').getByRole('button', { name: '閉じる' }).click();

  // ---- restart: everything persisted
  await app.close();
  ({ app, win } = await launch());
  await expect(win.locator('.notebook-button')).toContainText('E2Eノート');
  await expect.poll(async () => Math.round((await win.locator('.pages').boundingBox())!.width)).toBe(Math.round(w0 + 120)); // width remembered
  await win.locator('.section-item').first().click();
  await win.locator('.page-item', { hasText: 'E2E ページ' }).first().click();
  await expect(win.locator('.obj-text').first()).toContainText('最初のメモ ShareNote テスト');
  await expect(win.locator('.obj-table .cell').first()).toHaveText('セルA1');
  await expect(win.locator('.obj-image')).toHaveCount(1);
  await expect(win.locator('.obj-ink')).toHaveCount(1);
  await expect(win.locator('.obj-attachment')).toHaveCount(1);

  // ---- disconnect simulation: the notebook folder becomes unreachable -> read-only
  const hidden = `${nbRoot}.away`;
  await fsp.rename(nbRoot, hidden);
  await win.keyboard.press('Shift+F9'); // forced sync: detects the disconnect without waiting for the 5 s check
  await expect(win.locator('.toast.error', { hasText: '同期できません' })).toBeVisible({ timeout: 5000 });
  await expect(win.locator('.banner.error')).toContainText('読み取り専用', { timeout: 20000 });
  await expect(win.locator('.statusbar')).toContainText('読み取り専用');
  await expect(win.getByRole('button', { name: '表を挿入' })).toBeDisabled();
  await fsp.rename(hidden, nbRoot);
  await win.locator('.st-sync').click(); // status-bar button = Shift+F9
  await expect(win.locator('.toast.success', { hasText: '同期しました' })).toBeVisible({ timeout: 5000 });
  await expect(win.locator('.banner.error')).toHaveCount(0, { timeout: 20000 });
  await expect(win.getByRole('button', { name: '表を挿入' })).toBeEnabled();

  // ---- restore the backup as a new notebook
  await win.locator('.notebook-button').click();
  await win.locator('.ctx-item', { hasText: '「E2Eノート」' }).hover();
  await win.getByRole('menuitem', { name: 'バックアップと復元…', exact: true }).click();
  await win.getByRole('button', { name: '新しいノートブックとして復元' }).first().click();
  await win.locator('.modal').getByRole('button', { name: '復元' }).click();
  await expect(win.locator('.notebook-button')).toContainText('復元', { timeout: 30000 });

  expect(blocked).toEqual([]);
  await app.close();
});
