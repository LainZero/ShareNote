// NotebookService: everything about open notebooks — structure operations,
// page saving (journal -> verified atomic write -> revision check / conflict copy),
// retry, connectivity / read-only state, locks. Electron-independent (unit-testable).
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type {
  ConnectionState,
  NotebookInfo,
  NotebookManifest,
  NotebookTree,
  Page,
  PageLease,
  PageNode,
  PollResult,
  RecoveryNotice,
  SaveResult,
  SaveStatusEvent,
  SectionManifest,
  SessionInfo,
  SyncResult,
  TagDef,
} from '../../shared/types';
import { emptyDoc } from '../../shared/pm';
import { DEPTH_LIMIT_MESSAGE, fitsUnder } from '../../shared/pageTree';
import type { Fsx } from './fsx';
import { AppError, classify, hintFor, isConnectivityError } from './errors';
import { atomicWrite, sha256, toJson } from './atomic';
import { Journal, type JournalEntry } from './journal';
import { LockManager, type Identity, HEARTBEAT_MS } from './lock';
import { NOTEBOOK_EXT, NOTEBOOK_FILE, NotebookRepo, allPageIds, collectIds, detachNode, findNode, insertNode, mkdirInside, pageHash } from './repo';
import { WorkspaceStore } from './settings';
import { replaceBannedFontsInPage } from '../../shared/fonts';

export interface ServiceEvents {
  notebookState: (info: NotebookInfo) => void;
  treeChanged: (notebookId: string) => void;
  saveStatus: (e: SaveStatusEvent) => void;
  recovery: (n: RecoveryNotice) => void;
  pageWritten: (notebookId: string, sectionId: string, page: Page) => void;
  pagesRemoved: (notebookId: string, pageIds: string[]) => void;
  notebookLoaded: (notebookId: string) => void;
  notebookClosed: (notebookId: string) => void;
}

export interface ServiceDeps {
  fs: Fsx;
  localFs: Fsx;
  userDataDir: string;
  identity: Identity;
  isNetworkPath?: (p: string) => boolean;
  tickMs?: number;
  retryDelaysMs?: number[];
}

interface OpenNb {
  id: string;
  name: string;
  root: string;
  repo: NotebookRepo;
  lock: LockManager;
  manifest: NotebookManifest | null;
  sections: Map<string, SectionManifest>;
  connection: ConnectionState;
  detail?: string;
  otherSessions: SessionInfo[];
  ownWrites: Map<string, { rev: number; hash: string }>;
  queues: Map<string, Promise<unknown>>;
  retry: Map<string, { timer?: NodeJS.Timeout; attempt: number }>;
  pending: Set<string>;
  busy: boolean;
  lastHeartbeat: number;
}

const DEFAULT_RETRY = [1000, 2000, 5000, 15000, 30000, 60000];
const SECTION_COLORS = ['#4f81bd', '#c0504d', '#9bbb59', '#8064a2', '#4bacc6', '#f79646', '#2c9c8f', '#d4a017'];

function nowIso() {
  return new Date().toISOString();
}

/** Folder name from a notebook name (Windows-safe). */
export function safeFolderName(name: string): string {
  let n = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!n) n = 'Notebook';
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(n)) n = `_${n}`;
  return n.slice(0, 80);
}

export function isUncPath(p: string) {
  return /^\\\\[^\\]+\\[^\\]+/.test(p);
}

export class NotebookService {
  readonly journal: Journal;
  readonly workspace: WorkspaceStore;
  private nbs = new Map<string, OpenNb>();
  private timer?: NodeJS.Timeout;
  private events: Partial<ServiceEvents> = {};
  private retryDelays: number[];

  constructor(private deps: ServiceDeps) {
    this.journal = new Journal(deps.localFs, path.join(deps.userDataDir, 'journal'));
    this.workspace = new WorkspaceStore(deps.localFs, deps.userDataDir);
    this.retryDelays = deps.retryDelaysMs ?? DEFAULT_RETRY;
  }

  on<K extends keyof ServiceEvents>(k: K, fn: ServiceEvents[K]) {
    this.events[k] = fn;
  }

  get identity() {
    return this.deps.identity;
  }
  private get who() {
    return `${this.deps.identity.user}@${this.deps.identity.host}`;
  }

  // ---------------------------------------------------------------- lifecycle

  async init(): Promise<void> {
    await this.workspace.load();
    for (const k of this.workspace.get().notebooks) {
      const nb = this.makeNb(k.id, k.name, k.path);
      nb.connection = 'unavailable';
      this.nbs.set(k.id, nb);
    }
    await Promise.all([...this.nbs.values()].map((nb) => this.tryLoad(nb)));
  }

  start() {
    const ms = this.deps.tickMs ?? 5000;
    this.timer = setInterval(() => void this.tick(), ms);
  }

  async stop(): Promise<number> {
    if (this.timer) clearInterval(this.timer);
    const pending = await this.flushAll();
    for (const nb of this.nbs.values()) {
      for (const r of nb.retry.values()) if (r.timer) clearTimeout(r.timer);
      await nb.lock.releaseAll().catch(() => undefined);
    }
    return pending;
  }

  private makeNb(id: string, name: string, root: string): OpenNb {
    const tag = this.deps.identity.instanceId.slice(0, 8);
    return {
      id,
      name,
      root,
      repo: new NotebookRepo(this.deps.fs, root, tag),
      lock: new LockManager(this.deps.fs, root, this.deps.identity),
      manifest: null,
      sections: new Map(),
      connection: 'unavailable',
      otherSessions: [],
      ownWrites: new Map(),
      queues: new Map(),
      retry: new Map(),
      pending: new Set(),
      busy: false,
      lastHeartbeat: 0,
    };
  }

  info(nb: OpenNb): NotebookInfo {
    return {
      id: nb.id,
      name: nb.manifest?.name ?? nb.name,
      path: nb.root,
      isNetwork: this.deps.isNetworkPath ? this.deps.isNetworkPath(nb.root) : isUncPath(nb.root),
      connection: nb.connection,
      connectionDetail: nb.detail,
      otherSessions: nb.otherSessions,
      pendingSaves: nb.pending.size,
    };
  }

  list(): NotebookInfo[] {
    return [...this.nbs.values()].map((nb) => this.info(nb));
  }

  private get(id: string): OpenNb {
    const nb = this.nbs.get(id);
    if (!nb) throw new AppError('notFound', 'ノートブックが開かれていません', 'ENOTOPEN');
    return nb;
  }

  private loaded(id: string): OpenNb & { manifest: NotebookManifest } {
    const nb = this.get(id);
    if (!nb.manifest) {
      throw new AppError('offline', `ノートブックの保存先に接続できません: ${nb.root}`, 'EUNAVAILABLE', nb.root, hintFor('offline'));
    }
    return nb as OpenNb & { manifest: NotebookManifest };
  }

  private requireWritable(nb: OpenNb) {
    if (nb.connection === 'online') return;
    const msg =
      nb.connection === 'readonly-permission'
        ? '保存先に書き込む権限がないため、読み取り専用です。'
        : '保存先に接続できないため、読み取り専用です。';
    throw new AppError('readOnly', msg, 'EREADONLY', nb.root, nb.detail);
  }

  private setConnection(nb: OpenNb, c: ConnectionState, detail?: string) {
    const changed = nb.connection !== c || nb.detail !== detail;
    const wasOnline = nb.connection === 'online';
    nb.connection = c;
    nb.detail = detail;
    if (changed) this.events.notebookState?.(this.info(nb));
    if (c === 'online' && !wasOnline) void this.flushJournal(nb, false);
  }

  /** Classify an error and update the connection state accordingly. */
  private handleError(nb: OpenNb, e: unknown): AppError {
    const ae = classify(e);
    if (isConnectivityError(ae)) this.setConnection(nb, 'offline', ae.message);
    else if (ae.kind === 'permission') this.setConnection(nb, 'readonly-permission', ae.message);
    return ae;
  }

  private async guarded<T>(nb: OpenNb, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw this.handleError(nb, e);
    }
  }

  // ---------------------------------------------------------------- loading

  private async tryLoad(nb: OpenNb): Promise<boolean> {
    if (nb.busy) return false;
    nb.busy = true;
    try {
      await this.load(nb);
      return true;
    } catch (e) {
      const ae = classify(e);
      nb.manifest = null;
      nb.connection = 'unavailable';
      nb.detail = `${ae.message}${ae.filePath ? ` — ${ae.filePath}` : ''}`;
      this.events.notebookState?.(this.info(nb));
      return false;
    } finally {
      nb.busy = false;
    }
  }

  private async load(nb: OpenNb) {
    const m = await nb.repo.readManifest();
    const sections = new Map<string, SectionManifest>();
    for (const sid of m.sectionOrder) {
      try {
        sections.set(sid, await nb.repo.readSection(sid));
      } catch (e) {
        const ae = classify(e);
        if (ae.kind !== 'notFound' && ae.kind !== 'corrupt') throw ae;
      }
    }
    nb.manifest = m;
    nb.name = m.name;
    nb.sections = sections;
    const state = await this.probeWritable(nb);
    nb.connection = state.state;
    nb.detail = state.detail;
    if (state.state === 'online') {
      await nb.lock.heartbeat().catch(() => undefined);
      nb.lastHeartbeat = Date.now();
    }
    nb.otherSessions = await nb.lock.otherSessions().catch(() => []);
    for (const e of await this.journal.list(nb.id)) nb.pending.add(e.page.id);
    this.events.notebookState?.(this.info(nb));
    this.events.notebookLoaded?.(nb.id);
    if (nb.connection === 'online' && nb.pending.size) void this.flushJournal(nb, true);
  }

  private async probeWritable(nb: OpenNb): Promise<{ state: ConnectionState; detail?: string }> {
    const probe = path.join(nb.root, '.locks', `probe-${this.deps.identity.instanceId}.tmp`);
    try {
      await mkdirInside(this.deps.fs, nb.root, path.dirname(probe));
      await this.deps.fs.writeFileSync(probe, Buffer.from('probe'));
      await this.deps.fs.unlink(probe);
      return { state: 'online' };
    } catch (e) {
      const ae = classify(e, probe);
      if (ae.kind === 'permission') return { state: 'readonly-permission', detail: ae.message };
      if (ae.kind === 'noSpace') return { state: 'online', detail: ae.message };
      if (isConnectivityError(ae)) return { state: 'offline', detail: ae.message };
      throw ae;
    }
  }

  /** Periodic: connectivity, permission recovery, heartbeat, retry of unavailable notebooks. */
  async tick(): Promise<void> {
    await Promise.all([...this.nbs.values()].map((nb) => this.tickOne(nb)));
  }

  private async tickOne(nb: OpenNb) {
    if (!nb.manifest) {
      await this.tryLoad(nb);
      return;
    }
    if (nb.busy) return;
    nb.busy = true;
    try {
      await this.deps.fs.stat(nb.repo.notebookFile);
      if (nb.connection !== 'online') {
        const s = await this.probeWritable(nb);
        if (s.state === 'online') {
          // reload structure in case it changed while we were offline
          try {
            await this.reloadTree(nb);
          } catch {
            /* next tick */
          }
        }
        this.setConnection(nb, s.state, s.detail);
      }
      if (nb.connection === 'online' && Date.now() - nb.lastHeartbeat >= HEARTBEAT_MS - 500) {
        nb.lastHeartbeat = Date.now();
        await nb.lock.heartbeat();
        const others = await nb.lock.otherSessions();
        if (JSON.stringify(others) !== JSON.stringify(nb.otherSessions)) {
          nb.otherSessions = others;
          this.events.notebookState?.(this.info(nb));
        }
      }
    } catch (e) {
      const ae = classify(e);
      if (ae.kind === 'permission') this.setConnection(nb, 'readonly-permission', ae.message);
      else this.setConnection(nb, 'offline', `${ae.message}${ae.filePath ? ` — ${ae.filePath}` : ''}`);
    } finally {
      nb.busy = false;
    }
  }

  private async reloadTree(nb: OpenNb): Promise<boolean> {
    const m = await nb.repo.readManifest();
    let changed = !nb.manifest || m.rev !== nb.manifest.rev;
    const sections = new Map<string, SectionManifest>();
    for (const sid of m.sectionOrder) {
      try {
        const s = await nb.repo.readSection(sid);
        if (nb.sections.get(sid)?.rev !== s.rev) changed = true;
        sections.set(sid, s);
      } catch (e) {
        const ae = classify(e);
        if (ae.kind !== 'notFound' && ae.kind !== 'corrupt') throw ae;
      }
    }
    if (sections.size !== nb.sections.size) changed = true;
    nb.manifest = m;
    nb.name = m.name;
    nb.sections = sections;
    if (changed) this.events.treeChanged?.(nb.id);
    return changed;
  }

  // ---------------------------------------------------------------- notebooks

  async createNotebook(parentDir: string, name: string): Promise<NotebookInfo> {
    const parent = path.resolve(parentDir);
    const fs = this.deps.fs;
    let st;
    try {
      st = await fs.stat(parent);
    } catch (e) {
      throw classify(e, parent);
    }
    if (!st.isDirectory()) throw new AppError('invalid', '保存先はフォルダーを指定してください', 'ENOTDIR', parent);
    const root = path.join(parent, safeFolderName(name) + NOTEBOOK_EXT);
    if (await fs.exists(root)) throw new AppError('invalid', '同じ名前のノートブックフォルダーが既に存在します', 'EEXIST', root);
    const id = randomUUID();
    const sid = randomUUID();
    const pid = randomUUID();
    const repo = new NotebookRepo(fs, root, this.deps.identity.instanceId.slice(0, 8));
    try {
      await fs.mkdir(root);
      const page = this.newPage(pid, '無題のページ');
      await repo.writePage(sid, page);
      await repo.writeSection({
        schemaVersion: 1,
        id: sid,
        name: '新しいセクション',
        color: SECTION_COLORS[0],
        pages: [{ id: pid, title: page.title, children: [] }],
        rev: 1,
      });
      await atomicWrite(fs, path.join(root, 'README.txt'), README);
      await repo.writeManifest({
        schemaVersion: 1,
        id,
        name,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        sectionOrder: [sid],
        tagDefinitions: DEFAULT_TAGS(),
        rev: 1,
      });
    } catch (e) {
      throw classify(e, root);
    }
    return this.openNotebook(root);
  }

  async openNotebook(p: string): Promise<NotebookInfo> {
    let root = path.resolve(p);
    if (path.basename(root).toLowerCase() === NOTEBOOK_FILE) root = path.dirname(root);
    const repo = new NotebookRepo(this.deps.fs, root, 'probe');
    let m: NotebookManifest;
    try {
      if (!(await this.deps.fs.exists(repo.notebookFile))) {
        throw new AppError('notFound', 'ShareNote のノートブックフォルダーではありません（notebook.json がありません）', 'ENOTNOTEBOOK', root);
      }
      m = await repo.readManifest();
    } catch (e) {
      throw classify(e, root);
    }
    const existing = this.nbs.get(m.id);
    if (existing) {
      if (path.resolve(existing.root).toLowerCase() !== root.toLowerCase()) {
        throw new AppError('invalid', `同じ ID のノートブックが既に開かれています: ${existing.root}`, 'EDUPID', root, '復元したコピーを開く場合は「別のノートブックとして復元」を使用してください。');
      }
      if (!existing.manifest) await this.tryLoad(existing);
      return this.info(existing);
    }
    const nb = this.makeNb(m.id, m.name, root);
    this.nbs.set(m.id, nb);
    await this.load(nb).catch((e) => {
      this.nbs.delete(m.id);
      throw classify(e, root);
    });
    await this.workspace.update((s) => {
      s.notebooks = s.notebooks.filter((k) => k.id !== m.id);
      s.notebooks.push({ id: m.id, name: m.name, path: root });
    });
    return this.info(nb);
  }

  async closeNotebook(id: string, forget = true): Promise<void> {
    const nb = this.get(id);
    await Promise.allSettled([...nb.queues.values()]);
    for (const r of nb.retry.values()) if (r.timer) clearTimeout(r.timer);
    await nb.lock.releaseAll().catch(() => undefined);
    this.nbs.delete(id);
    if (forget) await this.workspace.update((s) => (s.notebooks = s.notebooks.filter((k) => k.id !== id)));
    this.events.notebookClosed?.(id);
  }

  getTree(id: string): NotebookTree {
    const nb = this.loaded(id);
    return {
      info: this.info(nb),
      manifest: nb.manifest,
      sections: nb.manifest.sectionOrder.map((sid) => nb.sections.get(sid)).filter((s): s is SectionManifest => !!s),
    };
  }

  async refreshTree(id: string): Promise<NotebookTree> {
    const nb = this.loaded(id);
    await this.guarded(nb, () => this.reloadTree(nb));
    return this.getTree(id);
  }

  getRoot(id: string): string {
    return this.get(id).root;
  }

  async renameNotebook(id: string, name: string): Promise<NotebookTree> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    const { value } = await this.guarded(nb, () => nb.repo.mutateManifest((m) => void (m.name = name)));
    nb.manifest = value;
    nb.name = name;
    await this.workspace.update((s) => s.notebooks.forEach((k) => k.id === id && (k.name = name)));
    this.events.notebookState?.(this.info(nb));
    return this.getTree(id);
  }

  async otherSessions(id: string): Promise<SessionInfo[]> {
    const nb = this.loaded(id);
    return this.guarded(nb, () => nb.lock.otherSessions());
  }

  /** Deletes the notebook folder. Refused while other sessions have it open. */
  async deleteNotebook(id: string): Promise<void> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    const others = await this.guarded(nb, () => nb.lock.otherSessions());
    if (others.length) {
      throw new AppError('conflict', `他のユーザーが開いているため削除できません: ${others.map((o) => `${o.user}(${o.host})`).join(', ')}`, 'ELOCKED', nb.root);
    }
    const root = nb.root;
    await this.closeNotebook(id, true);
    try {
      await this.deps.fs.rm(root);
    } catch (e) {
      throw classify(e, root);
    }
  }

  async setTagDefinitions(id: string, defs: TagDef[]): Promise<NotebookTree> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    const { value } = await this.guarded(nb, () => nb.repo.mutateManifest((m) => void (m.tagDefinitions = defs)));
    nb.manifest = value;
    this.events.treeChanged?.(id);
    return this.getTree(id);
  }

  // ---------------------------------------------------------------- sections

  async createSection(id: string, name: string): Promise<{ tree: NotebookTree; sectionId: string; pageId: string }> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    const sid = randomUUID();
    const pid = randomUUID();
    await this.guarded(nb, async () => {
      const page = this.newPage(pid, '無題のページ');
      await nb.repo.writePage(sid, page);
      const color = SECTION_COLORS[nb.manifest.sectionOrder.length % SECTION_COLORS.length];
      const sec: SectionManifest = { schemaVersion: 1, id: sid, name, color, pages: [{ id: pid, title: page.title, children: [] }], rev: 1 };
      await nb.repo.writeSection(sec);
      const { value } = await nb.repo.mutateManifest((m) => void m.sectionOrder.push(sid));
      nb.manifest = value;
      nb.sections.set(sid, sec);
      this.events.pageWritten?.(id, sid, page);
    });
    return { tree: this.getTree(id), sectionId: sid, pageId: pid };
  }

  private async mutSection(nb: OpenNb, sid: string, fn: (s: SectionManifest) => void) {
    const { value } = await nb.repo.mutateSection(sid, fn);
    nb.sections.set(sid, value);
    return value;
  }

  async updateSection(id: string, sid: string, patch: { name?: string; color?: string }): Promise<NotebookTree> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    await this.guarded(nb, () =>
      this.mutSection(nb, sid, (s) => {
        if (patch.name !== undefined) s.name = patch.name;
        if (patch.color !== undefined) s.color = patch.color;
      }),
    );
    return this.getTree(id);
  }

  async deleteSection(id: string, sid: string): Promise<NotebookTree> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    await this.guarded(nb, async () => {
      const sec = nb.sections.get(sid) ?? (await nb.repo.readSection(sid));
      const { value } = await nb.repo.mutateManifest((m) => void (m.sectionOrder = m.sectionOrder.filter((x) => x !== sid)));
      nb.manifest = value;
      nb.sections.delete(sid);
      await this.deps.fs.rm(nb.repo.sectionDir(sid));
      this.events.pagesRemoved?.(id, allPageIds(sec.pages));
    });
    return this.getTree(id);
  }

  async reorderSections(id: string, order: string[]): Promise<NotebookTree> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    const { value } = await this.guarded(nb, () =>
      nb.repo.mutateManifest((m) => {
        const known = new Set(m.sectionOrder);
        const next = order.filter((s) => known.has(s));
        for (const s of m.sectionOrder) if (!next.includes(s)) next.push(s); // keep sections added concurrently
        m.sectionOrder = next;
      }),
    );
    nb.manifest = value;
    return this.getTree(id);
  }

  // ---------------------------------------------------------------- pages (structure)

  private newPage(id: string, title: string): Page {
    const p: Page = {
      schemaVersion: 1,
      id,
      title,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      updatedBy: this.who,
      rev: 1,
      contentHash: '',
      objects: [
        { id: randomUUID(), type: 'text', x: 40, y: 30, width: 520, height: 40, zIndex: 1, tags: [], doc: emptyDoc() },
      ],
    };
    p.contentHash = pageHash(p);
    return p;
  }

  async createPage(id: string, sid: string, title: string, parentId: string | null, afterId?: string): Promise<{ tree: NotebookTree; pageId: string }> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    const pid = randomUUID();
    const cached = nb.sections.get(sid);
    if (!afterId && cached && !fitsUnder(cached.pages, parentId && findNode(cached.pages, parentId) ? parentId : null, null)) {
      throw new AppError('invalid', DEPTH_LIMIT_MESSAGE, 'EDEPTH');
    }
    await this.guarded(nb, async () => {
      const page = this.newPage(pid, title);
      await nb.repo.writePage(sid, page);
      try {
        await this.mutSection(nb, sid, (s) => {
          const node: PageNode = { id: pid, title, children: [] };
          if (afterId) {
            const f = findNode(s.pages, afterId);
            if (f) return void f.parent.splice(f.index + 1, 0, node);
          }
          const parent = parentId && findNode(s.pages, parentId) ? parentId : null;
          if (!fitsUnder(s.pages, parent, node)) throw new AppError('invalid', DEPTH_LIMIT_MESSAGE, 'EDEPTH');
          insertNode(s.pages, node, parent, Number.MAX_SAFE_INTEGER);
        });
      } catch (e) {
        await nb.repo.deletePageFiles(sid, pid).catch(() => undefined); // do not leave an orphan page file
        throw e;
      }
      this.events.pageWritten?.(id, sid, page);
    });
    return { tree: this.getTree(id), pageId: pid };
  }

  async getPage(id: string, sid: string, pid: string): Promise<{ page: Page; fromJournal: boolean }> {
    const nb = this.loaded(id);
    const j = await this.journal.get(id, pid);
    if (j) {
      // unsaved local edits take precedence; rev = the revision they are based on
      return { page: replaceBannedFontsInPage({ ...j.page, rev: j.baseRev }), fromJournal: true };
    }
    const p = await this.guarded(nb, () => nb.repo.readPage(sid, pid));
    if (!p) throw new AppError('notFound', 'ページが見つかりません（他のユーザーが削除した可能性があります）', 'ENOENT', nb.repo.pageFile(sid, pid));
    return { page: p, fromJournal: false };
  }

  async renamePage(id: string, sid: string, pid: string, title: string): Promise<NotebookTree> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    await this.guarded(nb, async () => {
      await this.mutSection(nb, sid, (s) => {
        const f = findNode(s.pages, pid);
        if (f) f.node.title = title;
      });
      // update the page file as well (under the page mutex like any other save)
      await nb.repo.withMutex(`page-${pid}`, async () => {
        const disk = await nb.repo.readPage(sid, pid);
        if (disk && disk.title !== title) {
          const next = { ...disk, title, rev: disk.rev + 1, updatedAt: nowIso(), updatedBy: this.who };
          next.contentHash = pageHash(next);
          await nb.repo.writePage(sid, next);
          nb.ownWrites.set(pid, { rev: next.rev, hash: next.contentHash });
          this.events.pageWritten?.(id, sid, next);
        }
      });
    });
    return this.getTree(id);
  }

  async deletePage(id: string, sid: string, pid: string): Promise<NotebookTree> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    await this.guarded(nb, async () => {
      let removed: PageNode | null = null;
      await this.mutSection(nb, sid, (s) => void (removed = detachNode(s.pages, pid)));
      const ids = removed ? collectIds(removed) : [pid];
      for (const x of ids) {
        await nb.repo.deletePageFiles(sid, x);
        nb.ownWrites.delete(x);
        await nb.lock.releasePage(x).catch(() => undefined);
        await this.journal.remove(id, x);
        nb.pending.delete(x);
      }
      this.events.pagesRemoved?.(id, ids);
    });
    return this.getTree(id);
  }

  async duplicatePage(id: string, sid: string, pid: string): Promise<{ tree: NotebookTree; pageId: string }> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    const newId = randomUUID();
    await this.guarded(nb, async () => {
      const src = await nb.repo.readPage(sid, pid);
      if (!src) throw new AppError('notFound', '複製元のページが見つかりません', 'ENOENT');
      const copy: Page = {
        ...structuredClone(src),
        id: newId,
        title: `${src.title}（コピー）`,
        rev: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        updatedBy: this.who,
      };
      copy.objects = copy.objects.map((o) => ({ ...o, id: randomUUID() }));
      copy.contentHash = pageHash(copy);
      await nb.repo.writePage(sid, copy);
      await this.mutSection(nb, sid, (s) => {
        const f = findNode(s.pages, pid);
        const node = { id: newId, title: copy.title, children: [] };
        if (f) f.parent.splice(f.index + 1, 0, node);
        else s.pages.push(node);
      });
      this.events.pageWritten?.(id, sid, copy);
    });
    return { tree: this.getTree(id), pageId: newId };
  }

  /**
   * Move a page (with its subpages) within a section or to another section.
   * parentId=null -> top level. index is the position in the target list.
   * Cross-section moves copy first and delete last, so an interruption can
   * leave a duplicate but never loses a page.
   */
  async movePage(id: string, fromSid: string, pid: string, toSid: string, parentId: string | null, index: number): Promise<NotebookTree> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    await this.guarded(nb, async () => {
      if (fromSid === toSid) {
        await this.mutSection(nb, fromSid, (s) => {
          const f = findNode(s.pages, pid);
          if (!f) throw new AppError('notFound', '移動するページが見つかりません', 'ENOENT');
          if (parentId && collectIds(f.node).includes(parentId)) {
            throw new AppError('invalid', 'ページを自分自身のサブページには移動できません', 'EINVAL');
          }
          // index refers to the list as displayed before detaching
          let i = index;
          const targetList = parentId ? findNode(s.pages, parentId)!.node.children : s.pages;
          if (targetList === f.parent && f.index < index) i--;
          detachNode(s.pages, pid);
          if (!fitsUnder(s.pages, parentId, f.node)) throw new AppError('invalid', DEPTH_LIMIT_MESSAGE, 'EDEPTH');
          insertNode(s.pages, f.node, parentId, i);
        });
        return;
      }
      const src = await nb.repo.readSection(fromSid);
      const f = findNode(src.pages, pid);
      if (!f) throw new AppError('notFound', '移動するページが見つかりません', 'ENOENT');
      const ids = collectIds(f.node);
      const target = await nb.repo.readSection(toSid);
      const targetParent = parentId && findNode(target.pages, parentId) ? parentId : null;
      if (!fitsUnder(target.pages, targetParent, f.node)) throw new AppError('invalid', DEPTH_LIMIT_MESSAGE, 'EDEPTH');
      const pages: Page[] = [];
      for (const x of ids) {
        const p = await nb.repo.readPage(fromSid, x);
        if (p) {
          await nb.repo.writePage(toSid, p);
          pages.push(p);
        }
      }
      await this.mutSection(nb, toSid, (s) => {
        const p = parentId && findNode(s.pages, parentId) ? parentId : null;
        if (!fitsUnder(s.pages, p, f.node)) throw new AppError('invalid', DEPTH_LIMIT_MESSAGE, 'EDEPTH');
        insertNode(s.pages, structuredClone(f.node), p, index);
      });
      await this.mutSection(nb, fromSid, (s) => void detachNode(s.pages, pid));
      for (const x of ids) await nb.repo.deletePageFiles(fromSid, x);
      for (const p of pages) this.events.pageWritten?.(id, toSid, p);
    });
    return this.getTree(id);
  }

  // ---------------------------------------------------------------- page leases & polling

  async acquirePage(id: string, pid: string, force: boolean): Promise<PageLease> {
    const nb = this.loaded(id);
    if (nb.connection !== 'online') return { ok: false };
    return this.guarded(nb, () => nb.lock.acquirePage(pid, force));
  }

  async releasePage(id: string, pid: string): Promise<void> {
    const nb = this.nbs.get(id);
    if (!nb || nb.connection !== 'online') return;
    await nb.lock.releasePage(pid).catch(() => undefined);
  }

  async poll(id: string, sid?: string, pid?: string): Promise<PollResult> {
    const nb = this.loaded(id);
    if (nb.connection === 'offline' || nb.busy) return { treeChanged: false, pageRev: null, pageHash: null };
    try {
      const treeChanged = await this.reloadTree(nb);
      let pageRev: number | null = null;
      let ph: string | null = null;
      if (sid && pid) {
        const p = await nb.repo.readPage(sid, pid);
        if (p) {
          pageRev = p.rev;
          ph = p.contentHash;
          const own = nb.ownWrites.get(pid);
          if (!own || own.rev !== p.rev) this.events.pageWritten?.(id, sid, p);
        }
      }
      return { treeChanged, pageRev, pageHash: ph };
    } catch (e) {
      this.handleError(nb, e);
      return { treeChanged: false, pageRev: null, pageHash: null };
    }
  }

  // ---------------------------------------------------------------- saving

  private enqueue<T>(nb: OpenNb, key: string, fn: () => Promise<T>): Promise<T> {
    const prev = nb.queues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    nb.queues.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }

  /**
   * Save a page. The content is first persisted in the local journal, so even if
   * the write to the notebook location fails the edit is not lost.
   */
  async savePage(id: string, sid: string, page: Page, baseRev: number): Promise<SaveResult> {
    const nb = this.loaded(id);
    const entry: JournalEntry = {
      notebookId: id,
      notebookPath: nb.root,
      sectionId: sid,
      baseRev,
      page,
      savedAt: nowIso(),
      token: randomUUID(),
    };
    await this.journal.put(entry);
    if (!nb.pending.has(page.id)) {
      nb.pending.add(page.id);
      this.events.notebookState?.(this.info(nb));
    }
    return this.enqueue(nb, page.id, () => this.writeFromJournal(nb, page.id));
  }

  private emit(nb: OpenNb, sid: string, pid: string, e: Partial<SaveStatusEvent> & { state: SaveStatusEvent['state'] }) {
    this.events.saveStatus?.({ notebookId: nb.id, sectionId: sid, pageId: pid, ...e });
  }

  private async writeFromJournal(nb: OpenNb, pid: string): Promise<SaveResult> {
    const entry = await this.journal.get(nb.id, pid);
    if (!entry) {
      const w = nb.ownWrites.get(pid);
      return { status: 'saved', rev: w?.rev ?? 0, contentHash: w?.hash ?? '' };
    }
    const sid = entry.sectionId;
    if (nb.connection !== 'online') {
      const err = new AppError('readOnly', '保存先に接続できないため、ローカルに退避しました。接続が戻ると自動で保存します。', 'EREADONLY', nb.root, nb.detail).toInfo();
      this.emit(nb, sid, pid, { state: 'retrying', error: err, attempt: 0 });
      return { status: 'pending', error: err };
    }
    this.emit(nb, sid, pid, { state: 'saving' });
    try {
      const r = await this.writeChecked(nb, entry);
      const cur = await this.journal.get(nb.id, pid);
      if (cur && cur.token === entry.token) {
        await this.journal.remove(nb.id, pid);
        nb.pending.delete(pid);
        this.events.notebookState?.(this.info(nb));
      }
      const rt = nb.retry.get(pid);
      if (rt?.timer) clearTimeout(rt.timer);
      nb.retry.delete(pid);
      if (r.status === 'saved') this.emit(nb, sid, pid, { state: 'saved', rev: r.rev, contentHash: r.contentHash });
      else if (r.status === 'conflict') this.emit(nb, sid, pid, { state: 'conflict', copyPageId: r.copyPageId, copyTitle: r.copyTitle });
      return r;
    } catch (e) {
      const ae = this.handleError(nb, e);
      const info = ae.toInfo();
      const rt = nb.retry.get(pid) ?? { attempt: 0 };
      rt.attempt++;
      if (rt.timer) clearTimeout(rt.timer);
      // offline: the reconnect flush takes over. Otherwise back off and retry.
      if (nb.connection === 'online') {
        const delay = this.retryDelays[Math.min(rt.attempt - 1, this.retryDelays.length - 1)];
        rt.timer = setTimeout(() => {
          rt.timer = undefined;
          if (this.nbs.get(nb.id) === nb) void this.enqueue(nb, pid, () => this.writeFromJournal(nb, pid));
        }, delay);
      }
      nb.retry.set(pid, rt);
      this.emit(nb, sid, pid, { state: 'retrying', error: info, attempt: rt.attempt });
      return { status: 'pending', error: info };
    }
  }

  private writeChecked(nb: OpenNb, entry: JournalEntry): Promise<SaveResult> {
    // the revision check and the write must not interleave with another instance's save
    return nb.repo.withMutex(`page-${entry.page.id}`, () => this.writeCheckedLocked(nb, entry));
  }

  private async writeCheckedLocked(nb: OpenNb, entry: JournalEntry): Promise<SaveResult> {
    const { sectionId: sid, page, baseRev } = entry;
    const hash = pageHash(page);
    const disk = await nb.repo.readPage(sid, page.id);
    if (disk && disk.contentHash === hash) {
      nb.ownWrites.set(page.id, { rev: disk.rev, hash });
      return { status: 'saved', rev: disk.rev, contentHash: hash };
    }
    const own = nb.ownWrites.get(page.id);
    if (disk) {
      const baseOk = disk.rev === baseRev || (!!own && own.rev === disk.rev && own.hash === disk.contentHash);
      if (!baseOk) return this.conflictCopy(nb, entry, disk);
    } else {
      const sec = await nb.repo.readSection(sid).catch((e) => {
        const ae = classify(e);
        if (ae.kind === 'notFound') {
          throw new AppError('notFound', 'このページのセクションは削除されています。「別の場所に保存」でページを書き出してください。', 'ESECTIONGONE', nb.repo.sectionDir(sid));
        }
        throw ae;
      });
      if (!findNode(sec.pages, page.id)) return this.conflictCopy(nb, entry, null);
    }
    const next: Page = {
      ...page,
      schemaVersion: 1,
      rev: (disk?.rev ?? 0) + 1,
      updatedAt: nowIso(),
      updatedBy: this.who,
      contentHash: hash,
    };
    await nb.repo.writePage(sid, next);
    nb.ownWrites.set(page.id, { rev: next.rev, hash });
    const node = findNode(nb.sections.get(sid)?.pages ?? [], page.id);
    if (!node || node.node.title !== page.title) {
      await this.mutSection(nb, sid, (s) => {
        const f = findNode(s.pages, page.id);
        if (f) f.node.title = page.title;
      });
      this.events.treeChanged?.(nb.id);
    }
    this.events.pageWritten?.(nb.id, sid, next);
    return { status: 'saved', rev: next.rev, contentHash: hash };
  }

  /** Never overwrite someone else's newer version: keep ours as a separate page. */
  private async conflictCopy(nb: OpenNb, entry: JournalEntry, disk: Page | null): Promise<SaveResult> {
    const { sectionId: sid, page } = entry;
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const label = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const stamp = label.replace(/[-: ]/g, '');
    const user = this.deps.identity.user.replace(/[^\w.-]/g, '_');
    const cf = path.join(nb.repo.conflictsDir, `${page.id}-${user}-${stamp}-${sha256(entry.token).slice(0, 6)}.json`);
    await atomicWrite(this.deps.fs, cf, toJson(entry), { ensureDir: nb.repo.dirOf(cf) });
    const copyId = randomUUID();
    const copyTitle = `${page.title || '無題'}（競合コピー ${this.deps.identity.user} ${label}）`;
    const copy: Page = { ...page, id: copyId, title: copyTitle, rev: 1, createdAt: nowIso(), updatedAt: nowIso(), updatedBy: this.who, contentHash: '' };
    copy.contentHash = pageHash(copy);
    await nb.repo.writePage(sid, copy);
    await this.mutSection(nb, sid, (s) => {
      const f = findNode(s.pages, page.id);
      const node = { id: copyId, title: copyTitle, children: [] };
      if (f) f.parent.splice(f.index + 1, 0, node);
      else s.pages.push(node);
    });
    this.events.treeChanged?.(nb.id);
    this.events.pageWritten?.(nb.id, sid, copy);
    return { status: 'conflict', copyPageId: copyId, copyTitle, disk };
  }

  /** Write every journal entry of a notebook (after reconnect / at startup). */
  async flushJournal(nb: OpenNb, notify: boolean): Promise<void> {
    const entries = await this.journal.list(nb.id);
    let recovered = 0;
    let conflicts = 0;
    await Promise.all(
      entries.map(async (e) => {
        const r = await this.enqueue(nb, e.page.id, () => this.writeFromJournal(nb, e.page.id));
        if (r.status === 'saved') recovered++;
        if (r.status === 'conflict') conflicts++;
      }),
    );
    if (notify && entries.length) this.events.recovery?.({ notebookId: nb.id, recovered, conflicts });
  }

  async retryNow(id: string): Promise<void> {
    const nb = this.get(id);
    if (!nb.manifest) {
      await this.tryLoad(nb);
      return;
    }
    await this.tickOne(nb);
    await this.flushJournal(nb, false);
  }

  /**
   * Forced sync (Shift+F9): re-check the connection now (not waiting for the 5 s tick),
   * write every page waiting in the local journal immediately (skipping retry back-off),
   * and re-read the notebook structure from the storage location.
   */
  async syncNow(id: string): Promise<SyncResult> {
    const nb = this.get(id);
    for (let i = 0; nb.busy && i < 400; i++) await new Promise((r) => setTimeout(r, 25)); // a tick is running
    const result = (over: Partial<SyncResult> = {}): SyncResult => ({
      connection: nb.connection,
      connectionDetail: nb.detail,
      written: 0,
      conflicts: 0,
      pending: nb.pending.size,
      treeChanged: false,
      ...over,
    });
    if (!nb.manifest) {
      const ok = await this.tryLoad(nb);
      return result({ treeChanged: ok });
    }
    nb.busy = true;
    let treeChanged = false;
    try {
      try {
        await this.deps.fs.stat(nb.repo.notebookFile);
        const s = await this.probeWritable(nb);
        this.setConnection(nb, s.state, s.detail);
      } catch (e) {
        const ae = classify(e);
        if (ae.kind === 'permission') this.setConnection(nb, 'readonly-permission', ae.message);
        else this.setConnection(nb, 'offline', `${ae.message}${ae.filePath ? ` — ${ae.filePath}` : ''}`);
      }
      if (nb.connection === 'offline') return result();
      treeChanged = await this.reloadTree(nb).catch((e) => {
        this.handleError(nb, e);
        return false;
      });
      if (nb.connection === 'online') {
        nb.lastHeartbeat = Date.now();
        await nb.lock.heartbeat().catch(() => undefined);
        const others = await nb.lock.otherSessions().catch(() => nb.otherSessions);
        if (JSON.stringify(others) !== JSON.stringify(nb.otherSessions)) {
          nb.otherSessions = others;
          this.events.notebookState?.(this.info(nb));
        }
      }
    } finally {
      nb.busy = false;
    }
    if (nb.connection !== 'online') return result({ treeChanged });
    const entries = await this.journal.list(nb.id);
    let conflicts = 0;
    await Promise.all(
      entries.map(async (e) => {
        const rt = nb.retry.get(e.page.id);
        if (rt?.timer) clearTimeout(rt.timer); // write now instead of waiting for the back-off
        if (rt) rt.timer = undefined;
        const r = await this.enqueue(nb, e.page.id, () => this.writeFromJournal(nb, e.page.id));
        if (r.status === 'conflict') conflicts++;
      }),
    );
    const pending = (await this.journal.list(nb.id)).length;
    return result({ written: Math.max(0, entries.length - pending - conflicts), conflicts, pending, treeChanged: treeChanged || conflicts > 0 });
  }

  /** Wait for in-flight saves. Returns the number of pages still only in the local journal. */
  async flushAll(): Promise<number> {
    for (const nb of this.nbs.values()) await Promise.allSettled([...nb.queues.values()]);
    let n = 0;
    for (const nb of this.nbs.values()) n += (await this.journal.list(nb.id)).length;
    return n;
  }

  // ---------------------------------------------------------------- assets

  async importAsset(id: string, data: Buffer, ext: string): Promise<string> {
    const nb = this.loaded(id);
    this.requireWritable(nb);
    const e = ext.toLowerCase().replace(/^\./, '');
    if (e && !/^[a-z0-9]{1,10}$/.test(e)) throw new AppError('invalid', '不正な拡張子です', 'EINVAL');
    const assetId = sha256(data) + (e ? `.${e}` : '');
    const target = path.join(nb.repo.assetsDir, assetId);
    await this.guarded(nb, async () => {
      if (!(await this.deps.fs.exists(target))) await atomicWrite(this.deps.fs, target, data, { tmpTag: this.deps.identity.instanceId.slice(0, 8), ensureDir: nb.repo.dirOf(target) });
    });
    return assetId;
  }

  assetPath(id: string, assetId: string): string {
    const nb = this.get(id);
    if (!/^[a-f0-9]{64}(\.[a-z0-9]{1,10})?$/.test(assetId)) throw new AppError('invalid', '不正なアセット ID です', 'EINVAL');
    return path.join(nb.repo.assetsDir, assetId);
  }

  async readAsset(id: string, assetId: string): Promise<Buffer> {
    const nb = this.get(id);
    const p = this.assetPath(id, assetId);
    return this.guarded(nb, () => this.deps.fs.readFile(p));
  }

  /** Read all pages of a notebook (for search indexing and backup). */
  async *iteratePages(id: string): AsyncGenerator<{ sectionId: string; page: Page }> {
    const nb = this.loaded(id);
    for (const sid of nb.manifest.sectionOrder) {
      const sec = nb.sections.get(sid);
      if (!sec) continue;
      for (const pid of allPageIds(sec.pages)) {
        const p = await nb.repo.readPage(sid, pid).catch(() => null);
        if (p) yield { sectionId: sid, page: p };
      }
    }
  }

  statPage(id: string, sid: string, pid: string) {
    const nb = this.loaded(id);
    return this.deps.fs.stat(nb.repo.pageFile(sid, pid));
  }

  isWritable(id: string) {
    return this.get(id).connection === 'online';
  }
}

const DEFAULT_TAGS = (): TagDef[] => [
  { id: randomUUID(), name: '重要', color: '#e03131' },
  { id: randomUUID(), name: 'To Do', color: '#1971c2' },
  { id: randomUUID(), name: '質問', color: '#9c36b5' },
  { id: randomUUID(), name: 'アイデア', color: '#f08c00' },
];

const README = `ShareNote notebook folder
=========================
This folder is a ShareNote notebook. Do not edit files while ShareNote has the notebook open.

notebook.json                     notebook name, section order, tag definitions
sections/<id>/section.json        section name, color, page tree (order / subpages)
sections/<id>/pages/<id>.json     page contents (canvas objects); *.prev = previous generation
assets/                           images and attached files (named by SHA-256)
.locks/                           who has the notebook / a page open (heartbeat files)
.conflicts/                       versions preserved when an edit conflict was detected

Recommendation for network shares: disable Windows "Offline Files" for this share.
`;
