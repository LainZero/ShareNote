// On-disk layout of one notebook folder and revision-checked reads/writes.
//
// <name>.sharenote/
//   notebook.json
//   sections/<sectionId>/section.json
//   sections/<sectionId>/pages/<pageId>.json (+ .prev)
//   assets/<sha256>.<ext>
//   .locks/  .conflicts/  README.txt
import * as path from 'node:path';
import type { NotebookManifest, Page, PageNode, SectionManifest } from '../../shared/types';
import type { Fsx } from './fsx';
import { AppError, classify } from './errors';
import { replaceBannedFontsInPage } from '../../shared/fonts';
import { atomicWrite, readJsonWithFallback, sha256, toJson } from './atomic';

export const NOTEBOOK_FILE = 'notebook.json';
export const NOTEBOOK_EXT = '.sharenote';
const MUTEX_STALE_MS = 20000;
const MUTEX_WAIT_MS = 30000;

/**
 * Create `dir` inside a notebook folder, but only if the notebook folder itself still exists.
 * A recursive mkdir would otherwise silently re-create an empty notebook at the old path
 * after a disconnect / move / delete, and later writes would land in that empty copy.
 */
export async function mkdirInside(fs: Fsx, root: string, dir: string): Promise<void> {
  try {
    const st = await fs.stat(root);
    if (!st.isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOENT' });
  } catch (e) {
    const ae = classify(e, root);
    if (ae.kind === 'notFound') {
      throw new AppError('offline', `ノートブックフォルダーが見つかりません（切断・移動・削除の可能性）: ${root}`, 'ENOROOT', root);
    }
    throw ae;
  }
  await fs.mkdir(dir);
}

export function pageHash(p: Pick<Page, 'title' | 'objects'>): string {
  return sha256(JSON.stringify({ t: p.title, o: p.objects }));
}

export class NotebookRepo {
  constructor(
    public fs: Fsx,
    public root: string,
    private tmpTag: string,
  ) {}

  get notebookFile() {
    return path.join(this.root, NOTEBOOK_FILE);
  }
  sectionDir(sid: string) {
    return path.join(this.root, 'sections', sid);
  }
  sectionFile(sid: string) {
    return path.join(this.sectionDir(sid), 'section.json');
  }
  pageFile(sid: string, pid: string) {
    return path.join(this.sectionDir(sid), 'pages', `${pid}.json`);
  }
  get assetsDir() {
    return path.join(this.root, 'assets');
  }
  get conflictsDir() {
    return path.join(this.root, '.conflicts');
  }

  async readManifest(): Promise<NotebookManifest> {
    const { value } = await readJsonWithFallback<NotebookManifest>(this.fs, this.notebookFile);
    if (!value || typeof value.id !== 'string' || !Array.isArray(value.sectionOrder)) {
      throw new AppError('corrupt', 'notebook.json の形式が正しくありません', 'EFORMAT', this.notebookFile);
    }
    value.tagDefinitions ??= [];
    return value;
  }

  async readSection(sid: string): Promise<SectionManifest> {
    const { value } = await readJsonWithFallback<SectionManifest>(this.fs, this.sectionFile(sid));
    if (!value || !Array.isArray(value.pages)) {
      throw new AppError('corrupt', 'section.json の形式が正しくありません', 'EFORMAT', this.sectionFile(sid));
    }
    return value;
  }

  /** null when the page file does not exist. */
  async readPage(sid: string, pid: string): Promise<Page | null> {
    try {
      const { value } = await readJsonWithFallback<Page>(this.fs, this.pageFile(sid, pid));
      // Yu fonts are not used: older pages open with Meiryo instead (written to disk on the page's next save)
      return value && Array.isArray(value.objects) ? replaceBannedFontsInPage(value) : value;
    } catch (e) {
      const ae = classify(e, this.pageFile(sid, pid));
      if (ae.kind === 'notFound') return null;
      throw ae;
    }
  }

  /** ensureDir callback for files inside this notebook (never re-creates the root). */
  dirOf(file: string) {
    return () => mkdirInside(this.fs, this.root, path.dirname(file));
  }

  async writeManifest(m: NotebookManifest) {
    await atomicWrite(this.fs, this.notebookFile, toJson(m), { keepPrev: true, tmpTag: this.tmpTag });
  }
  async writeSection(s: SectionManifest) {
    const f = this.sectionFile(s.id);
    await atomicWrite(this.fs, f, toJson(s), { keepPrev: true, tmpTag: this.tmpTag, ensureDir: this.dirOf(f) });
  }
  async writePage(sid: string, p: Page) {
    const f = this.pageFile(sid, p.id);
    await atomicWrite(this.fs, f, toJson(p), { keepPrev: true, tmpTag: this.tmpTag, ensureDir: this.dirOf(f) });
  }

  async deletePageFiles(sid: string, pid: string) {
    for (const f of [this.pageFile(sid, pid), `${this.pageFile(sid, pid)}.prev`]) {
      try {
        await this.fs.unlink(f);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw classify(e, f);
      }
    }
  }

  /**
   * Read-modify-write of a structure file with optimistic revision check.
   * Re-reads the latest version and re-applies the operation, so concurrent
   * structural edits from other instances are merged instead of overwritten.
   */
  private async mutate<T extends { rev: number }, R>(
    lockName: string,
    read: () => Promise<T>,
    write: (v: T) => Promise<void>,
    fn: (draft: T) => R,
  ): Promise<{ value: T; result: R }> {
    return this.withMutex(lockName, async () => {
      const cur = await read();
      const draft = structuredClone(cur);
      const result = fn(draft);
      draft.rev = cur.rev + 1;
      await write(draft);
      return { value: draft, result };
    });
  }

  /**
   * Cross-instance mutex: exclusive create of a lock file (O_EXCL is atomic on the
   * SMB server). A lock whose content does not change for MUTEX_STALE_MS (measured
   * with our clock) is treated as abandoned (crashed holder) and broken.
   */
  async withMutex<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const file = path.join(this.root, '.locks', `mutex-${name}.lock`);
    const token = `${this.tmpTag}-${Math.random().toString(36).slice(2)}`;
    const start = Date.now();
    let seen: { body: string; at: number } | null = null;
    await mkdirInside(this.fs, this.root, path.dirname(file));
    for (;;) {
      try {
        await this.fs.writeFileSync(file, Buffer.from(JSON.stringify({ token, at: new Date().toISOString() })), 'wx');
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw classify(e, file);
      }
      const body = await this.fs.readFile(file).then((b) => b.toString('utf8'), () => '');
      if (!seen || seen.body !== body) seen = { body, at: Date.now() };
      else if (Date.now() - seen.at > MUTEX_STALE_MS) {
        await this.fs.unlink(file).catch(() => undefined);
        seen = null;
        continue;
      }
      if (Date.now() - start > MUTEX_WAIT_MS) {
        throw new AppError('busy', '他のユーザーが構造を変更中のため、しばらく待ってからもう一度お試しください。', 'ELOCKED', file);
      }
      await new Promise((r) => setTimeout(r, 30 + Math.random() * 120));
    }
    try {
      return await fn();
    } finally {
      const body = await this.fs.readFile(file).then((b) => b.toString('utf8'), () => '');
      if (body.includes(token)) await this.fs.unlink(file).catch(() => undefined);
    }
  }

  mutateManifest<R>(fn: (m: NotebookManifest) => R) {
    return this.mutate(
      'notebook',
      () => this.readManifest(),
      (m) => {
        m.updatedAt = new Date().toISOString();
        return this.writeManifest(m);
      },
      fn,
    );
  }

  mutateSection<R>(sid: string, fn: (s: SectionManifest) => R) {
    return this.mutate(
      `section-${sid}`,
      () => this.readSection(sid),
      (s) => this.writeSection(s),
      fn,
    );
  }
}

// ---------- page tree helpers ----------

export function findNode(nodes: PageNode[], id: string): { node: PageNode; parent: PageNode[]; index: number } | null {
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].id === id) return { node: nodes[i], parent: nodes, index: i };
    const r = findNode(nodes[i].children, id);
    if (r) return r;
  }
  return null;
}

export function detachNode(nodes: PageNode[], id: string): PageNode | null {
  const f = findNode(nodes, id);
  if (!f) return null;
  f.parent.splice(f.index, 1);
  return f.node;
}

export function collectIds(n: PageNode): string[] {
  return [n.id, ...n.children.flatMap(collectIds)];
}

export function allPageIds(nodes: PageNode[]): string[] {
  return nodes.flatMap(collectIds);
}

export function insertNode(nodes: PageNode[], node: PageNode, parentId: string | null, index: number) {
  let list = nodes;
  if (parentId) {
    const p = findNode(nodes, parentId);
    if (!p) throw new AppError('notFound', '移動先の親ページが見つかりません', 'ENOENT');
    list = p.node.children;
  }
  const i = Math.max(0, Math.min(index, list.length));
  list.splice(i, 0, node);
}
