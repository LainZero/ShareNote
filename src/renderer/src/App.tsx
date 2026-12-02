import { useEffect } from 'react';
import type { NotebookInfo, RecoveryNotice, SaveStatusEvent } from '../../shared/types';
import type { ThemeInfo } from '../../shared/api';
import { api, call } from './api';
import { loadNotebooks, onNotebookState, onRecovery, onSaveStatus, pollOnce, redo, refreshTree, saveNow, selectNotebook, syncNow, undo } from './actions';
import { getLastEditor } from './editorRegistry';
import { get, set, toast, useStore } from './store';
import { Canvas, useCanvasKeys } from './components/Canvas';
import { ContextMenuHost } from './components/ContextMenu';
import { Modals } from './components/Modals';
import { NotebookMenu, PageList, SectionList, Welcome } from './components/Navigation';
import { SearchBox, SearchPanel } from './components/Search';
import { StatusBar } from './components/StatusBar';
import { Toasts } from './components/Toasts';
import { Toolbar } from './components/Toolbar';

function useAppEvents() {
  useEffect(() => {
    const offs = [
      api.events.on('notebook-state', (p) => onNotebookState(p as NotebookInfo)),
      api.events.on('tree-changed', (id) => void refreshTree(id as string)),
      api.events.on('save-status', (p) => onSaveStatus(p as SaveStatusEvent)),
      api.events.on('recovery', (p) => onRecovery(p as RecoveryNotice)),
      api.events.on('notebooks-changed', () => void loadNotebooks()),
      api.events.on('theme-changed', (p) => set({ theme: p as ThemeInfo })),
      api.events.on('backup-done', (p) => {
        const r = p as { ok: boolean; file?: string; error?: { message: string }; notebookId: string };
        if (!r.ok) toast('error', `自動バックアップに失敗しました: ${r.error?.message ?? ''}`);
      }),
      api.events.on('flush-request', async () => {
        try {
          await saveNow();
        } finally {
          await call(api.app.flushDone()).catch(() => undefined);
        }
      }),
    ];
    const poll = setInterval(() => void pollOnce(), 5000);
    const onBlur = () => void saveNow();
    window.addEventListener('blur', onBlur);
    const onLink = (e: Event) => {
      const { href, title } = (e as CustomEvent<{ href: string; title: string }>).detail;
      const ed = getLastEditor()?.editor;
      if (!ed) return toast('warn', 'リンクを挿入するテキストボックスを選択してください。');
      ed.chain().focus().insertContent([{ type: 'text', text: title, marks: [{ type: 'link', attrs: { href } }] }, { type: 'text', text: ' ' }]).run();
    };
    window.addEventListener('sharenote:insert-page-link', onLink);
    return () => {
      offs.forEach((o) => o());
      clearInterval(poll);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('sharenote:insert-page-link', onLink);
    };
  }, []);
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F9' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        if (!get().modal) void syncNow();
        return;
      }
      if (!(e.ctrlKey || e.metaKey) || get().modal) return;
      const t = e.target as HTMLElement;
      const inField = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT';
      const k = e.key.toLowerCase();
      if (k === 's') {
        e.preventDefault();
        void saveNow();
      } else if (k === 'f') {
        e.preventDefault();
        (document.querySelector('.search-input') as HTMLInputElement | null)?.focus();
      } else if (!inField && k === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (!inField && (k === 'y' || (k === 'z' && e.shiftKey))) {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}

export function App() {
  useAppEvents();
  useShortcuts();
  useCanvasKeys();
  const notebooks = useStore((s) => s.notebooks);
  const activeNb = useStore((s) => s.activeNb);
  const ps = useStore((s) => s.ps);
  const pageLoading = useStore((s) => s.pageLoading);
  const pageError = useStore((s) => s.pageError);
  const info = notebooks.find((n) => n.id === activeNb);

  useEffect(() => {
    void (async () => {
      set({ appInfo: await call(api.app.info()).catch(() => null) });
      const theme = await call(api.app.getTheme()).catch(() => null);
      if (theme) set({ theme });
      const tray = await call(api.app.getMinimizeToTray()).catch(() => null);
      if (tray !== null) set({ minimizeToTray: tray });
      const list = await loadNotebooks().catch(() => []);
      const first = list.find((n) => n.connection !== 'unavailable') ?? list[0];
      if (first) await selectNotebook(first.id);
    })();
  }, []);

  return (
    <div className="app">
      <header className="topbar">
        <NotebookMenu />
        <SearchBox />
      </header>
      <Toolbar />
      <main className="main">
        {notebooks.length === 0 ? (
          <Welcome />
        ) : (
          <div className="workspace">
            <SectionList />
            <div className="workspace-body">
            <PageList />
            <section className="editor" aria-label="ページ編集キャンバス">
              {info?.connection === 'unavailable' && (
                <div className="center-msg">
                  <h2>ノートブック「{info.name}」を開けません</h2>
                  <p className="pre">{info.connectionDetail}</p>
                  <p className="sub">{info.path}</p>
                  <p>保存先に接続できるようになると自動的に開きます。</p>
                  <button onClick={() => void call(api.notebooks.retry(info.id))}>今すぐ再試行</button>
                </div>
              )}
              {pageLoading && !ps && <div className="center-msg">読み込み中…</div>}
              {pageError && !ps && (
                <div className="center-msg">
                  <h2>ページを開けません</h2>
                  <p className="pre">{pageError.message}</p>
                  <p className="sub">{pageError.path}</p>
                </div>
              )}
              {ps && <Canvas />}
              {!ps && !pageLoading && !pageError && info && info.connection !== 'unavailable' && <div className="center-msg sub">ページがありません。「＋ ページを追加」で作成してください。</div>}
            </section>
            <SearchPanel />
            </div>
          </div>
        )}
      </main>
      <StatusBar />
      <Modals />
      <ContextMenuHost />
      <Toasts />
    </div>
  );
}
