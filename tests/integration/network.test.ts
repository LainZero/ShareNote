// Runs the storage engine against a real network location.
//   $env:SN_NET_DIR = 'Z:\some\folder'  or  '\\NAS\share\folder'; npx vitest run tests/integration
// Skipped when SN_NET_DIR is not set. Creates and removes its own sub-folder only.
import { afterAll, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createRealFs } from '../../src/main/core/fsx';
import { NotebookService } from '../../src/main/core/service';
import { BackupService } from '../../src/main/core/backup';
import type { Page, TextObject } from '../../src/shared/types';
import { identity, tmpDir } from '../helpers';

const NET = process.env.SN_NET_DIR;
const d = NET ? describe : describe.skip;
const base = NET ? path.join(NET, `sharenote-it-${Date.now()}`) : '';

async function svc(name: string) {
  const s = new NotebookService({ fs: createRealFs(15000), localFs: createRealFs(), userDataDir: await tmpDir('sn-net-ud-'), identity: identity(name) });
  await s.init();
  return s;
}
const text = (p: Page, t: string): Page => ({ ...p, objects: [{ ...(p.objects[0] as TextObject), doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] } }] });

d(`network storage: ${NET}`, () => {
  afterAll(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });

  it('create / edit / reopen / conflict / backup+restore on the share', async () => {
    await fsp.mkdir(base, { recursive: true });
    const a = await svc('alice');
    const nb = await a.createNotebook(base, 'NAS ノート');
    const t = a.getTree(nb.id);
    const sid = t.sections[0].id;
    const pid = t.sections[0].pages[0].id;
    let page = (await a.getPage(nb.id, sid, pid)).page;
    for (let i = 0; i < 20; i++) {
      const r = await a.savePage(nb.id, sid, text(page, `edit ${i}`), page.rev);
      expect(r.status).toBe('saved');
      page = (await a.getPage(nb.id, sid, pid)).page;
    }
    expect(page.rev).toBe(21);
    const { sectionId } = await a.createSection(nb.id, 'S2');
    await a.movePage(nb.id, sid, pid, sectionId, null, 0);
    await a.importAsset(nb.id, Buffer.alloc(2 * 1024 * 1024, 7), 'bin');

    // second instance (another user) on the same share
    const b = await svc('bob');
    await b.openNotebook(nb.path);
    expect((await b.otherSessions(nb.id)).map((s) => s.user)).toContain('alice');
    const pa = (await a.getPage(nb.id, sectionId, pid)).page;
    const pb = (await b.getPage(nb.id, sectionId, pid)).page;
    const [ra, rb] = await Promise.all([a.savePage(nb.id, sectionId, text(pa, 'A'), pa.rev), b.savePage(nb.id, sectionId, text(pb, 'B'), pb.rev)]);
    expect([ra.status, rb.status].sort()).toEqual(['conflict', 'saved']);

    // no temp files left behind
    const left: string[] = [];
    const walk = async (dir: string) => {
      for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
        if (e.isDirectory()) await walk(path.join(dir, e.name));
        else if (/\.tmp-/.test(e.name)) left.push(e.name);
      }
    };
    await walk(nb.path);
    expect(left).toEqual([]);

    const bk = new BackupService(createRealFs(), 'alice@pc', 'nettest1');
    const bdir = path.join(base, 'backups');
    const r = await bk.backup(nb.path, { backupDir: bdir, keep: 3 });
    await bk.verify(r.file);
    const restored = await bk.restoreAsNew(r.file, base);
    const c = await svc('carol');
    const info = await c.openNotebook(restored);
    expect(c.getTree(info.id).sections.length).toBe(2);
    await Promise.all([a.stop(), b.stop(), c.stop()]);
  });
});
