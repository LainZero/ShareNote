import { describe, expect, it } from 'vitest';
import { isBannedFont, replaceBannedFontsInDoc, replaceBannedFontsInPage, sanitizeFontFamily } from '../../src/shared/fonts';
import { pmToHtml } from '../../src/shared/pm';
import type { Page, PMNode, TextObject } from '../../src/shared/types';
import { NotebookService } from '../../src/main/core/service';
import { createRealFs } from '../../src/main/core/fsx';
import { FaultyFs, identity, tmpDir } from '../helpers';

const styled = (fontFamily: string, text = 'あ'): PMNode => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text, marks: [{ type: 'bold' }, { type: 'textStyle', attrs: { color: 'red', fontFamily } }] }] }],
});
const fontOf = (doc: PMNode) => doc.content?.[0].content?.[0].marks?.[1].attrs?.fontFamily;

describe('Yu fonts are replaced with Meiryo', () => {
  it('recognises every way a Yu font is written', () => {
    for (const f of ["'Yu Gothic UI'", 'Yu Gothic', '"Yu Gothic Medium"', 'YuGothic', 'yu mincho', "'游ゴシック'", '游明朝', "Arial, 'Yu Gothic', sans-serif"]) {
      expect(isBannedFont(f), f).toBe(true);
      expect(sanitizeFontFamily(f)).toBe("'Meiryo'");
    }
    for (const f of ["'Meiryo'", 'MS Gothic', 'MS Mincho', 'Segoe UI', null, undefined]) {
      expect(isBannedFont(f), String(f)).toBe(false);
      expect(sanitizeFontFamily(f)).toBe(f);
    }
  });

  it('rewrites the textStyle mark and keeps the other attributes and marks', () => {
    const out = replaceBannedFontsInDoc(styled("'Yu Gothic UI'"));
    expect(fontOf(out)).toBe("'Meiryo'");
    expect(out.content?.[0].content?.[0].marks).toEqual([{ type: 'bold' }, { type: 'textStyle', attrs: { color: 'red', fontFamily: "'Meiryo'" } }]);
    const keep = styled("'MS Gothic'");
    expect(replaceBannedFontsInDoc(keep)).toBe(keep);
  });

  it('exports Meiryo to HTML', () => {
    expect(pmToHtml(styled("'Yu Mincho'"))).toContain("font-family:'Meiryo'");
    expect(pmToHtml(styled("'Yu Mincho'"))).not.toMatch(/Yu/);
  });

  it('opens a page that was saved with a Yu font with Meiryo', async () => {
    const svc = new NotebookService({ fs: new FaultyFs(), localFs: createRealFs(), userDataDir: await tmpDir('sn-ud-'), identity: identity() });
    await svc.init();
    const nb = await svc.createNotebook(await tmpDir('sn-yu-'), 'yu');
    const t = svc.getTree(nb.id);
    const sid = t.sections[0].id;
    const pid = t.sections[0].pages[0].id;
    const { page } = await svc.getPage(nb.id, sid, pid);
    const o = page.objects[0] as TextObject;
    const old: Page = { ...page, objects: [{ ...o, doc: styled("'Yu Gothic UI'", '古いメモ') }] };
    await svc.savePage(nb.id, sid, old, page.rev);
    const reopened = (await svc.getPage(nb.id, sid, pid)).page;
    expect(fontOf((reopened.objects[0] as TextObject).doc)).toBe("'Meiryo'");
    expect(replaceBannedFontsInPage(reopened)).toBe(reopened);
  });
});
