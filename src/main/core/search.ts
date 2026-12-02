// Local full-text search. The index lives in memory in the main process and is
// cached on the local disk (%APPDATA%\ShareNote\index). Nothing leaves the machine.
// Japanese has no spaces, so CJK text is indexed as character bigrams.
import * as path from 'node:path';
import MiniSearch from 'minisearch';
import type { Page, SearchHit, SearchQuery } from '../../shared/types';
import { objectText } from '../../shared/pm';
import type { Fsx } from './fsx';
import { atomicWrite, mkdirParent, readJson, toJson } from './atomic';

interface ObjSummary {
  id: string;
  text: string;
  tags: string[];
}

interface Doc {
  id: string; // `${notebookId}:${pageId}`
  notebookId: string;
  sectionId: string;
  pageId: string;
  title: string;
  text: string;
  tags: string; // space separated tag ids
  rev: number;
  objects: ObjSummary[];
}

const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ가-힯]/;

export function tokenize(text: string): string[] {
  const out: string[] = [];
  const norm = text.normalize('NFKC').toLowerCase();
  // split into runs of CJK / word chars
  const re = /[\p{L}\p{N}_]+/gu;
  for (const m of norm.matchAll(re)) {
    const w = m[0];
    let buf = '';
    const flushCjk = (s: string) => {
      if (s.length === 1) out.push(s);
      for (let i = 0; i + 1 < s.length; i++) out.push(s.slice(i, i + 2));
    };
    let cjk = '';
    for (const ch of w) {
      if (CJK.test(ch)) {
        if (buf) {
          out.push(buf);
          buf = '';
        }
        cjk += ch;
      } else {
        if (cjk) {
          flushCjk(cjk);
          cjk = '';
        }
        buf += ch;
      }
    }
    if (buf) out.push(buf);
    if (cjk) flushCjk(cjk);
  }
  return out;
}

function makeIndex() {
  return new MiniSearch<Doc>({
    fields: ['title', 'text'],
    storeFields: ['notebookId', 'sectionId', 'pageId', 'title', 'text', 'tags', 'objects', 'rev'],
    tokenize,
    processTerm: (t) => t,
    searchOptions: { boost: { title: 3 }, prefix: (t) => !CJK.test(t) && t.length > 1, combineWith: 'AND', tokenize },
  });
}

export function pageToDoc(notebookId: string, sectionId: string, page: Page): Doc {
  const objects = page.objects.map((o) => ({ id: o.id, text: objectText(o), tags: o.tags ?? [] }));
  const tags = new Set(objects.flatMap((o) => o.tags));
  return {
    id: `${notebookId}:${page.id}`,
    notebookId,
    sectionId,
    pageId: page.id,
    title: page.title,
    text: objects.map((o) => o.text).filter(Boolean).join('\n'),
    tags: [...tags].join(' '),
    rev: page.rev,
    objects,
  };
}

function snippetOf(text: string, query: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const q = query.trim().toLowerCase();
  if (!q) return flat.slice(0, 120);
  const words = q.split(/\s+/);
  const lower = flat.toLowerCase();
  let at = -1;
  for (const w of words) {
    at = lower.indexOf(w);
    if (at >= 0) break;
  }
  if (at < 0) return flat.slice(0, 120);
  const start = Math.max(0, at - 40);
  return (start > 0 ? '…' : '') + flat.slice(start, start + 140) + (start + 140 < flat.length ? '…' : '');
}

export interface NameLookup {
  notebookName(id: string): string;
  sectionName(nbId: string, sid: string): string;
}

export class SearchIndex {
  private idx = makeIndex();
  private docs = new Map<string, Doc>();
  private dirty = new Set<string>();
  private persistTimer?: NodeJS.Timeout;

  constructor(private localFs: Fsx, private dir: string) {}

  private cacheFile(nbId: string) {
    return path.join(this.dir, `${nbId}.json`);
  }

  upsert(notebookId: string, sectionId: string, page: Page) {
    const d = pageToDoc(notebookId, sectionId, page);
    if (this.docs.has(d.id)) this.idx.discard(d.id);
    this.idx.add(d);
    this.docs.set(d.id, d);
    this.markDirty(notebookId);
  }

  remove(notebookId: string, pageIds: string[]) {
    for (const pid of pageIds) {
      const id = `${notebookId}:${pid}`;
      if (this.docs.has(id)) {
        this.idx.discard(id);
        this.docs.delete(id);
      }
    }
    this.markDirty(notebookId);
  }

  dropNotebook(notebookId: string) {
    for (const [id, d] of this.docs) {
      if (d.notebookId === notebookId) {
        this.idx.discard(id);
        this.docs.delete(id);
      }
    }
  }

  private markDirty(nbId: string) {
    this.dirty.add(nbId);
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.persist();
    }, 3000);
  }

  async persist() {
    const ids = [...this.dirty];
    this.dirty.clear();
    for (const nbId of ids) {
      const docs = [...this.docs.values()].filter((d) => d.notebookId === nbId);
      const f = this.cacheFile(nbId);
      await atomicWrite(this.localFs, f, toJson({ version: 1, docs }), { ensureDir: mkdirParent(this.localFs, f) }).catch(() => undefined);
    }
  }

  /** Load the cached index for a notebook (fast start), returns cached revs by page id. */
  async loadCache(nbId: string): Promise<Map<string, number>> {
    const revs = new Map<string, number>();
    try {
      const c = await readJson<{ version: number; docs: Doc[] }>(this.localFs, this.cacheFile(nbId));
      for (const d of c.docs) {
        if (this.docs.has(d.id)) this.idx.discard(d.id);
        this.idx.add(d);
        this.docs.set(d.id, d);
        revs.set(d.pageId, d.rev);
      }
    } catch {
      /* no cache */
    }
    return revs;
  }

  hasPage(nbId: string, pid: string) {
    return this.docs.has(`${nbId}:${pid}`);
  }

  search(q: SearchQuery, names: NameLookup, limit = 200): SearchHit[] {
    const text = q.text.trim();
    const sc = q.scope;
    const inScope = (d: Doc) => {
      if (sc.type === 'all') return true;
      if (d.notebookId !== sc.notebookId) return false;
      if (sc.type === 'notebook') return true;
      if (d.sectionId !== sc.sectionId) return false;
      if (sc.type === 'section') return true;
      return d.pageId === sc.pageId;
    };
    const hits: SearchHit[] = [];
    const tokens = text ? tokenize(text) : [];
    const lowerWords = text.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
    const objectMatches = (d: Doc) =>
      d.objects
        .filter((o) => {
          if (q.tagId && !o.tags.includes(q.tagId)) return false;
          if (!lowerWords.length) return true;
          const t = o.text.normalize('NFKC').toLowerCase();
          return lowerWords.every((w) => t.includes(w));
        })
        .map((o) => o.id);

    const push = (d: Doc, score: number) => {
      hits.push({
        notebookId: d.notebookId,
        notebookName: names.notebookName(d.notebookId),
        sectionId: d.sectionId,
        sectionName: names.sectionName(d.notebookId, d.sectionId),
        pageId: d.pageId,
        pageTitle: d.title,
        snippet: snippetOf(d.text || d.title, text),
        objectIds: objectMatches(d),
        score,
      });
    };

    if (!tokens.length) {
      if (!q.tagId) return [];
      for (const d of this.docs.values()) {
        if (!inScope(d)) continue;
        if (!d.tags.split(' ').includes(q.tagId)) continue;
        push(d, 1);
      }
      return hits.slice(0, limit);
    }
    const res = this.idx.search(text, { filter: (r) => inScope(this.docs.get(r.id as string)!) });
    for (const r of res) {
      const d = this.docs.get(r.id as string);
      if (!d) continue;
      if (q.tagId && !d.tags.split(' ').includes(q.tagId)) continue;
      // bigram AND search can produce false positives across word boundaries: confirm by substring
      const hay = `${d.title}\n${d.text}`.normalize('NFKC').toLowerCase();
      if (!lowerWords.every((w) => hay.includes(w))) continue;
      push(d, r.score);
      if (hits.length >= limit) break;
    }
    return hits;
  }
}
