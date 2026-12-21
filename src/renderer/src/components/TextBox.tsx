import { useEffect, useRef } from 'react';
import { EditorContent, Extension, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TextStyle, Color, FontFamily, FontSize } from '@tiptap/extension-text-style';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import type { TextObject } from '../../../shared/types';
import { addObject, findPageLocation, openPage, patchObject } from '../actions';
import { api, call } from '../api';
import { clearActiveEditor, setActiveEditor } from '../editorRegistry';
import { isBannedFont, REPLACEMENT_FONT, sanitizeFontFamily } from '../../../shared/fonts';
import { set, toast } from '../store';

/**
 * Tab / Shift+Tab in a text box. List items keep their own handling (nest / un-nest), which runs
 * first because this extension has a lower priority; when that does not apply (plain paragraph,
 * first list item) Tab inserts a tab character and Shift+Tab removes one right before the cursor.
 * Both keys are always consumed while editing so the caret never jumps out of the text box.
 */
export const TabKey = Extension.create({
  name: 'tabKey',
  priority: 10,
  addKeyboardShortcuts() {
    return {
      Tab: ({ editor }) => {
        if (!editor.isEditable) return false;
        // insertText (not insertContent): a string would be parsed as HTML and the tab collapsed
        editor.commands.command(({ tr }) => (tr.insertText('\t'), true));
        return true;
      },
      'Shift-Tab': ({ editor }) => {
        if (!editor.isEditable) return false;
        const { empty, from, $from } = editor.state.selection;
        if (empty && $from.parentOffset > 0 && editor.state.doc.textBetween(from - 1, from) === '\t') {
          editor.commands.deleteRange({ from: from - 1, to: from });
        }
        return true;
      },
    };
  },
});

/** Yu fonts are not used: pasted or dropped text that names one gets Meiryo instead. */
export function replaceBannedFontsInHtml(html: string): string {
  if (!isBannedFont(html)) return html;
  const d = new DOMParser().parseFromString(html, 'text/html');
  d.body.querySelectorAll<HTMLElement>('[style]').forEach((el) => {
    if (isBannedFont(el.style.fontFamily)) el.style.fontFamily = REPLACEMENT_FONT;
  });
  d.body.querySelectorAll('font[face]').forEach((el) => {
    if (isBannedFont(el.getAttribute('face'))) el.setAttribute('face', 'Meiryo');
  });
  return d.body.innerHTML;
}

/** FontFamily that never stores a Yu font, whichever way the value arrives. */
const SafeFontFamily = FontFamily.extend({
  addCommands() {
    const base = this.parent?.() ?? {};
    return {
      ...base,
      setFontFamily:
        (fontFamily: string) =>
        ({ chain }) =>
          chain().setMark('textStyle', { fontFamily: sanitizeFontFamily(fontFamily) }).run(),
    };
  },
});

export const textExtensions = [
  StarterKit.configure({
    undoRedo: false, // undo/redo is handled per page (covers all object types)
    link: { openOnClick: false, autolink: true, protocols: ['sharenote'], defaultProtocol: 'https' },
    codeBlock: false,
  }),
  TextStyle,
  Color,
  SafeFontFamily,
  FontSize,
  TaskList,
  TaskItem.configure({ nested: true }),
  TabKey,
];

/** Handle clicks on links: internal page links navigate, external links open via main (with confirmation). */
export function handleLinkClick(ev: MouseEvent, editable: boolean): boolean {
  const a = (ev.target as HTMLElement | null)?.closest('a');
  if (!a) return false;
  const href = a.getAttribute('href') ?? '';
  const m = /^sharenote:\/\/page\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/i.exec(href);
  if (m) {
    ev.preventDefault();
    if (editable && !ev.ctrlKey && !ev.metaKey) {
      toast('info', 'Ctrl キーを押しながらクリックするとリンク先のページへ移動します。', { ms: 2500 });
      return true;
    }
    const [, nb, sid, pid] = m;
    const loc = findPageLocation(nb, pid) ?? sid;
    void openPage(nb, loc, pid).catch(() => toast('error', 'リンク先のページが見つかりません。'));
    return true;
  }
  ev.preventDefault();
  if (!editable || ev.ctrlKey || ev.metaKey) void call(api.shell.openExternal(href)).catch(() => undefined);
  else toast('info', 'Ctrl キーを押しながらクリックするとリンクを開きます。', { ms: 2500 });
  return true;
}

export function TextBox({ obj, editable, isDraft, autoFocus, onDraftDone }: { obj: TextObject; editable: boolean; isDraft: boolean; autoFocus?: boolean; onDraftDone?: () => void }) {
  const last = useRef(JSON.stringify(obj.doc));
  const draftRef = useRef(isDraft);
  draftRef.current = isDraft;
  const editableRef = useRef(editable);
  editableRef.current = editable;

  const editor = useEditor({
    extensions: textExtensions,
    content: obj.doc,
    editable,
    onUpdate: ({ editor }) => {
      const doc = editor.getJSON() as TextObject['doc'];
      last.current = JSON.stringify(doc);
      if (draftRef.current) {
        if (editor.isEmpty) return;
        addObject({ ...obj, doc });
        onDraftDone?.();
      } else {
        patchObject(obj.id, { doc }, `text:${obj.id}`);
      }
    },
    onFocus: ({ editor }) => {
      setActiveEditor(editor, obj.id);
      set({ editingTextId: obj.id, selection: [obj.id] });
    },
    onBlur: ({ editor }) => {
      if (draftRef.current) onDraftDone?.();
      set((s) => (s.editingTextId === obj.id ? { editingTextId: null } : {}));
      // keep toolbar target while interacting with the toolbar
      setTimeout(() => {
        const ae = document.activeElement;
        if (!ae?.closest('.toolbar') && !ae?.closest('.ctx-menu')) clearActiveEditor(editor);
      }, 0);
    },
    editorProps: {
      attributes: { class: 'tt', spellcheck: 'false' },
      transformPastedHTML: replaceBannedFontsInHtml,
      handleDOMEvents: {
        click: (_view, ev) => handleLinkClick(ev, editableRef.current),
      },
    },
  });

  useEffect(() => {
    editor?.setEditable(editable);
  }, [editor, editable]);

  // external change (undo/redo, reload): replace content without emitting an update
  useEffect(() => {
    const s = JSON.stringify(obj.doc);
    if (editor && s !== last.current) {
      last.current = s;
      editor.commands.setContent(obj.doc, { emitUpdate: false });
    }
  }, [editor, obj.doc]);

  useEffect(() => {
    if (autoFocus && editor) requestAnimationFrame(() => editor.commands.focus('end'));
  }, [autoFocus, editor]);

  useEffect(() => () => editor && clearActiveEditor(editor), [editor]);

  return <EditorContent editor={editor} className="text-content" />;
}
