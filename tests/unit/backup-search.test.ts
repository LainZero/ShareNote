import { describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import yazl from 'yazl';
import { createWriteStream } from 'node:fs';
import { BackupService } from '../../src/main/core/backup';
import { SearchIndex, tokenize } from '../../src/main/core/search';
import { createRealFs } from '../../src/main/core/fsx';
import type { Page, TextObject } from '../../src/shared/types';
import { FaultyFs, tmpDir } from '../helpers';
import { makeService } from './service.test';

function withText(p: Page, text: string, tags: string[] = []): Page {
  const o = p.objects[0] as TextObject;
  return { ...p, objects: [{ ...o, tags, doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } }] };
}

describe('backup / restore', () => {
  it('creates verified generations, prunes, restores as new and replaces', async () => {
    const root = await tmpDir();
    const bdir = await tmpDir('sn-bk-');
    const fs = new FaultyFs();
    const { svc } = await makeService(fs);
    const nb = await svc.createNotebook(root, 'バックアップ');
    const t = svc.getTree(nb.id);
    const sid = t.sections[0].id;
    const pid = t.sections[0].pages[0].id;
    const page = (await svc.getPage(nb.id, sid, pid)).page;
    await svc.importAsset(nb.id, Buffer.from('fake image bytes'), 'png');
    await svc.savePage(nb.id, sid, withText(page, 'version one'), page.rev);

    const bk = new BackupService(fs, 'alice@pc', 'test1234');
    const r1 = await bk.backup(nb.path, { backupDir: bdir, keep: 2 });
    expect(r1.warnings).toEqual([]);
    await new Promise((r) => setTimeout(r, 1100)); // distinct timestamp
    const p2 = (await svc.getPage(nb.id, sid, pid)).page;
    await svc.savePage(nb.id, sid, withText(p2, 'version two'), p2.rev);
    await bk.backup(nb.path, { backupDir: bdir, keep: 2 });
    await new Promise((r) => setTimeout(r, 1100));
    await bk.backup(nb.path, { backupDir: bdir, keep: 2 });
    const list = await bk.list(bdir, 'バックアップ');
    expect(list.length).toBe(2); // pruned to 2 generations
    expect(list.every((e) => e.notebookId === nb.id && e.pageCount === 1)).toBe(true);
    await expect(fsp.stat(r1.file)).rejects.toThrow(); // oldest removed

    // restore the oldest remaining (version two) as a new notebook
    const parent = await tmpDir('sn-restore-');
    const newRoot = await bk.restoreAsNew(list[1].file, parent);
    const { svc: s2 } = await makeService(fs, 'alice');
    const info = await s2.openNotebook(newRoot);
    expect(info.id).not.toBe(nb.id);
    const rp = (await s2.getPage(info.id, sid, pid)).page;
    expect(JSON.stringify(rp.objects)).toContain('version two');
    expect((await fsp.readdir(path.join(newRoot, 'assets'))).length).toBe(1);
    await s2.stop();

    // replace the original with the backup
    const p3 = (await svc.getPage(nb.id, sid, pid)).page;
    await svc.savePage(nb.id, sid, withText(p3, 'version three (bad edit)'), p3.rev);
    await svc.closeNotebook(nb.id, false);
    await bk.restoreReplace(list[0].file, nb.path, nb.id);
    const reopened = await svc.openNotebook(nb.path);
    const rr = (await svc.getPage(reopened.id, sid, pid)).page;
    expect(JSON.stringify(rr.objects)).toContain('version two');
    await svc.stop();
  });

  it('rejects tampered archives and zip-slip paths', async () => {
    const root = await tmpDir();
    const fs = new FaultyFs();
    const { svc } = await makeService(fs);
    const nb = await svc.createNotebook(root, 'X');
    const bk = new BackupService(fs, 'a', 't');
    const out = path.join(await tmpDir(), 'x.sharenote.zip');
    await bk.backup(nb.path, { outFile: out });
    const m = await bk.verify(out);

    // build an archive with the same manifest but modified content
    const bad = path.join(path.dirname(out), 'bad.sharenote.zip');
    await new Promise<void>((res) => {
      const z = new yazl.ZipFile();
      z.outputStream.pipe(createWriteStream(bad)).on('close', () => res());
      z.addBuffer(Buffer.from(JSON.stringify(m)), 'backup-manifest.json');
      for (const f of m.files) z.addBuffer(Buffer.from('tampered'), `notebook/${f.path}`);
      z.end();
    });
    await expect(bk.verify(bad)).rejects.toMatchObject({ kind: 'corrupt' });

    const slip = path.join(path.dirname(out), 'slip.sharenote.zip');
    const evil = Buffer.from('evil');
    const crypto = await import('node:crypto');
    const m2 = { ...m, files: [{ path: '../evil.txt', sha256: crypto.createHash('sha256').update(evil).digest('hex'), size: 4 }] };
    await new Promise<void>((res) => {
      const z = new yazl.ZipFile();
      z.outputStream.pipe(createWriteStream(slip)).on('close', () => res());
      z.addBuffer(Buffer.from(JSON.stringify(m2)), 'backup-manifest.json');
      z.addBuffer(evil, 'notebook/QQ/evil.txt'); // patched to ../ below (yazl refuses to write it)
      z.end();
    });
    const raw = await fsp.readFile(slip);
    await fsp.writeFile(slip, Buffer.from(raw.toString('latin1').replaceAll('notebook/QQ/evil.txt', 'notebook/../evil.txt'), 'latin1'));
    const target = await tmpDir();
    await expect(bk.restoreAsNew(slip, target)).rejects.toBeTruthy();
    await expect(fsp.stat(path.join(target, 'evil.txt'))).rejects.toThrow();
    await svc.stop();
  });
});

describe('search', () => {
  it('tokenizes Japanese into bigrams and latin into words', () => {
    expect(tokenize('会議メモ ShareNote')).toEqual(['会議', '議メ', 'メモ', 'sharenote']);
  });

  it('finds Japanese and English text, filters by scope and tag', async () => {
    const idx = new SearchIndex(createRealFs(), await tmpDir());
    const nb = '11111111-1111-4111-8111-111111111111';
    const s1 = '22222222-2222-4222-8222-222222222222';
    const s2 = '33333333-3333-4333-8333-333333333333';
    const tag = '44444444-4444-4444-8444-444444444444';
    const mk = (id: string, title: string, text: string, tags: string[] = []): Page =>
      withText(
        {
          schemaVersion: 1,
          id,
          title,
          createdAt: '',
          updatedAt: '',
          updatedBy: '',
          rev: 1,
          contentHash: '',
          objects: [{ id: `${id.slice(0, 30)}aaaaaa`, type: 'text', x: 0, y: 0, width: 10, height: 10, zIndex: 1, tags: [], doc: { type: 'doc' } }],
        },
        text,
        tags,
      );
    idx.upsert(nb, s1, mk('55555555-5555-4555-8555-555555555555', '定例会議', '来週のプロジェクト計画について議論した'));
    idx.upsert(nb, s2, mk('66666666-6666-4666-8666-666666666666', 'Shopping', 'buy milk and bread', [tag]));
    const names = { notebookName: () => 'NB', sectionName: () => 'S' };
    expect(idx.search({ text: 'プロジェクト', scope: { type: 'all' } }, names).map((h) => h.pageTitle)).toEqual(['定例会議']);
    expect(idx.search({ text: '会議', scope: { type: 'all' } }, names).map((h) => h.pageTitle)).toEqual(['定例会議']);
    expect(idx.search({ text: 'mil', scope: { type: 'all' } }, names).map((h) => h.pageTitle)).toEqual(['Shopping']);
    expect(idx.search({ text: 'milk', scope: { type: 'section', notebookId: nb, sectionId: s1 } }, names)).toEqual([]);
    expect(idx.search({ text: '', tagId: tag, scope: { type: 'notebook', notebookId: nb } }, names).map((h) => h.pageTitle)).toEqual(['Shopping']);
    expect(idx.search({ text: '計画 議論', scope: { type: 'all' } }, names).length).toBe(1);
    expect(idx.search({ text: '画議', scope: { type: 'all' } }, names)).toEqual([]); // no false bigram match
    idx.remove(nb, ['55555555-5555-4555-8555-555555555555']);
    expect(idx.search({ text: '会議', scope: { type: 'all' } }, names)).toEqual([]);
  });
});
