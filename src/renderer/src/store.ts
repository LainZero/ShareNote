// Renderer state (zustand). Holds UI state and the page being edited.
// Persistent data lives in the main process; this is a view + edit buffer.
import { create } from 'zustand';
import type { AppErrorInfo, CanvasObject, NotebookInfo, NotebookTree, Page, SearchHit, SessionInfo } from '../../shared/types';
import type { AppInfo, ThemeInfo } from '../../shared/api';

export type Tool = 'select' | 'pen' | 'highlighter' | 'eraser';

export interface Snapshot {
  title: string;
  objects: CanvasObject[];
}

export interface PageState {
  nbId: string;
  sid: string;
  page: Page;
  baseRev: number;
  version: number;
  savedVersion: number;
  past: Snapshot[];
  future: Snapshot[];
  coalesce: { key: string; at: number } | null;
  lease: 'own' | 'other' | 'none';
  lockedBy?: SessionInfo;
  forced: boolean;
  fromJournal: boolean;
  lastSavedHash: string | null;
  externalChange: boolean;
  deleted: boolean;
}

export interface SaveUi {
  state: 'idle' | 'saving' | 'saved' | 'retrying' | 'conflict' | 'error';
  at?: number;
  error?: AppErrorInfo;
  attempt?: number;
}

export interface Toast {
  id: number;
  kind: 'info' | 'success' | 'warn' | 'error';
  text: string;
  action?: { label: string; run: () => void };
  sticky?: boolean;
}

export type ModalDesc =
  | { type: 'prompt'; title: string; label?: string; value: string; resolve: (v: string | null) => void }
  | { type: 'confirm'; title: string; message: string; danger?: boolean; okLabel?: string; resolve: (v: boolean) => void }
  | { type: 'newNotebook' }
  | { type: 'openNotebook' }
  | { type: 'backup'; nbId: string }
  | { type: 'tags'; nbId: string }
  | { type: 'pageLink'; nbId: string }
  | { type: 'import' }
  | { type: 'about' };

export interface StoreState {
  appInfo: AppInfo | null;
  notebooks: NotebookInfo[];
  trees: Record<string, NotebookTree>;
  activeNb: string | null;
  activeSection: Record<string, string>;
  ps: PageState | null;
  pageLoading: boolean;
  pageError: AppErrorInfo | null;
  save: SaveUi;
  tool: Tool;
  pen: { color: string; width: number };
  marker: { color: string; width: number };
  selection: string[];
  highlight: string[];
  editingTextId: string | null;
  toasts: Toast[];
  modal: ModalDesc | null;
  search: { open: boolean; text: string; scope: 'all' | 'notebook' | 'section' | 'page'; tagId: string; results: SearchHit[] | null; busy: boolean };
  editorTick: number;
  /** page list pane: width in px and collapsed state (remembered locally) */
  pageList: { width: number; collapsed: boolean };
  /** pages whose subpages are folded, key `${notebookId}:${pageId}` (remembered locally, not shared) */
  foldedPages: Record<string, true>;
  theme: ThemeInfo;
  minimizeToTray: boolean;
  /** a forced sync (Shift+F9) is running */
  syncing: boolean;
}

function loadFolded(): Record<string, true> {
  try {
    const v = JSON.parse(localStorage.getItem('sharenote.foldedPages') ?? '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

export function setFolded(nbId: string, pageIds: string[], folded: boolean) {
  const next = { ...useStore.getState().foldedPages };
  let changed = false;
  for (const pid of pageIds) {
    const k = `${nbId}:${pid}`;
    if (folded && !next[k]) {
      next[k] = true;
      changed = true;
    } else if (!folded && next[k]) {
      delete next[k];
      changed = true;
    }
  }
  if (!changed) return;
  useStore.setState({ foldedPages: next });
  try {
    localStorage.setItem('sharenote.foldedPages', JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export const PAGE_LIST_DEFAULT = 230;
export const PAGE_LIST_MIN = 150;
export const PAGE_LIST_MAX = 560;

function loadPageListPrefs(): { width: number; collapsed: boolean } {
  try {
    const v = JSON.parse(localStorage.getItem('sharenote.pageList') ?? '{}');
    const w = Number(v.width);
    return { width: Number.isFinite(w) ? Math.min(PAGE_LIST_MAX, Math.max(PAGE_LIST_MIN, w)) : PAGE_LIST_DEFAULT, collapsed: v.collapsed === true };
  } catch {
    return { width: PAGE_LIST_DEFAULT, collapsed: false };
  }
}

export function setPageList(patch: Partial<{ width: number; collapsed: boolean }>) {
  const next = { ...useStore.getState().pageList, ...patch };
  next.width = Math.min(PAGE_LIST_MAX, Math.max(PAGE_LIST_MIN, Math.round(next.width)));
  useStore.setState({ pageList: next });
  try {
    localStorage.setItem('sharenote.pageList', JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export const useStore = create<StoreState>(() => ({
  appInfo: null,
  notebooks: [],
  trees: {},
  activeNb: null,
  activeSection: {},
  ps: null,
  pageLoading: false,
  pageError: null,
  save: { state: 'idle' },
  tool: 'select',
  pen: { color: '#1e1e1e', width: 3 },
  marker: { color: '#ffd400', width: 18 },
  selection: [],
  highlight: [],
  editingTextId: null,
  toasts: [],
  modal: null,
  search: { open: false, text: '', scope: 'notebook', tagId: '', results: null, busy: false },
  editorTick: 0,
  pageList: loadPageListPrefs(),
  foldedPages: loadFolded(),
  theme: { setting: 'system', dark: false },
  minimizeToTray: true,
  syncing: false,
}));

export const get = useStore.getState;
export const set = useStore.setState;

let toastSeq = 1;
export function toast(kind: Toast['kind'], text: string, opts: { action?: Toast['action']; sticky?: boolean; ms?: number } = {}) {
  const id = toastSeq++;
  set((s) => ({ toasts: [...s.toasts, { id, kind, text, action: opts.action, sticky: opts.sticky }] }));
  if (!opts.sticky) setTimeout(() => dismissToast(id), opts.ms ?? (kind === 'error' ? 10000 : 4500));
  return id;
}
export function dismissToast(id: number) {
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

export function prompt(title: string, value = '', label?: string): Promise<string | null> {
  return new Promise((resolve) => set({ modal: { type: 'prompt', title, value, label, resolve } }));
}
export function confirmDialog(title: string, message: string, opts: { danger?: boolean; okLabel?: string } = {}): Promise<boolean> {
  return new Promise((resolve) => set({ modal: { type: 'confirm', title, message, ...opts, resolve } }));
}
export function openModal(m: ModalDesc) {
  set({ modal: m });
}
export function closeModal() {
  set({ modal: null });
}

export function currentInfo(): NotebookInfo | undefined {
  const s = get();
  return s.notebooks.find((n) => n.id === s.activeNb);
}

export function canEdit(s: StoreState = get()): boolean {
  const info = s.notebooks.find((n) => n.id === s.activeNb);
  if (!info || info.connection !== 'online' || !s.ps) return false;
  return s.ps.lease !== 'other' || s.ps.forced;
}
