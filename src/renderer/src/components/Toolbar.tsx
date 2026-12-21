import type { Editor } from '@tiptap/react';
import { api, call } from '../api';
import { redo, saveNow, undo, withError } from '../actions';
import { useActiveEditor } from '../editorRegistry';
import { canEdit, get, openModal, prompt, set, toast, useStore, type Tool } from '../store';
import { insertTable, placeAssets, toggleTag } from './Canvas';
import { showMenu } from './ContextMenu';

const FONTS = ['Meiryo', 'MS Gothic', 'MS Mincho', 'Arial', 'Calibri', 'Segoe UI', 'Times New Roman', 'Consolas'];
const SIZES = ['9', '10', '11', '12', '14', '16', '18', '20', '24', '28', '32', '40', '48', '64'];
const PEN_COLORS = ['#1e1e1e', '#e03131', '#1971c2', '#2f9e44', '#f08c00', '#9c36b5'];
const MARKER_COLORS = ['#ffd400', '#7cf27c', '#69dbff', '#ff8cc8', '#ffa94d'];

function Btn({ label, title, on, disabled, onClick, className }: { label: string; title: string; on?: boolean; disabled?: boolean; onClick: () => void; className?: string }) {
  return (
    <button className={`tb-btn${on ? ' on' : ''}${className ? ' ' + className : ''}`} title={title} aria-label={title} aria-pressed={on} disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={onClick}>
      {label}
    </button>
  );
}

function fmt(editor: Editor | undefined, fn: (e: Editor) => void) {
  if (!editor) return toast('info', '書式を設定するテキストボックスを選択してください。', { ms: 2500 });
  fn(editor);
}

export function Toolbar() {
  const ae = useActiveEditor();
  const editor = ae?.editor;
  const editable = useStore((s) => canEdit(s));
  const ps = useStore((s) => s.ps);
  const tool = useStore((s) => s.tool);
  const pen = useStore((s) => s.pen);
  const marker = useStore((s) => s.marker);
  const selection = useStore((s) => s.selection);
  const defs = useStore((s) => (s.activeNb ? s.trees[s.activeNb]?.manifest.tagDefinitions : undefined)) ?? [];
  const nbId = ps?.nbId;
  const textOn = !!editor && editable;
  const ts = editor?.getAttributes('textStyle') ?? {};
  const curFont = (ts.fontFamily as string | undefined)?.replace(/['"]/g, '') ?? '';
  const setTool = (t: Tool) => set({ tool: t, selection: [] });

  const insert = async (kind: 'image' | 'file') => {
    if (!nbId) return;
    const assets = await withError(() => call(api.assets.pickAndImport(nbId, kind)));
    if (assets?.length) await placeAssets(nbId, assets);
  };

  const tagMenu = (e: React.MouseEvent) => {
    const target = selection[0];
    const obj = ps?.page.objects.find((o) => o.id === target);
    showMenu(
      { clientX: (e.currentTarget as HTMLElement).getBoundingClientRect().left, clientY: (e.currentTarget as HTMLElement).getBoundingClientRect().bottom + 2 },
      [
        ...(obj
          ? defs.map((d) => ({ label: d.name, checked: obj.tags.includes(d.id), color: obj.tags.includes(d.id) ? undefined : d.color, onClick: () => toggleTag(obj.id, d.id) }))
          : [{ label: 'タグを付けるコンテンツを選択してください', disabled: true }]),
        { separator: true },
        { label: 'タグの管理…', disabled: !nbId, onClick: () => nbId && openModal({ type: 'tags', nbId }) },
      ],
    );
  };

  return (
    <div className="toolbar" role="toolbar" aria-label="編集ツールバー">
      <div className="tb-group">
        <Btn label="↶" title="元に戻す (Ctrl+Z)" disabled={!editable || !ps?.past.length} onClick={undo} />
        <Btn label="↷" title="やり直し (Ctrl+Y)" disabled={!editable || !ps?.future.length} onClick={redo} />
        <Btn label="💾" title="今すぐ保存 (Ctrl+S)" disabled={!ps} onClick={() => void saveNow()} />
      </div>
      <div className="tb-group">
        <select
          className="tb-select font"
          title="フォント"
          disabled={!textOn}
          value={curFont}
          onChange={(e) => fmt(editor, (ed) => (e.target.value ? ed.chain().focus().setFontFamily(`'${e.target.value}'`).run() : ed.chain().focus().unsetFontFamily().run()))}
        >
          <option value="">既定のフォント</option>
          {/* a font that is no longer in the list (e.g. pasted from another app) still shows its name */}
          {curFont && !FONTS.includes(curFont) && (
            <option value={curFont} style={{ fontFamily: curFont }}>
              {curFont}
            </option>
          )}
          {FONTS.map((f) => (
            <option key={f} value={f} style={{ fontFamily: f }}>
              {f}
            </option>
          ))}
        </select>
        <select
          className="tb-select size"
          title="文字サイズ"
          disabled={!textOn}
          value={(ts.fontSize as string | undefined)?.replace('px', '') ?? ''}
          onChange={(e) => fmt(editor, (ed) => (e.target.value ? ed.chain().focus().setFontSize(`${e.target.value}px`).run() : ed.chain().focus().unsetFontSize().run()))}
        >
          <option value="">標準</option>
          {SIZES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <label className="tb-color" title="文字色">
          <span style={{ borderBottomColor: (ts.color as string) || 'var(--text)' }}>A</span>
          <input type="color" disabled={!textOn} value={(ts.color as string) || '#1e1e1e'} onChange={(e) => fmt(editor, (ed) => ed.chain().focus().setColor(e.target.value).run())} />
        </label>
        <Btn label="B" className="b" title="太字 (Ctrl+B)" on={editor?.isActive('bold')} disabled={!textOn} onClick={() => fmt(editor, (ed) => ed.chain().focus().toggleBold().run())} />
        <Btn label="I" className="i" title="斜体 (Ctrl+I)" on={editor?.isActive('italic')} disabled={!textOn} onClick={() => fmt(editor, (ed) => ed.chain().focus().toggleItalic().run())} />
        <Btn label="U" className="u" title="下線 (Ctrl+U)" on={editor?.isActive('underline')} disabled={!textOn} onClick={() => fmt(editor, (ed) => ed.chain().focus().toggleUnderline().run())} />
        <Btn label="S" className="s" title="取り消し線" on={editor?.isActive('strike')} disabled={!textOn} onClick={() => fmt(editor, (ed) => ed.chain().focus().toggleStrike().run())} />
      </div>
      <div className="tb-group">
        <Btn label="•≡" title="箇条書き" on={editor?.isActive('bulletList')} disabled={!textOn} onClick={() => fmt(editor, (ed) => ed.chain().focus().toggleBulletList().run())} />
        <Btn label="1≡" title="番号付きリスト" on={editor?.isActive('orderedList')} disabled={!textOn} onClick={() => fmt(editor, (ed) => ed.chain().focus().toggleOrderedList().run())} />
        <Btn label="☑" title="チェックリスト" on={editor?.isActive('taskList')} disabled={!textOn} onClick={() => fmt(editor, (ed) => ed.chain().focus().toggleTaskList().run())} />
        <Btn
          label="🔗"
          title="URL リンク"
          disabled={!textOn}
          onClick={() =>
            fmt(editor, async (ed) => {
              const prev = ed.getAttributes('link').href as string | undefined;
              const url = await prompt('リンク先 URL（空にすると解除）', prev ?? 'https://');
              if (url === null) return;
              if (!url || url === 'https://') ed.chain().focus().extendMarkRange('link').unsetLink().run();
              else if (!/^(https?:|mailto:)/i.test(url)) toast('warn', 'http(s): または mailto: のリンクのみ設定できます。');
              else if (ed.state.selection.empty) ed.chain().focus().insertContent({ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] }).run();
              else ed.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
            })
          }
        />
        <Btn label="📄🔗" title="ページへのリンク" disabled={!textOn} onClick={() => nbId && openModal({ type: 'pageLink', nbId })} />
      </div>
      <div className="tb-group">
        <Btn label="▦ 表" title="表を挿入" disabled={!editable} onClick={insertTable} />
        <Btn label="🖼 画像" title="画像を挿入" disabled={!editable} onClick={() => void insert('image')} />
        <Btn label="📎 添付" title="ファイルを添付" disabled={!editable} onClick={() => void insert('file')} />
      </div>
      <div className="tb-group">
        <Btn label="⬚" title="選択 / テキスト入力" on={tool === 'select'} onClick={() => setTool('select')} />
        <Btn label="✎ ペン" title="ペン" on={tool === 'pen'} disabled={!editable} onClick={() => setTool('pen')} />
        <Btn label="▍蛍光ペン" title="蛍光ペン" on={tool === 'highlighter'} disabled={!editable} onClick={() => setTool('highlighter')} />
        <Btn label="⌫ 消しゴム" title="消しゴム（描画を削除）" on={tool === 'eraser'} disabled={!editable} onClick={() => setTool('eraser')} />
        {(tool === 'pen' || tool === 'highlighter') && (
          <span className="pen-opts">
            {(tool === 'pen' ? PEN_COLORS : MARKER_COLORS).map((c) => (
              <button
                key={c}
                className={`pen-color${(tool === 'pen' ? pen : marker).color === c ? ' on' : ''}`}
                style={{ background: c }}
                title={c}
                onClick={() => set(tool === 'pen' ? { pen: { ...pen, color: c } } : { marker: { ...marker, color: c } })}
              />
            ))}
            <select
              className="tb-select"
              title="太さ"
              value={(tool === 'pen' ? pen : marker).width}
              onChange={(e) => set(tool === 'pen' ? { pen: { ...pen, width: Number(e.target.value) } } : { marker: { ...marker, width: Number(e.target.value) } })}
            >
              {(tool === 'pen' ? [1, 2, 3, 5, 8, 12] : [10, 14, 18, 24, 32]).map((w) => (
                <option key={w} value={w}>
                  {w}px
                </option>
              ))}
            </select>
          </span>
        )}
      </div>
      <div className="tb-group">
        <button className="tb-btn" title="タグ" disabled={!editable} onMouseDown={(e) => e.preventDefault()} onClick={tagMenu}>
          🏷 タグ ▾
        </button>
      </div>
      <span className="spacer" />
      <div className="tb-group">
        <Btn
          label="⇩ HTML"
          title="このページを HTML としてエクスポート"
          disabled={!ps}
          onClick={async () => {
            const p = get().ps;
            if (!p) return;
            const f = await withError(() => call(api.pages.exportHtml(p.nbId, p.page)));
            if (f) toast('success', `エクスポートしました:\n${f}`);
          }}
        />
      </div>
    </div>
  );
}
