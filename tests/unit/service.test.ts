import { describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { NotebookService } from '../../src/main/core/service';
import { createRealFs } from '../../src/main/core/fsx';
import type { Page, SaveStatusEvent, TextObject } from '../../src/shared/types';
import { FaultyFs, identity, tmpDir } from '../helpers';

export async function makeService(storage: FaultyFs, name = 'alice', userData?: string) {
  const ud = userData ?? (await tmpDir('sn-ud-'));
  const svc = new NotebookService({ fs: storage, localFs: createRealFs(), userDataDir: ud, identity: identity(name), retryDelaysMs: [50, 100, 200] });
  await svc.init();
  return { svc, ud };
}

function textPage(p: Page, text: string): Page {
  const o = p.objects[0] as TextObject;
  return { ...p, objects: [{ ...o, doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } }] };
}

async function firstPage(svc: NotebookService, nbId: string) {
  const t = svc.getTree(nbId);
  const sid = t.sections[0].id;
  const pid = t.sections[0].pages[0].id;
  const { page } = await svc.getPage(nbId, sid, pid);
  return { sid, pid, page };
}

const until = async (fn: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timeout waiting for condition');
};

describe('NotebookService structure', () => {
  it('creates notebook / sections / pages / subpages and persists them', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc, ud } = await makeService(fs);
    const info = await svc.createNotebook(root, 'テスト');
    expect(info.connection).toBe('online');
    const { sectionId } = await svc.createSection(info.id, '会議');
    const { pageId: p1 } = await svc.createPage(info.id, sectionId, 'A', null);
    const { pageId: p2 } = await svc.createPage(info.id, sectionId, 'B', p1); // subpage of A
    await svc.renamePage(info.id, sectionId, p2, 'B2');
    await svc.updateSection(info.id, sectionId, { name: '会議メモ' });
    const { pageId: p3 } = await svc.duplicatePage(info.id, sectionId, p1);
    await svc.stop();

    // reopen in a fresh service: everything is on disk
    const { svc: svc2 } = await makeService(fs, 'alice', ud);
    const t = svc2.getTree(info.id);
    const sec = t.sections.find((s) => s.id === sectionId)!;
    expect(sec.name).toBe('会議メモ');
    expect(sec.pages.map((p) => p.title)).toEqual(['無題のページ', 'A', 'A（コピー）']);
    expect(sec.pages[1].children[0]).toMatchObject({ id: p2, title: 'B2' });
    expect(sec.pages[2].id).toBe(p3);
    const files = await fsp.readdir(path.join(info.path, 'sections', sectionId, 'pages'));
    expect(files.filter((f) => f.endsWith('.json')).length).toBe(4);
    await svc2.stop();
  });

  it('moves pages within and across sections, reorders and deletes', async () => {
    const root = await tmpDir();
    const { svc } = await makeService(new FaultyFs());
    const nb = await svc.createNotebook(root, 'N');
    const s1 = svc.getTree(nb.id).sections[0].id;
    const { sectionId: s2 } = await svc.createSection(nb.id, 'S2');
    const { pageId: a } = await svc.createPage(nb.id, s1, 'A', null);
    const { pageId: b } = await svc.createPage(nb.id, s1, 'B', a);
    // move A (with subpage B) to S2
    await svc.movePage(nb.id, s1, a, s2, null, 0);
    let t = svc.getTree(nb.id);
    expect(t.sections[0].pages.map((p) => p.id)).not.toContain(a);
    expect(t.sections[1].pages[0]).toMatchObject({ id: a, children: [{ id: b }] });
    expect((await svc.getPage(nb.id, s2, b)).page.title).toBe('B');
    await expect(svc.getPage(nb.id, s1, b)).rejects.toMatchObject({ kind: 'notFound' });
    // cannot move into own descendant
    await expect(svc.movePage(nb.id, s2, a, s2, b, 0)).rejects.toMatchObject({ kind: 'invalid' });
    // outdent B to top level after A
    await svc.movePage(nb.id, s2, b, s2, null, 2);
    t = svc.getTree(nb.id);
    expect(t.sections[1].pages.map((p) => p.title)).toEqual(['A', '無題のページ', 'B']);
    expect(t.sections[1].pages[0].children).toEqual([]);
    await svc.reorderSections(nb.id, [s2, s1]);
    expect(svc.getTree(nb.id).manifest.sectionOrder).toEqual([s2, s1]);
    await svc.deleteSection(nb.id, s1);
    expect(svc.getTree(nb.id).sections.map((s) => s.id)).toEqual([s2]);
    await expect(fsp.stat(path.join(nb.path, 'sections', s1))).rejects.toThrow();
    await svc.deletePage(nb.id, s2, a);
    expect(svc.getTree(nb.id).sections[0].pages.find((p) => p.id === a)).toBeUndefined();
    await svc.stop();
  });
});

describe('page depth limit (top level = 1, max 3)', () => {
  it('rejects creating or moving pages deeper than level 3', async () => {
    const root = await tmpDir();
    const { svc } = await makeService(new FaultyFs());
    const nb = await svc.createNotebook(root, 'N');
    const sid = svc.getTree(nb.id).sections[0].id;
    const { pageId: l1 } = await svc.createPage(nb.id, sid, 'L1', null);
    const { pageId: l2 } = await svc.createPage(nb.id, sid, 'L2', l1);
    const { pageId: l3 } = await svc.createPage(nb.id, sid, 'L3', l2);
    await expect(svc.createPage(nb.id, sid, 'L4', l3)).rejects.toMatchObject({ kind: 'invalid', code: 'EDEPTH' });
    // no orphan page file left by the rejected create
    const files = (await fsp.readdir(path.join(nb.path, 'sections', sid, 'pages'))).filter((f) => f.endsWith('.json'));
    expect(files.length).toBe(4);
    // a sibling at level 3 is fine
    await svc.createPage(nb.id, sid, 'L3b', l2);
    // moving the L1 subtree (3 levels) under another page would make 4 levels
    const { pageId: other } = await svc.createPage(nb.id, sid, 'Other', null);
    await expect(svc.movePage(nb.id, sid, l1, sid, other, 0)).rejects.toMatchObject({ code: 'EDEPTH' });
    // ... also across sections
    const { sectionId: s2, pageId: s2page } = await svc.createSection(nb.id, 'S2');
    await expect(svc.movePage(nb.id, sid, l1, s2, s2page, 0)).rejects.toMatchObject({ code: 'EDEPTH' });
    // L2 subtree (2 levels) under a top-level page is fine
    await svc.movePage(nb.id, sid, l2, sid, other, 0);
    expect(svc.getTree(nb.id).sections[0].pages.find((p) => p.id === other)!.children[0].id).toBe(l2);
    await svc.stop();
  });
});

describe('saving', () => {
  it('saves pages with increasing revisions and removes the journal entry', async () => {
    const root = await tmpDir();
    const { svc } = await makeService(new FaultyFs());
    const nb = await svc.createNotebook(root, 'N');
    const { sid, page } = await firstPage(svc, nb.id);
    const r1 = await svc.savePage(nb.id, sid, textPage(page, 'hello'), page.rev);
    expect(r1).toMatchObject({ status: 'saved', rev: 2 });
    // renderer may still send the old base rev before it saw the event: must not be a conflict
    const r2 = await svc.savePage(nb.id, sid, textPage(page, 'hello world'), page.rev);
    expect(r2).toMatchObject({ status: 'saved', rev: 3 });
    expect(await svc.journal.list(nb.id)).toEqual([]);
    const disk = JSON.parse(await fsp.readFile(path.join(nb.path, 'sections', sid, 'pages', `${page.id}.json`), 'utf8'));
    expect(disk.rev).toBe(3);
    expect(JSON.stringify(disk.objects)).toContain('hello world');
    await svc.stop();
  });

  it('keeps the edit in the journal on ENOSPC and retries automatically', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc } = await makeService(fs);
    const events: SaveStatusEvent[] = [];
    svc.on('saveStatus', (e) => events.push(e));
    const nb = await svc.createNotebook(root, 'N');
    const { sid, page } = await firstPage(svc, nb.id);
    fs.faults.push({ op: 'writeFileSync', code: 'ENOSPC', match: /pages/, times: 2 });
    const r = await svc.savePage(nb.id, sid, textPage(page, 'precious'), page.rev);
    expect(r).toMatchObject({ status: 'pending', error: { kind: 'noSpace' } });
    expect((await svc.journal.list(nb.id)).length).toBe(1);
    await until(() => events.some((e) => e.state === 'saved'));
    expect(await svc.journal.list(nb.id)).toEqual([]);
    expect((await svc.getPage(nb.id, sid, page.id)).page.rev).toBe(2);
    await svc.stop();
  });

  it('goes read-only when the share disconnects, and writes the journal back on reconnect', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc } = await makeService(fs);
    const nb = await svc.createNotebook(root, 'N');
    const { sid, page } = await firstPage(svc, nb.id);
    fs.offline = true;
    const r = await svc.savePage(nb.id, sid, textPage(page, 'while dropping'), page.rev);
    expect(r.status).toBe('pending');
    expect(svc.list()[0].connection).toBe('offline');
    await expect(svc.createPage(nb.id, sid, 'x', null)).rejects.toMatchObject({ kind: 'readOnly' });
    // unsaved edit is still visible from the journal
    expect((await svc.getPage(nb.id, sid, page.id)).fromJournal).toBe(true);
    fs.offline = false;
    await svc.tick();
    expect(svc.list()[0].connection).toBe('online');
    await until(async () => (await svc.journal.list(nb.id)).length === 0);
    const { page: p2, fromJournal } = await svc.getPage(nb.id, sid, page.id);
    expect(fromJournal).toBe(false);
    expect(JSON.stringify(p2.objects)).toContain('while dropping');
    await svc.stop();
  });

  it('never re-creates a vanished notebook folder (moved / share remounted) and recovers when it returns', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc } = await makeService(fs);
    const nb = await svc.createNotebook(root, 'N');
    const { sid, page } = await firstPage(svc, nb.id);
    const away = `${nb.path}.away`;
    await fsp.rename(nb.path, away);
    // heartbeat, page lease, save and structure change all hit the missing folder
    await svc.tick();
    expect(svc.list()[0].connection).toBe('offline');
    const r = await svc.savePage(nb.id, sid, textPage(page, 'typed while gone'), page.rev);
    expect(r.status).toBe('pending');
    await svc.acquirePage(nb.id, page.id, false);
    await svc.tick();
    await expect(fsp.stat(nb.path)).rejects.toMatchObject({ code: 'ENOENT' });
    await fsp.rename(away, nb.path);
    await svc.tick();
    expect(svc.list()[0].connection).toBe('online');
    await until(async () => (await svc.journal.list(nb.id)).length === 0);
    expect(JSON.stringify((await svc.getPage(nb.id, sid, page.id)).page.objects)).toContain('typed while gone');
    await svc.stop();
  });

  it('detects read-only permission at open', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc, ud } = await makeService(fs);
    const nb = await svc.createNotebook(root, 'N');
    await svc.stop();
    fs.faults.push({ op: 'writeFileSync', code: 'EACCES' });
    const { svc: s2 } = await makeService(fs, 'alice', ud);
    expect(s2.list()[0].connection).toBe('readonly-permission');
    void nb;
    await s2.stop();
  });

  it('two users editing the same page: no overwrite, a conflict copy keeps both', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc: alice } = await makeService(fs, 'alice');
    const nb = await alice.createNotebook(root, 'Shared');
    const { svc: bob } = await makeService(fs, 'bob');
    await bob.openNotebook(nb.path);
    const { sid, page } = await firstPage(alice, nb.id);
    const pb = (await bob.getPage(nb.id, sid, page.id)).page;

    expect(await alice.savePage(nb.id, sid, textPage(page, 'alice text'), page.rev)).toMatchObject({ status: 'saved' });
    const rb = await bob.savePage(nb.id, sid, textPage(pb, 'bob text'), pb.rev);
    expect(rb.status).toBe('conflict');
    if (rb.status !== 'conflict') return;
    // original holds alice's version, copy holds bob's version
    expect(JSON.stringify((await alice.getPage(nb.id, sid, page.id)).page.objects)).toContain('alice text');
    const copy = (await bob.getPage(nb.id, sid, rb.copyPageId)).page;
    expect(JSON.stringify(copy.objects)).toContain('bob text');
    expect(copy.title).toContain('競合コピー');
    expect((await fsp.readdir(path.join(nb.path, '.conflicts'))).length).toBe(1);
    await alice.refreshTree(nb.id);
    expect(alice.getTree(nb.id).sections[0].pages.map((p) => p.id)).toContain(rb.copyPageId);
    await alice.stop();
    await bob.stop();
  });

  it('simultaneous saves of one page from two instances: one wins, the other becomes a copy', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc: a } = await makeService(fs, 'alice');
    const nb = await a.createNotebook(root, 'Shared');
    const { svc: b } = await makeService(fs, 'bob');
    await b.openNotebook(nb.path);
    const { sid, page } = await firstPage(a, nb.id);
    const results = await Promise.all([a.savePage(nb.id, sid, textPage(page, 'A!'), page.rev), b.savePage(nb.id, sid, textPage(page, 'B!'), page.rev)]);
    expect(results.map((r) => r.status).sort()).toEqual(['conflict', 'saved']);
    const t = await a.refreshTree(nb.id);
    expect(t.sections[0].pages.length).toBe(2);
    await a.stop();
    await b.stop();
  });

  it('concurrent structural edits from two instances are merged', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc: a } = await makeService(fs, 'alice');
    const nb = await a.createNotebook(root, 'Shared');
    const { svc: b } = await makeService(fs, 'bob');
    await b.openNotebook(nb.path);
    const sid = a.getTree(nb.id).sections[0].id;
    await Promise.all([a.createPage(nb.id, sid, 'from alice', null), b.createPage(nb.id, sid, 'from bob', null), a.createSection(nb.id, 'SA'), b.createSection(nb.id, 'SB')]);
    const t = await a.refreshTree(nb.id);
    expect(t.sections.map((s) => s.name).sort()).toEqual(['SA', 'SB', '新しいセクション']);
    expect(t.sections[0].pages.map((p) => p.title).sort()).toEqual(['from alice', 'from bob', '無題のページ']);
    await a.stop();
    await b.stop();
  });

  it('recovers journal entries left by a crashed previous run', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc, ud } = await makeService(fs);
    const nb = await svc.createNotebook(root, 'N');
    const { sid, page } = await firstPage(svc, nb.id);
    // simulate: journal written, process died before the notebook write
    await svc.journal.put({ notebookId: nb.id, notebookPath: nb.path, sectionId: sid, baseRev: page.rev, page: textPage(page, 'crash survivor'), savedAt: new Date().toISOString(), token: randomUUID() });
    // (no stop(): simulate crash)
    const { svc: s2 } = await makeService(fs, 'alice', ud);
    let notice: unknown = null;
    s2.on('recovery', (n) => (notice = n));
    await until(async () => (await s2.journal.list(nb.id)).length === 0);
    expect(JSON.stringify((await s2.getPage(nb.id, sid, page.id)).page.objects)).toContain('crash survivor');
    void notice;
    await s2.stop();
  });
});

describe('locks', () => {
  it('reports other sessions and page leases; force takeover works', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc: a } = await makeService(fs, 'alice');
    const nb = await a.createNotebook(root, 'Shared');
    const { svc: b } = await makeService(fs, 'bob');
    await b.openNotebook(nb.path);
    const others = await a.otherSessions(nb.id);
    expect(others.map((o) => o.user)).toEqual(['bob']);
    const pid = a.getTree(nb.id).sections[0].pages[0].id;
    expect(await a.acquirePage(nb.id, pid, false)).toEqual({ ok: true });
    const lb = await b.acquirePage(nb.id, pid, false);
    expect(lb.ok).toBe(false);
    expect(lb.lockedBy?.user).toBe('alice');
    expect((await b.acquirePage(nb.id, pid, true)).ok).toBe(true);
    await a.releasePage(nb.id, pid); // must not delete bob's lease
    expect((await a.acquirePage(nb.id, pid, false)).ok).toBe(false);
    await a.stop();
    await b.stop();
  });
});

describe('forced sync (Shift+F9)', () => {
  it('reports offline, then writes the journal immediately once reachable (no tick needed)', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc } = await makeService(fs);
    const nb = await svc.createNotebook(root, 'N');
    const { sid, page } = await firstPage(svc, nb.id);
    fs.offline = true;
    expect((await svc.savePage(nb.id, sid, textPage(page, 'offline edit'), page.rev)).status).toBe('pending');
    expect(await svc.syncNow(nb.id)).toMatchObject({ connection: 'offline', pending: 1, written: 0 });
    fs.offline = false;
    expect(await svc.syncNow(nb.id)).toMatchObject({ connection: 'online', written: 1, pending: 0, conflicts: 0 });
    expect(await svc.journal.list(nb.id)).toEqual([]);
    expect(JSON.stringify((await svc.getPage(nb.id, sid, page.id)).page.objects)).toContain('offline edit');
    await svc.stop();
  });

  it('skips the retry back-off of a failed write', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const ud = await tmpDir('sn-ud-');
    const svc = new NotebookService({ fs, localFs: createRealFs(), userDataDir: ud, identity: identity(), retryDelaysMs: [600000] });
    await svc.init();
    const nb = await svc.createNotebook(root, 'N');
    const { sid, page } = await firstPage(svc, nb.id);
    fs.faults.push({ op: 'writeFileSync', code: 'ENOSPC', match: /pages/, times: 1 });
    expect((await svc.savePage(nb.id, sid, textPage(page, 'after full disk'), page.rev)).status).toBe('pending');
    const t0 = Date.now();
    expect(await svc.syncNow(nb.id)).toMatchObject({ connection: 'online', written: 1, pending: 0 });
    expect(Date.now() - t0).toBeLessThan(5000); // did not wait for the 10-minute back-off
    expect((await svc.getPage(nb.id, sid, page.id)).page.rev).toBe(2);
    await svc.stop();
  });

  it("picks up another instance's structure changes immediately", async () => {
    const root = await tmpDir();
    const a = await makeService(new FaultyFs(), 'alice');
    const nb = await a.svc.createNotebook(root, 'N');
    const b = await makeService(new FaultyFs(), 'bob');
    await b.svc.openNotebook(nb.path);
    const sid = b.svc.getTree(nb.id).sections[0].id;
    const { pageId } = await b.svc.createPage(nb.id, sid, 'from bob', null);
    expect(await a.svc.syncNow(nb.id)).toMatchObject({ connection: 'online', treeChanged: true });
    expect(JSON.stringify(a.svc.getTree(nb.id))).toContain(pageId);
    expect((await a.svc.syncNow(nb.id)).treeChanged).toBe(false);
    await a.svc.stop();
    await b.svc.stop();
  });
});
