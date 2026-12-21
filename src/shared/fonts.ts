// Fonts that ShareNote does not use: the Yu (游) font family. Any text that names one of them
// (older notes, pasted text) is switched to Meiryo.
import type { Page, PMNode } from './types';

/** Stored the same way the toolbar stores a font: quoted family name. */
export const REPLACEMENT_FONT = "'Meiryo'";

const BANNED = /yu\s*gothic|yu\s*mincho|yugothic|yumincho|游ゴシック|游明朝/i;

/** True when a CSS font-family value names a Yu font anywhere in its list. */
export function isBannedFont(v: unknown): boolean {
  return typeof v === 'string' && BANNED.test(v);
}

/** The font-family value to use instead of v: Meiryo for a Yu font, v itself otherwise. */
export function sanitizeFontFamily<T>(v: T): T | string {
  return isBannedFont(v) ? REPLACEMENT_FONT : v;
}

/** Replace Yu fonts in a stored ProseMirror document. Returns the same object when nothing changed. */
export function replaceBannedFontsInDoc(node: PMNode): PMNode {
  let changed = false;
  let marks = node.marks;
  if (marks?.some((m) => m.type === 'textStyle' && isBannedFont(m.attrs?.fontFamily))) {
    changed = true;
    marks = marks.map((m) =>
      m.type === 'textStyle' && isBannedFont(m.attrs?.fontFamily) ? { ...m, attrs: { ...m.attrs, fontFamily: REPLACEMENT_FONT } } : m,
    );
  }
  let content = node.content;
  if (content) {
    const next = content.map(replaceBannedFontsInDoc);
    if (next.some((c, i) => c !== content![i])) {
      changed = true;
      content = next;
    }
  }
  return changed ? { ...node, marks, content } : node;
}

/** Replace Yu fonts in every text object of a page. Returns the same object when nothing changed. */
export function replaceBannedFontsInPage(page: Page): Page {
  let changed = false;
  const objects = page.objects.map((o) => {
    if (o.type !== 'text') return o;
    const doc = replaceBannedFontsInDoc(o.doc);
    if (doc === o.doc) return o;
    changed = true;
    return { ...o, doc };
  });
  return changed ? { ...page, objects } : page;
}

