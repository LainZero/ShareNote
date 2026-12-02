import { useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasObject, InkObject, TagDef, TextObject } from '../../../shared/types';
import { emptyDoc } from '../../../shared/pm';
import { strokePath } from '../../../shared/ink';
import { addObject, deleteObjects, forceEdit, openPage, patchObject, reorderZ, setTitle, updateObjects } from '../actions';
import { api, call, errorText, uuid } from '../api';
import { canEdit, get, prompt, set, toast, useStore } from '../store';
import { showMenu, type MenuItem } from './ContextMenu';
import { AttachmentView, ImageView, InkView, TableView, assetUrl, inkFill } from './Objects';
import { TextBox } from './TextBox';

const PAD = 600;

// ---------------------------------------------------------------- inserting objects

/** A free spot in the visible part of the canvas: below the content currently on screen. */
export function visibleInsertPoint(): { x: number; y: number } {
  const sc = document.querySelector('.canvas-scroll') as HTMLElement | null;
  const surface = document.querySelector('.canvas-surface') as HTMLElement | null;
  const top = sc?.scrollTop ?? 0;
  const left = (sc?.scrollLeft ?? 0) + 60;
  const viewH = sc?.clientHeight ?? 600;
  const surfaceOffset = surface?.offsetTop ?? 0;
  let y = Math.max(30, top - surfaceOffset + 40);
  for (const el of document.querySelectorAll<HTMLElement>('.canvas-surface > .obj')) {
    const elTop = el.offsetTop;
    const bottom = elTop + el.offsetHeight;
    if (bottom > top - surfaceOffset && elTop < top - surfaceOffset + viewH) y = Math.max(y, bottom + 30);
  }
  return { x: left, y };
}

async function imageSize(url: string): Promise<{ w: number; h: number }> {
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
    return { w: img.naturalWidth || 320, h: img.naturalHeight || 240 };
  } catch {
    return { w: 320, h: 240 };
  }
}

export async function placeAssets(nbId: string, assets: { assetId: string; fileName: string; size: number; isImage: boolean }[], at?: { x: number; y: number }) {
  let { x, y } = at ?? visibleInsertPoint();
  for (const a of assets) {
    if (a.isImage) {
      const { w, h } = await imageSize(assetUrl(nbId, a.assetId));
      const scale = Math.min(1, 640 / w);
      addObject({ id: uuid(), type: 'image', x, y, width: Math.round(w * scale), height: Math.round(h * scale), zIndex: 0, tags: [], assetId: a.assetId, alt: a.fileName });
      y += Math.round(h * scale) + 20;
    } else {
      addObject({ id: uuid(), type: 'attachment', x, y, width: 280, height: 56, zIndex: 0, tags: [], assetId: a.assetId, fileName: a.fileName, size: a.size });
      y += 70;
    }
    x += 10;
  }
}

export async function importFiles(nbId: string, files: File[], at?: { x: number; y: number }) {
  const out = [];
  for (const f of files) {
    try {
      const data = new Uint8Array(await f.arrayBuffer());
      out.push(await call(api.assets.importData(nbId, data, f.name || `pasted.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`)));
    } catch (e) {
      toast('error', `「${f.name}」を取り込めませんでした:\n${errorText(e)}`);
    }
  }
  await placeAssets(nbId, out, at);
}

export function insertTable() {
  const { x, y } = visibleInsertPoint();
  addObject({ id: uuid(), type: 'table', x, y, width: 360, height: 90, zIndex: 0, tags: [], colWidths: [120, 120, 120], rows: [['', '', ''], ['', '', ''], ['', '', '']] });
}

// ---------------------------------------------------------------- object frame (select / move / resize)

function tagChips(o: CanvasObject, defs: TagDef[]) {
  const tags = o.tags.map((t) => defs.find((d) => d.id === t)).filter((d): d is TagDef => !!d);
  if (!tags.length) return null;
  return (
    <div className="obj-tags">
      {tags.map((t) => (
        <span key={t.id} className="tag-chip" style={{ background: t.color }} title={t.name}>
          {t.name}
        </span>
      ))}
    </div>
  );
}

function objectMenu(o: CanvasObject, defs: TagDef[]): MenuItem[] {
  return [
    { label: '最前面へ', onClick: () => reorderZ(o.id, 'front') },
    { label: '前面へ', onClick: () => reorderZ(o.id, 'forward') },
    { label: '背面へ', onClick: () => reorderZ(o.id, 'backward') },
    { label: '最背面へ', onClick: () => reorderZ(o.id, 'back') },
    { separator: true },
    {
      label: 'タグ',
      submenu: defs.length
        ? defs.map((d) => ({
            label: d.name,
            color: o.tags.includes(d.id) ? undefined : d.color,
            checked: o.tags.includes(d.id),
            onClick: () => toggleTag(o.id, d.id),
          }))
        : [{ label: 'タグがありません', disabled: true }],
    },
    ...(o.type === 'image'
      ? [
          {
            label: '代替テキスト（検索対象）…',
            onClick: async () => {
              const v = await prompt('代替テキスト', o.alt ?? '');
              if (v !== null) patchObject(o.id, { alt: v });
            },
          },
        ]
      : []),
    { separator: true },
    { label: '削除', danger: true, onClick: () => deleteObjects([o.id]) },
  ];
}

export function toggleTag(objectId: string, tagId: string) {
  updateObjects((objs) => objs.map((o) => (o.id === objectId ? { ...o, tags: o.tags.includes(tagId) ? o.tags.filter((t) => t !== tagId) : [...o.tags, tagId] } : o)) as CanvasObject[]);
}

function ObjFrame({ o, nbId, editable, isDraft, defs, onDraftDone }: { o: CanvasObject; nbId: string; editable: boolean; isDraft: boolean; defs: TagDef[]; onDraftDone: () => void }) {
  const selected = useStore((s) => s.selection.includes(o.id));
  const highlighted = useStore((s) => s.highlight.includes(o.id));
  const ref = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const geom = live ?? { x: o.x, y: o.y, w: o.width, h: o.height };
  const autoHeight = o.type === 'text' || o.type === 'table';

  const startDrag = (e: React.PointerEvent, mode: 'move' | 'resize') => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    set({ selection: [o.id] });
    if (!editable) return;
    const sx = e.clientX;
    const sy = e.clientY;
    const start = { x: o.x, y: o.y, w: o.width, h: o.height || ref.current?.offsetHeight || 40 };
    const ratio = start.h / Math.max(1, start.w);
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    let cur = start;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - sx;
      const dy = ev.clientY - sy;
      if (mode === 'move') cur = { ...start, x: Math.max(0, Math.round(start.x + dx)), y: Math.max(0, Math.round(start.y + dy)) };
      else {
        const w = Math.max(o.type === 'attachment' ? 160 : 40, Math.round(start.w + dx));
        const h = o.type === 'image' ? Math.round(w * ratio) : Math.max(20, Math.round(start.h + dy));
        cur = { ...start, w, h };
      }
      setLive(cur);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setLive(null);
      if (cur === start) return;
      if (mode === 'move') patchObject(o.id, { x: cur.x, y: cur.y });
      else if (o.type === 'table') {
        const scale = cur.w / start.w;
        patchObject(o.id, { width: cur.w, colWidths: o.colWidths.map((c) => Math.max(30, Math.round(c * scale))) } as Partial<CanvasObject>);
      } else patchObject(o.id, autoHeight ? { width: cur.w } : { width: cur.w, height: cur.h });
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  const bodyDraggable = o.type === 'image' || o.type === 'ink' || o.type === 'attachment';
  let content;
  switch (o.type) {
    case 'text':
      content = <TextBox obj={o as TextObject} editable={editable} isDraft={isDraft} autoFocus={isDraft} onDraftDone={onDraftDone} />;
      break;
    case 'table':
      content = <TableView obj={o} editable={editable} />;
      break;
    case 'image':
      content = <ImageView obj={o} nbId={nbId} />;
      break;
    case 'attachment':
      content = <AttachmentView obj={o} nbId={nbId} />;
      break;
    case 'ink':
      content = <InkView obj={o} />;
      break;
  }
  return (
    <div
      ref={ref}
      data-obj-id={o.id}
      data-obj-type={o.type}
      className={`obj obj-${o.type}${selected ? ' selected' : ''}${highlighted ? ' highlighted' : ''}${isDraft ? ' draft' : ''}`}
      style={{ left: geom.x, top: geom.y, width: geom.w, height: autoHeight ? undefined : geom.h, zIndex: o.zIndex }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (bodyDraggable) startDrag(e, 'move');
        else set({ selection: [o.id] });
      }}
      onContextMenu={(e) => {
        set({ selection: [o.id] });
        if (editable) showMenu(e, objectMenu(o, defs));
      }}
    >
      {!isDraft && (
        <div className="obj-handle" title="ドラッグして移動" onPointerDown={(e) => startDrag(e, 'move')}>
          ⋮⋮
        </div>
      )}
      {tagChips(o, defs)}
      <div className="obj-body">{content}</div>
      {!isDraft && editable && <div className="obj-resize" title="ドラッグしてサイズ変更" onPointerDown={(e) => startDrag(e, 'resize')} />}
    </div>
  );
}

// ---------------------------------------------------------------- ink overlay

function InkOverlay({ objects }: { objects: CanvasObject[] }) {
  const tool = useStore((s) => s.tool);
  const pen = useStore((s) => s.pen);
  const marker = useStore((s) => s.marker);
  const [pts, setPts] = useState<[number, number, number][] | null>(null);
  const [erasing, setErasing] = useState<string[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const opt = tool === 'highlighter' ? marker : pen;

  const local = (e: { clientX: number; clientY: number }) => {
    const r = ref.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };

  const hitInk = (x: number, y: number): string[] =>
    objects
      .filter((o): o is InkObject => o.type === 'ink')
      .filter((o) => {
        if (x < o.x - 8 || y < o.y - 8 || x > o.x + o.width + 8 || y > o.y + o.height + 8) return false;
        const sx = o.width / o.vbWidth;
        const sy = o.height / o.vbHeight;
        const rad = Math.max(8, o.strokeWidth);
        return o.strokes.some((s) => s.points.some(([px, py]) => Math.hypot(o.x + px * sx - x, o.y + py * sy - y) < rad));
      })
      .map((o) => o.id);

  const down = (e: React.PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    ref.current!.setPointerCapture(e.pointerId);
    const [x, y] = local(e);
    if (tool === 'eraser') setErasing(hitInk(x, y));
    else setPts([[x, y, e.pointerType === 'pen' ? e.pressure : 0.5]]);
  };
  const move = (e: React.PointerEvent) => {
    if (tool === 'eraser') {
      if (!e.buttons) return;
      const [x, y] = local(e);
      const hits = hitInk(x, y);
      if (hits.length) setErasing((cur) => [...new Set([...cur, ...hits])]);
      return;
    }
    if (!pts) return;
    const evs = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
    const add = evs.map((ev) => {
      const [x, y] = local(ev);
      return [x, y, e.pointerType === 'pen' ? ev.pressure : 0.5] as [number, number, number];
    });
    setPts((p) => (p ? [...p, ...add] : p));
  };
  const up = () => {
    if (tool === 'eraser') {
      if (erasing.length) deleteObjects(erasing);
      setErasing([]);
      return;
    }
    if (!pts) return;
    const p = pts;
    setPts(null);
    const pad = opt.width + 2;
    const xs = p.map((q) => q[0]);
    const ys = p.map((q) => q[1]);
    const minX = Math.max(0, Math.min(...xs) - pad);
    const minY = Math.max(0, Math.min(...ys) - pad);
    const w = Math.max(...xs) + pad - minX;
    const h = Math.max(...ys) + pad - minY;
    addObject(
      {
        id: uuid(),
        type: 'ink',
        tool: tool === 'highlighter' ? 'highlighter' : 'pen',
        color: opt.color,
        strokeWidth: opt.width,
        x: Math.round(minX),
        y: Math.round(minY),
        width: Math.max(1, Math.round(w)),
        height: Math.max(1, Math.round(h)),
        vbWidth: Math.max(1, Math.round(w)),
        vbHeight: Math.max(1, Math.round(h)),
        zIndex: 0,
        tags: [],
        strokes: [{ points: p.map(([x, y, pr]) => [Math.round((x - minX) * 10) / 10, Math.round((y - minY) * 10) / 10, Math.round(pr * 100) / 100]) }],
      },
      false,
    );
  };

  return (
    <div className={`ink-overlay tool-${tool}`} ref={ref} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      <svg className="ink-live" width="100%" height="100%">
        {pts && <path d={strokePath(pts, opt.width, tool === 'highlighter')} style={{ fill: inkFill(opt.color) }} className={tool === 'highlighter' ? 'highlighter' : ''} />}
      </svg>
      {erasing.length > 0 && (
        <style>{erasing.map((id) => `[data-obj-id="${id}"]{opacity:.15}`).join('')}</style>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- canvas

export function Canvas() {
  const ps = useStore((s) => s.ps);
  const tool = useStore((s) => s.tool);
  const editable = useStore((s) => canEdit(s));
  const info = useStore((s) => s.notebooks.find((n) => n.id === s.activeNb));
  const defs = useStore((s) => (s.activeNb ? s.trees[s.activeNb]?.manifest.tagDefinitions : undefined)) ?? [];
  const [draft, setDraft] = useState<TextObject | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => setDraft(null), [ps?.page.id]);

  const objects = ps?.page.objects ?? [];
  const list = useMemo(() => (draft && !objects.some((o) => o.id === draft.id) ? [...objects, draft] : objects), [objects, draft]);
  const size = useMemo(() => {
    let w = 0;
    let h = 0;
    for (const o of list) {
      w = Math.max(w, o.x + o.width);
      h = Math.max(h, o.y + Math.max(o.height, 200));
    }
    return { w: w + PAD, h: h + PAD };
  }, [list]);

  if (!ps || !info) return null;
  const nbId = ps.nbId;

  const onBackgroundDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || tool !== 'select') return;
    const target = e.target as HTMLElement;
    if (!target.classList.contains('canvas-surface')) return;
    set({ selection: [] });
    (document.activeElement as HTMLElement | null)?.blur();
    if (!editable) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = Math.round(e.clientX - r.left);
    const y = Math.round(e.clientY - r.top);
    e.preventDefault();
    setDraft({ id: uuid(), type: 'text', x, y: Math.max(0, y - 10), width: 420, height: 40, zIndex: 0, tags: [], doc: emptyDoc() });
  };

  const onDrop = async (e: React.DragEvent) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    if (!editable) return toast('warn', '読み取り専用のため挿入できません。');
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    await importFiles(nbId, [...e.dataTransfer.files], { x: Math.round(e.clientX - r.left), y: Math.round(e.clientY - r.top) });
  };

  const ro = info.connection !== 'online';
  return (
    <div className="canvas-area">
      {ro && (
        <div className="banner error">
          {info.connection === 'readonly-permission' ? '保存先に書き込む権限がないため、読み取り専用です。' : '保存先に接続できないため、読み取り専用です。接続が戻ると自動的に編集できるようになります。'}
          <span className="sub"> {info.connectionDetail}</span>
          <button onClick={() => void call(api.notebooks.retry(nbId)).catch(() => undefined)}>再接続を試す</button>
        </div>
      )}
      {!ro && ps.lease === 'other' && !ps.forced && (
        <div className="banner warn">
          {ps.lockedBy ? `${ps.lockedBy.user}（${ps.lockedBy.host}）がこのページを編集中です。` : '他のユーザーがこのページを編集中です。'}閲覧のみ可能です。
          <button onClick={() => void forceEdit()}>それでも編集する</button>
          <span className="sub">（同時に保存された場合は、上書きせず競合コピーとして保存されます）</span>
        </div>
      )}
      {ps.externalChange && (
        <div className="banner warn">
          他のユーザーがこのページを更新しました。このまま保存すると、あなたの変更は競合コピーとして保存されます（どちらも失われません）。
          <button onClick={() => void openPage(ps.nbId, ps.sid, ps.page.id)}>最新の内容を表示（自分の未保存の変更は保存後）</button>
        </div>
      )}
      {ps.deleted && <div className="banner warn">このページは他のユーザーによって削除または移動されました。保存すると競合コピーとして残ります。</div>}
      {ps.fromJournal && <div className="banner info">前回保存先に書き込めなかった編集を、ローカル退避データから表示しています。接続できると自動的に保存されます。</div>}
      <div
        className="canvas-scroll"
        ref={scrollRef}
        onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
        onDrop={(e) => void onDrop(e)}
      >
        <div className="page-header">
          <input
            className="page-title-input"
            value={ps.page.title}
            placeholder="ページのタイトル"
            readOnly={!editable}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            }}
          />
          <div className="page-meta">
            {new Date(ps.page.updatedAt).toLocaleString('ja-JP')}　最終更新: {ps.page.updatedBy}
          </div>
        </div>
        <div className={`canvas-surface tool-${tool}${editable ? '' : ' readonly'}`} style={{ width: size.w, height: size.h }} onPointerDown={onBackgroundDown}>
          {list.map((o) => (
            <ObjFrame key={o.id} o={o} nbId={nbId} editable={editable} isDraft={o.id === draft?.id && !objects.some((x) => x.id === o.id)} defs={defs} onDraftDone={() => setDraft(null)} />
          ))}
          {editable && tool !== 'select' && <InkOverlay objects={objects} />}
          {objects.length === 0 && !draft && editable && <div className="canvas-hint">クリックした場所に入力できます。画像やファイルはドラッグ＆ドロップ、または貼り付けで追加できます。</div>}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- keyboard & clipboard

export function useCanvasKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const inField = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT';
      const inEditable = t.isContentEditable;
      if (get().modal) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && !inField && !inEditable) {
        const sel = get().selection;
        if (sel.length && canEdit()) {
          e.preventDefault();
          deleteObjects(sel);
        }
      }
      if (e.key === 'Escape' && !inField) {
        set({ selection: [], tool: 'select' });
        (document.activeElement as HTMLElement | null)?.blur();
      }
    };
    const onPaste = async (e: ClipboardEvent) => {
      const files = [...(e.clipboardData?.files ?? [])];
      const t = e.target as HTMLElement;
      if (!files.length || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || get().modal) return;
      const ps = get().ps;
      if (!ps) return;
      e.preventDefault();
      e.stopPropagation();
      if (!canEdit()) return toast('warn', '読み取り専用のため貼り付けできません。');
      await importFiles(ps.nbId, files);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('paste', onPaste, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('paste', onPaste, true);
    };
  }, []);
}
