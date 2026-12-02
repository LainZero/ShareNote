// Renderer actions: navigation, editing (with undo/redo), autosave, conflict handling, polling.
import type { CanvasObject, NotebookInfo, NotebookTree, Page, PageNode, SaveResult, SaveStatusEvent, RecoveryNotice, SessionInfo } from '../../shared/types';
import { api, call, errorInfo, errorText } from './api';
import { canEdit, get, set, setFolded, toast, type PageState, type Snapshot } from './store';

const HISTORY_LIMIT = 200;
const COALESCE_MS = 1200;

// ------------------------------------------------------------------ notebooks / tree

export async function loadNotebooks() {
  const list = await call(api.notebooks.list());
  set({ notebooks: list });
  return list;
}

function upsertInfo(info: NotebookInfo) {
  set((s) => {
    const i = s.notebooks.findIndex((n) => n.id === info.id);
    const notebooks = [...s.notebooks];
    if (i >= 0) notebooks[i] = info;
    else notebooks.push(info);
    return { notebooks };
  });
}

function setTree(tree: NotebookTree) {
  set((s) => ({ trees: { ...s.trees, [tree.info.id]: tree } }));
  upsertInfo(tree.info);
}

export async function refreshTree(nbId: string) {
  try {
    setTree(await call(api.notebooks.tree(nbId)));
    const s = get();
    if (s.ps && s.ps.nbId === nbId) {
      const t = s.trees[nbId];
      const exists = t?.sections.some((sec) => sec.id === s.ps!.sid && flatten(sec.pages).some((n) => n.node.id === s.ps!.page.id));
      if (!exists && !s.ps.deleted) set({ ps: { ...s.ps, deleted: true } });
    }
  } catch {
    /* unavailable: keep last tree */
  }
}

export function applyTree(tree: NotebookTree) {
  setTree(tree);
}

export async function selectNotebook(nbId: string) {
  await saveNow();
  set({ activeNb: nbId, pageError: null });
  const info = get().notebooks.find((n) => n.id === nbId);
  if (!info || info.connection === 'unavailable') {
    await releaseCurrent();
    set({ ps: null });
    return;
  }
  try {
    const tree = await call(api.notebooks.tree(nbId));
    setTree(tree);
    const remembered = get().activeSection[nbId];
    const sec = tree.sections.find((s) => s.id === remembered) ?? tree.sections[0];
    if (sec) await selectSection(nbId, sec.id);
    else {
      await releaseCurrent();
      set({ ps: null });
    }
  } catch (e) {
    toast('error', errorText(e));
  }
}

export async function selectSection(nbId: string, sid: string) {
  set((s) => ({ activeSection: { ...s.activeSection, [nbId]: sid } }));
  const sec = get().trees[nbId]?.sections.find((s) => s.id === sid);
  const first = sec?.pages[0];
  if (first) await openPage(nbId, sid, first.id);
  else {
    ++navSeq;
    await saveNow();
    await releaseCurrent();
    set({ ps: null });
  }
}

export function flatten(nodes: PageNode[], depth = 0, parentId: string | null = null): { node: PageNode; depth: number; parentId: string | null }[] {
  return nodes.flatMap((n) => [{ node: n, depth, parentId }, ...flatten(n.children, depth + 1, n.id)]);
}

export function findPageLocation(nbId: string, pid: string): string | null {
  const t = get().trees[nbId];
  for (const s of t?.sections ?? []) if (flatten(s.pages).some((x) => x.node.id === pid)) return s.id;
  return null;
}

// ------------------------------------------------------------------ page open / lease

async function releaseCurrent() {
  const ps = get().ps;
  if (ps && ps.lease === 'own') await call(api.pages.release(ps.nbId, ps.page.id)).catch(() => undefined);
}

let navSeq = 0;

/** Unfold every parent of a page so it is visible in the page list. */
export function revealPage(nbId: string, sid: string, pid: string) {
  const sec = get().trees[nbId]?.sections.find((s) => s.id === sid);
  if (!sec) return;
  const byId = new Map(flatten(sec.pages).map((r) => [r.node.id, r]));
  const ancestors: string[] = [];
  for (let p = byId.get(pid)?.parentId ?? null; p; p = byId.get(p)?.parentId ?? null) ancestors.push(p);
  setFolded(nbId, ancestors, false);
}

export async function openPage(nbId: string, sid: string, pid: string, opts: { highlight?: string[] } = {}) {
  // Navigation is async; a newer navigation supersedes older ones that are still loading.
  const seq = ++navSeq;
  set((s) => ({ activeSection: { ...s.activeSection, [nbId]: sid } }));
  revealPage(nbId, sid, pid);
  await saveNow();
  if (seq !== navSeq) return;
  const cur = get().ps;
  if (cur && cur.page.id === pid && cur.nbId === nbId) {
    if (opts.highlight) flashHighlight(opts.highlight);
    return;
  }
  await releaseCurrent();
  set({ pageLoading: true, pageError: null, selection: [], editingTextId: null });
  try {
    const { page, fromJournal } = await call(api.pages.get(nbId, sid, pid));
    if (seq !== navSeq) return;
    let lease: PageState['lease'] = 'none';
    let lockedBy: SessionInfo | undefined;
    const info = get().notebooks.find((n) => n.id === nbId);
    if (info?.connection === 'online') {
      const l = await call(api.pages.acquire(nbId, pid, false)).catch(() => ({ ok: false as const, lockedBy: undefined }));
      lease = l.ok ? 'own' : l.lockedBy ? 'other' : 'none';
      lockedBy = l.lockedBy;
    }
    // edits made to the previous page while this one was loading must be saved, not dropped
    await saveNow();
    if (seq !== navSeq) {
      if (lease === 'own') void call(api.pages.release(nbId, pid)).catch(() => undefined);
      return;
    }
    set((s) => ({
      ps: {
        nbId,
        sid,
        page,
        baseRev: page.rev,
        version: 0,
        savedVersion: 0,
        past: [],
        future: [],
        coalesce: null,
        lease,
        lockedBy,
        forced: false,
        fromJournal,
        lastSavedHash: page.contentHash,
        externalChange: false,
        deleted: false,
      },
      activeNb: nbId,
      activeSection: { ...s.activeSection, [nbId]: sid },
      pageLoading: false,
      save: fromJournal ? { state: 'retrying', error: { kind: 'readOnly', message: '前回保存できなかった編集をローカル退避データから表示しています。' } } : { state: 'idle' },
      editorTick: s.editorTick + 1,
    }));
    if (opts.highlight) flashHighlight(opts.highlight);
  } catch (e) {
    if (seq === navSeq) set({ pageLoading: false, pageError: errorInfo(e), ps: null });
  }
}

export async function forceEdit() {
  const ps = get().ps;
  if (!ps) return;
  const l = await call(api.pages.acquire(ps.nbId, ps.page.id, true)).catch((e) => {
    toast('error', errorText(e));
    return null;
  });
  if (l?.ok) set({ ps: { ...ps, lease: 'own', forced: true, lockedBy: undefined } });
}

export function flashHighlight(ids: string[]) {
  set({ highlight: ids });
  setTimeout(() => {
    if (get().highlight === ids) set({ highlight: [] });
  }, 4000);
  requestAnimationFrame(() => {
    const el = document.querySelector(`[data-obj-id="${ids[0]}"]`);
    el?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
  });
}

// ------------------------------------------------------------------ editing with history

function snapshot(ps: PageState): Snapshot {
  return { title: ps.page.title, objects: ps.page.objects };
}

/** Apply a change to the current page. Changes with the same coalesceKey in quick succession form one undo step. */
export function change(fn: (p: Snapshot) => Snapshot, coalesceKey?: string) {
  const s = get();
  const ps = s.ps;
  if (!ps || !canEdit(s)) return false;
  const before = snapshot(ps);
  const after = fn(before);
  if (after === before) return false;
  const now = Date.now();
  const merge = !!coalesceKey && ps.coalesce?.key === coalesceKey && now - ps.coalesce.at < COALESCE_MS;
  const past = merge ? ps.past : [...ps.past, before].slice(-HISTORY_LIMIT);
  set({
    ps: {
      ...ps,
      page: { ...ps.page, title: after.title, objects: after.objects },
      version: ps.version + 1,
      past,
      future: [],
      coalesce: coalesceKey ? { key: coalesceKey, at: now } : null,
    },
  });
  scheduleSave();
  return true;
}

export function updateObjects(fn: (objs: CanvasObject[]) => CanvasObject[], coalesceKey?: string) {
  return change((p) => {
    const objects = fn(p.objects);
    return objects === p.objects ? p : { ...p, objects };
  }, coalesceKey);
}

export function patchObject(id: string, patch: Partial<CanvasObject>, coalesceKey?: string) {
  return updateObjects((objs) => objs.map((o) => (o.id === id ? ({ ...o, ...patch } as CanvasObject) : o)), coalesceKey);
}

export function addObject(o: CanvasObject, select = true) {
  const ok = updateObjects((objs) => [...objs, { ...o, zIndex: Math.max(0, ...objs.map((x) => x.zIndex)) + 1 } as CanvasObject]);
  if (ok && select) set({ selection: [o.id] });
  return ok;
}

export function deleteObjects(ids: string[]) {
  if (!ids.length) return;
  updateObjects((objs) => objs.filter((o) => !ids.includes(o.id)));
  set({ selection: [], editingTextId: null });
}

export function reorderZ(id: string, mode: 'front' | 'back' | 'forward' | 'backward') {
  updateObjects((objs) => {
    const sorted = [...objs].sort((a, b) => a.zIndex - b.zIndex);
    const i = sorted.findIndex((o) => o.id === id);
    if (i < 0) return objs;
    const [o] = sorted.splice(i, 1);
    const j = mode === 'front' ? sorted.length : mode === 'back' ? 0 : mode === 'forward' ? Math.min(sorted.length, i + 1) : Math.max(0, i - 1);
    sorted.splice(j, 0, o);
    const z = new Map(sorted.map((x, k) => [x.id, k + 1]));
    return objs.map((x) => ({ ...x, zIndex: z.get(x.id)! }) as CanvasObject);
  });
}

export function setTitle(title: string) {
  change((p) => ({ ...p, title }), 'title');
}

export function undo() {
  const s = get();
  const ps = s.ps;
  if (!ps || !ps.past.length || !canEdit(s)) return;
  const prev = ps.past[ps.past.length - 1];
  set({
    ps: { ...ps, page: { ...ps.page, ...prev }, past: ps.past.slice(0, -1), future: [snapshot(ps), ...ps.future], version: ps.version + 1, coalesce: null },
    editorTick: s.editorTick + 1,
  });
  scheduleSave();
}

export function redo() {
  const s = get();
  const ps = s.ps;
  if (!ps || !ps.future.length || !canEdit(s)) return;
  const next = ps.future[0];
  set({
    ps: { ...ps, page: { ...ps.page, ...next }, past: [...ps.past, snapshot(ps)], future: ps.future.slice(1), version: ps.version + 1, coalesce: null },
    editorTick: s.editorTick + 1,
  });
  scheduleSave();
}

// ------------------------------------------------------------------ autosave

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let maxTimer: ReturnType<typeof setTimeout> | null = null;
let saving: Promise<void> | null = null;

export function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveNow(), 1500);
  if (!maxTimer) maxTimer = setTimeout(() => void saveNow(), 10000);
}

export function isSaving() {
  return !!saving;
}

export async function saveNow(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer);
  if (maxTimer) clearTimeout(maxTimer);
  saveTimer = maxTimer = null;
  while (saving) await saving;
  const ps = get().ps;
  if (!ps || ps.version === ps.savedVersion) return;
  const v = ps.version;
  const page: Page = { ...ps.page };
  set({ save: { state: 'saving' } });
  saving = (async () => {
    try {
      const r = await call(api.pages.save(ps.nbId, ps.sid, page, ps.baseRev));
      applySaveResult(ps.nbId, ps.sid, page.id, v, r);
    } catch (e) {
      // the local journal itself failed or input was rejected: keep the edit dirty and retry
      set({ save: { state: 'error', error: errorInfo(e) } });
      toast('error', `保存できませんでした:\n${errorText(e)}`);
      setTimeout(() => void saveNow(), 5000);
    }
  })();
  try {
    await saving;
  } finally {
    saving = null;
  }
}

function applySaveResult(nbId: string, sid: string, pid: string, v: number, r: SaveResult) {
  const ps = get().ps;
  const same = ps && ps.nbId === nbId && ps.page.id === pid;
  if (r.status === 'saved') {
    if (same) set({ ps: { ...ps, baseRev: r.rev, savedVersion: Math.max(ps.savedVersion, v), lastSavedHash: r.contentHash, fromJournal: false }, save: { state: 'saved', at: Date.now() } });
  } else if (r.status === 'pending') {
    // safely in the local journal; main retries automatically
    if (same) set({ ps: { ...ps, savedVersion: Math.max(ps.savedVersion, v) }, save: { state: 'retrying', error: r.error } });
  } else {
    onConflict(nbId, sid, pid, r.copyPageId, r.copyTitle, v);
  }
}

/** Our edit was stored as a conflict copy. Keep editing the copy so nothing typed is lost. */
function onConflict(nbId: string, sid: string, pid: string, copyId: string, copyTitle: string, v: number) {
  const ps = get().ps;
  if (ps && ps.nbId === nbId && ps.page.id === pid) {
    void call(api.pages.release(nbId, pid)).catch(() => undefined);
    void call(api.pages.acquire(nbId, copyId, false)).catch(() => undefined);
    set({
      ps: {
        ...ps,
        page: { ...ps.page, id: copyId, title: copyTitle },
        baseRev: 1,
        savedVersion: Math.max(ps.savedVersion, v),
        lease: 'own',
        forced: false,
        lastSavedHash: null,
        externalChange: false,
        deleted: false,
      },
      save: { state: 'conflict', at: Date.now() },
    });
    if (ps.version !== v) scheduleSave();
  }
  void refreshTree(nbId);
  toast('warn', `他のユーザーがこのページを先に更新していたため、上書きせずに「${copyTitle}」として保存しました。元のページは相手の内容のままです。`, {
    sticky: true,
    action: { label: '元のページを開く', run: () => void openPage(nbId, sid, pid) },
  });
}

export function onSaveStatus(e: SaveStatusEvent) {
  const ps = get().ps;
  const same = ps && ps.nbId === e.notebookId && ps.page.id === e.pageId;
  if (e.state === 'saved' && same) {
    set({ ps: { ...ps, baseRev: Math.max(ps.baseRev, e.rev ?? ps.baseRev), lastSavedHash: e.contentHash ?? ps.lastSavedHash, fromJournal: false }, save: { state: 'saved', at: Date.now() } });
  } else if (e.state === 'retrying' && same) {
    set({ save: { state: 'retrying', error: e.error, attempt: e.attempt } });
  } else if (e.state === 'saving' && same && get().save.state !== 'saving') {
    set({ save: { state: 'saving' } });
  } else if (e.state === 'conflict' && e.copyPageId) {
    if (same) onConflict(e.notebookId, e.sectionId, e.pageId, e.copyPageId, e.copyTitle ?? '', ps!.savedVersion);
    else {
      void refreshTree(e.notebookId);
      toast('warn', `ローカルに退避していた編集を書き戻す際に競合が見つかったため、「${e.copyTitle}」として保存しました。`, { sticky: true });
    }
  }
}

export function onRecovery(n: RecoveryNotice) {
  const parts = [`前回保存できなかった編集 ${n.recovered + n.conflicts} 件を復旧しました。`];
  if (n.conflicts) parts.push(`うち ${n.conflicts} 件は他のユーザーの更新と競合したため、競合コピーとして保存しました。`);
  toast(n.conflicts ? 'warn' : 'success', parts.join('\n'), { sticky: !!n.conflicts });
  void refreshTree(n.notebookId);
}

export function onNotebookState(info: NotebookInfo) {
  const prev = get().notebooks.find((n) => n.id === info.id);
  upsertInfo(info);
  if (prev && prev.connection !== info.connection) {
    if (info.connection === 'online') {
      toast('success', `「${info.name}」の保存先に再接続しました。編集できます。`);
      if (get().activeNb === info.id) {
        void refreshTree(info.id).then(() => reacquire());
      }
    } else if (info.connection === 'offline') toast('error', `「${info.name}」の保存先に接続できません。読み取り専用になりました。\n${info.connectionDetail ?? ''}`, { ms: 8000 });
    else if (info.connection === 'readonly-permission') toast('error', `「${info.name}」の保存先に書き込めません（権限）。読み取り専用になりました。`, { ms: 8000 });
    else if (info.connection === 'unavailable') toast('error', `「${info.name}」を開けません: ${info.connectionDetail ?? ''}`);
  }
  if (prev?.connection === 'unavailable' && info.connection !== 'unavailable' && get().activeNb === info.id) void selectNotebook(info.id);
}

async function reacquire() {
  const ps = get().ps;
  if (!ps || ps.lease === 'own') return;
  const l = await call(api.pages.acquire(ps.nbId, ps.page.id, false)).catch(() => null);
  const cur = get().ps;
  if (!l || !cur || cur.page.id !== ps.page.id) return;
  set({ ps: { ...cur, lease: l.ok ? 'own' : l.lockedBy ? 'other' : 'none', lockedBy: l.lockedBy } });
}

// ------------------------------------------------------------------ polling for external changes

let polling = false;
export async function pollOnce(opts: { wait?: boolean } = {}) {
  if (opts.wait) while (polling) await new Promise((r) => setTimeout(r, 25));
  if (polling) return;
  const s = get();
  const nbId = s.activeNb;
  if (!nbId) return;
  const info = s.notebooks.find((n) => n.id === nbId);
  if (!info || info.connection === 'unavailable') return;
  polling = true;
  try {
    const ps = s.ps;
    const r = await call(api.pages.poll(nbId, ps?.sid ?? null, ps?.page.id ?? null));
    if (r.treeChanged) await refreshTree(nbId);
    const cur = get().ps;
    if (cur && ps && cur.page.id === ps.page.id && r.pageRev !== null && r.pageHash !== cur.lastSavedHash && r.pageRev > cur.baseRev && !saving) {
      if (cur.version === cur.savedVersion) {
        // not editing: show the other user's version
        const { page } = await call(api.pages.get(cur.nbId, cur.sid, cur.page.id));
        const now = get().ps;
        if (now && now.page.id === page.id && now.version === now.savedVersion) {
          set((st) => ({ ps: { ...now, page, baseRev: page.rev, lastSavedHash: page.contentHash, past: [], future: [] }, editorTick: st.editorTick + 1 }));
        }
      } else if (!cur.externalChange) {
        set({ ps: { ...cur, externalChange: true } });
      }
    }
    if (cur && cur.lease === 'other' && info.connection === 'online') await reacquire();
  } catch {
    /* ignore; connection state is reported separately */
  } finally {
    polling = false;
  }
}

// ------------------------------------------------------------------ forced sync (Shift+F9)

/**
 * Save the open page now, then have main re-check the connection, write every page waiting
 * in the local journal and re-read the structure; finally re-check the open page for
 * changes made by other users.
 */
export async function syncNow(nbId = get().activeNb) {
  if (!nbId || get().syncing) return;
  const name = get().notebooks.find((n) => n.id === nbId)?.name ?? '';
  set({ syncing: true });
  try {
    await saveNow();
    const r = await call(api.notebooks.sync(nbId));
    if (r.connection === 'unavailable') {
      toast('error', `「${name}」を同期できません。保存先を開けません。\n${r.connectionDetail ?? ''}`, { ms: 8000 });
      return;
    }
    if (r.connection === 'offline') {
      toast('error', `「${name}」を同期できません。保存先に接続できません（読み取り専用）。\n${r.connectionDetail ?? ''}`, { ms: 8000 });
      return;
    }
    await refreshTree(nbId);
    if (get().activeNb === nbId) await pollOnce({ wait: true });
    if (r.connection === 'readonly-permission') {
      toast('warn', `「${name}」の最新の内容を読み込みました。書き込み権限がないため、保存はできません。`, { ms: 6000 });
      return;
    }
    const parts = [`「${name}」を同期しました。`];
    if (r.written) parts.push(`書き込み待ちだった ${r.written} ページを保存先に書き込みました。`);
    if (r.conflicts) parts.push(`${r.conflicts} ページは他のユーザーの更新と競合したため、競合コピーとして保存しました。`);
    if (r.pending) parts.push(`${r.pending} ページはまだ書き込めていません（ローカルに退避済み・自動で再試行します）。`);
    toast(r.conflicts || r.pending ? 'warn' : 'success', parts.join('\n'), { ms: r.conflicts || r.pending ? 8000 : 2500 });
  } catch (e) {
    toast('error', `同期できませんでした:\n${errorText(e)}`);
  } finally {
    set({ syncing: false });
  }
}

// ------------------------------------------------------------------ helpers

export async function withError<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    toast('error', errorText(e));
    return undefined;
  }
}
