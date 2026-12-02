import { useState } from 'react';
import type { NotebookInfo, PageNode, SectionManifest } from '../../../shared/types';
import { api, call, errorText } from '../api';
import { applyTree, flatten, loadNotebooks, openPage, saveNow, selectNotebook, selectSection, syncNow, withError } from '../actions';
import { PAGE_LIST_DEFAULT, PAGE_LIST_MAX, PAGE_LIST_MIN, confirmDialog, get, openModal, prompt, set, setFolded, setPageList, toast, useStore } from '../store';
import { showMenu, type MenuItem } from './ContextMenu';
import { MAX_PAGE_LEVEL, subtreeLevels } from '../../../shared/pageTree';

/** Page currently being dragged in the page list (dataTransfer content is not readable during dragover). */
let draggedPage: PageNode | null = null;

const SECTION_COLORS = ['#4f81bd', '#c0504d', '#9bbb59', '#8064a2', '#4bacc6', '#f79646', '#2c9c8f', '#d4a017', '#868e96'];

function connIcon(n: NotebookInfo) {
  if (n.connection === 'online') return n.isNetwork ? '🖧' : '💻';
  if (n.connection === 'unavailable') return '⛔';
  return '🔒';
}

function writable(nbId: string | null) {
  return get().notebooks.find((n) => n.id === nbId)?.connection === 'online';
}

function guardWritable(nbId: string | null): boolean {
  if (writable(nbId)) return true;
  toast('warn', '保存先に接続できない（または権限がない）ため、読み取り専用です。');
  return false;
}

// ---------------------------------------------------------------- notebook selector

export function NotebookMenu() {
  const notebooks = useStore((s) => s.notebooks);
  const activeNb = useStore((s) => s.activeNb);
  const theme = useStore((s) => s.theme);
  const minimizeToTray = useStore((s) => s.minimizeToTray);
  const active = notebooks.find((n) => n.id === activeNb);

  const notebookActions = (n: NotebookInfo): MenuItem[] => [
    {
      label: '名前の変更…',
      disabled: n.connection !== 'online',
      onClick: async () => {
        const name = await prompt('ノートブックの名前', n.name);
        if (!name) return;
        const t = await withError(() => call(api.notebooks.rename(n.id, name)));
        if (t) applyTree(t);
      },
    },
    { label: '保存場所をエクスプローラーで開く', onClick: () => void withError(() => call(api.notebooks.reveal(n.id))) },
    { label: 'バックアップと復元…', disabled: n.connection === 'unavailable', onClick: () => openModal({ type: 'backup', nbId: n.id }) },
    { label: 'タグの管理…', disabled: n.connection !== 'online', onClick: () => openModal({ type: 'tags', nbId: n.id }) },
    {
      label: 'エクスポート…',
      disabled: n.connection === 'unavailable',
      onClick: async () => {
        await saveNow();
        const f = await withError(() => call(api.backup.exportNotebook(n.id)));
        if (f) toast('success', `エクスポートしました:\n${f}`);
      },
    },
    { label: '今すぐ同期（Shift+F9）', disabled: n.connection === 'unavailable', onClick: () => void syncNow(n.id) },
    { label: '再接続を試す', disabled: n.connection === 'online', onClick: () => void withError(() => call(api.notebooks.retry(n.id))) },
    { separator: true },
    {
      label: '閉じる',
      onClick: async () => {
        await saveNow();
        if (n.pendingSaves > 0 && !(await confirmDialog('ノートブックを閉じる', `${n.pendingSaves} ページの変更がまだ保存先に書き込まれていません（ローカルに退避済み）。\n閉じても退避データは保持され、次に開いたときに再保存されます。`))) return;
        await withError(() => call(api.notebooks.close(n.id)));
        const list = await loadNotebooks();
        set({ ps: get().activeNb === n.id ? null : get().ps });
        if (get().activeNb === n.id) {
          set({ activeNb: null });
          if (list[0]) await selectNotebook(list[0].id);
        }
      },
    },
    {
      label: '削除…',
      danger: true,
      disabled: n.connection !== 'online',
      onClick: async () => {
        const ok = await confirmDialog(
          'ノートブックの削除',
          `ノートブック「${n.name}」を保存先から完全に削除します。この操作は元に戻せません。\n\n${n.path}\n\nバックアップ先が設定されている場合は、削除前に自動でバックアップを作成します。`,
          { danger: true, okLabel: '削除する' },
        );
        if (!ok) return;
        const name = await prompt('確認のため、ノートブック名を入力してください', '');
        if (name !== n.name) {
          if (name !== null) toast('warn', '名前が一致しないため削除を中止しました。');
          return;
        }
        try {
          await call(api.notebooks.remove(n.id));
          toast('success', `「${n.name}」を削除しました。`);
          set({ ps: null, activeNb: null });
          const list = await loadNotebooks();
          if (list[0]) await selectNotebook(list[0].id);
        } catch (e) {
          toast('error', errorText(e));
        }
      },
    },
  ];

  const openList = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const items: MenuItem[] = [
      ...notebooks.map((n) => ({
        label: `${connIcon(n)} ${n.name}`,
        checked: n.id === activeNb,
        onClick: () => void selectNotebook(n.id),
      })),
      ...(notebooks.length ? [{ separator: true }] : []),
      { label: '新しいノートブック…', onClick: () => openModal({ type: 'newNotebook' }) },
      { label: 'ノートブックを開く…', onClick: () => openModal({ type: 'openNotebook' }) },
      { label: 'インポート…', onClick: () => openModal({ type: 'import' }) },
      ...(active ? [{ separator: true }, { label: `「${active.name}」`, submenu: notebookActions(active) }] : []),
      { separator: true },
      {
        label: 'テーマ',
        submenu: (
          [
            ['system', 'システムに合わせる（Windows の設定）'],
            ['light', 'ライト'],
            ['dark', 'ダーク'],
          ] as const
        ).map(([v, label]) => ({
          label,
          checked: theme.setting === v,
          onClick: async () => {
            const t = await withError(() => call(api.app.setTheme(v)));
            if (t) set({ theme: t });
          },
        })),
      },
      {
        label: '最小化時にタスクトレイへ収納',
        checked: minimizeToTray,
        onClick: async () => {
          const v = await withError(() => call(api.app.setMinimizeToTray(!minimizeToTray)));
          if (v !== undefined && v !== null) set({ minimizeToTray: v });
        },
      },
      { label: 'ShareNote について', onClick: () => openModal({ type: 'about' }) },
    ];
    showMenu({ clientX: r.left, clientY: r.bottom + 2 }, items);
  };

  return (
    <button className="notebook-button" onClick={openList} onContextMenu={(e) => active && showMenu(e, notebookActions(active))} title={active?.path}>
      <span className="nb-icon">📓</span>
      <span className="nb-name">{active ? active.name : 'ノートブックを選択'}</span>
      <span className="caret">▾</span>
    </button>
  );
}

// ---------------------------------------------------------------- sections

export function SectionList() {
  const nbId = useStore((s) => s.activeNb);
  const tree = useStore((s) => (s.activeNb ? s.trees[s.activeNb] : undefined));
  const activeSid = useStore((s) => (s.activeNb ? s.activeSection[s.activeNb] : undefined));
  const [drag, setDrag] = useState<{ id: string; over: string | null; after: boolean; page: boolean } | null>(null);
  if (!nbId || !tree) return <div className="section-tabs" />;

  const createSection = async () => {
    if (!guardWritable(nbId)) return;
    const name = await prompt('新しいセクション', '新しいセクション');
    if (!name) return;
    const r = await withError(() => call(api.sections.create(nbId, name)));
    if (r) {
      applyTree(r.tree);
      await selectSection(nbId, r.sectionId);
    }
  };

  const menu = (sec: SectionManifest): MenuItem[] => [
    {
      label: '名前の変更…',
      onClick: async () => {
        if (!guardWritable(nbId)) return;
        const name = await prompt('セクションの名前', sec.name);
        if (!name) return;
        const t = await withError(() => call(api.sections.update(nbId, sec.id, { name })));
        if (t) applyTree(t);
      },
    },
    {
      label: '色',
      submenu: SECTION_COLORS.map((c) => ({
        label: c,
        color: c,
        onClick: async () => {
          if (!guardWritable(nbId)) return;
          const t = await withError(() => call(api.sections.update(nbId, sec.id, { color: c })));
          if (t) applyTree(t);
        },
      })),
    },
    { label: '新しいセクション…', onClick: createSection },
    { separator: true },
    {
      label: '削除…',
      danger: true,
      onClick: async () => {
        if (!guardWritable(nbId)) return;
        const n = flatten(sec.pages).length;
        if (!(await confirmDialog('セクションの削除', `セクション「${sec.name}」と、その中の ${n} ページを削除します。この操作は元に戻せません。`, { danger: true, okLabel: '削除する' }))) return;
        await saveNow();
        const t = await withError(() => call(api.sections.remove(nbId, sec.id)));
        if (t) {
          applyTree(t);
          if (get().ps?.sid === sec.id) set({ ps: null });
          const next = t.sections[0];
          if (next) await selectSection(nbId, next.id);
        }
      },
    },
  ];

  const drop = async (target: SectionManifest, after: boolean, e: React.DragEvent) => {
    const pageData = e.dataTransfer.getData('application/x-sharenote-page');
    setDrag(null);
    if (!guardWritable(nbId)) return;
    if (pageData) {
      const { sid, pid } = JSON.parse(pageData);
      if (sid === target.id) return;
      await saveNow();
      const t = await withError(() => call(api.pages.move(nbId, sid, pid, target.id, null, target.pages.length)));
      if (t) {
        applyTree(t);
        const ps = get().ps;
        if (ps && ps.page.id === pid) set((s) => ({ ps: { ...ps, sid: target.id }, activeSection: { ...s.activeSection, [nbId]: target.id } }));
        toast('success', `ページを「${target.name}」へ移動しました。`);
      }
      return;
    }
    const sid = e.dataTransfer.getData('application/x-sharenote-section');
    if (!sid || sid === target.id) return;
    const order = tree.sections.map((s) => s.id).filter((x) => x !== sid);
    const i = order.indexOf(target.id) + (after ? 1 : 0);
    order.splice(i, 0, sid);
    const t = await withError(() => call(api.sections.reorder(nbId, order)));
    if (t) applyTree(t);
  };

  const dropClass = (id: string) => {
    if (drag?.over !== id) return '';
    if (drag.page) return ' drop-into';
    return drag.after ? ' drop-right' : ' drop-left';
  };

  return (
    <div
      className="section-tabs"
      role="tablist"
      aria-label="セクション"
      onContextMenu={(e) => e.target === e.currentTarget && showMenu(e, [{ label: '新しいセクション…', onClick: createSection }])}
      onWheel={(e) => {
        // vertical wheel scrolls the tab strip horizontally
        if (e.deltaY) e.currentTarget.scrollLeft += e.deltaY;
      }}
    >
      {tree.sections.map((sec) => (
        <div
          key={sec.id}
          role="tab"
          tabIndex={sec.id === activeSid ? 0 : -1}
          aria-selected={sec.id === activeSid}
          className={`section-item${sec.id === activeSid ? ' active' : ''}${dropClass(sec.id)}`}
          style={{ ['--sec-color' as string]: sec.color }}
          title={sec.name}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData('application/x-sharenote-section', sec.id);
            setDrag({ id: sec.id, over: null, after: false, page: false });
          }}
          onDragOver={(e) => {
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            const page = e.dataTransfer.types.includes('application/x-sharenote-page');
            setDrag((d) => ({ id: d?.id ?? '', over: sec.id, after: e.clientX > r.left + r.width / 2, page }));
          }}
          onDragLeave={() => setDrag((d) => (d ? { ...d, over: null } : d))}
          onDrop={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            void drop(sec, e.clientX > r.left + r.width / 2, e);
          }}
          onDragEnd={() => setDrag(null)}
          onClick={() => void selectSection(nbId, sec.id)}
          onDoubleClick={() => menu(sec)[0].onClick?.()}
          onContextMenu={(e) => showMenu(e, menu(sec))}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            const i = tree.sections.findIndex((s) => s.id === sec.id);
            const next = tree.sections[i + (e.key === 'ArrowRight' ? 1 : -1)];
            if (next) {
              void selectSection(nbId, next.id);
              requestAnimationFrame(() => (document.querySelector('.section-item.active') as HTMLElement | null)?.focus());
            }
          }}
        >
          <span className="sec-name">{sec.name}</span>
        </div>
      ))}
      <button className="section-add" title="セクションを追加" aria-label="セクションを追加" onClick={createSection}>
        ＋
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- pages

/** Page list pane: resizable (drag the right edge) and collapsible. */
export function PageList() {
  const { width, collapsed } = useStore((s) => s.pageList);
  if (collapsed) {
    return (
      <div className="pages collapsed">
        <button className="icon-button" title="ページ一覧を開く" aria-label="ページ一覧を開く" aria-expanded={false} onClick={() => setPageList({ collapsed: false })}>
          »
        </button>
        <div className="vertical-label" onClick={() => setPageList({ collapsed: false })}>
          ページ
        </div>
      </div>
    );
  }
  return (
    <div className="pages" style={{ width }}>
      <PageListBody />
      <PaneResizer width={width} />
    </div>
  );
}

function PaneResizer({ width }: { width: number }) {
  const start = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const sx = e.clientX;
    const sw = width;
    document.body.classList.add('resizing');
    const move = (ev: PointerEvent) => setPageList({ width: sw + ev.clientX - sx });
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      document.body.classList.remove('resizing');
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  return (
    <div
      className="pane-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="ページ一覧の幅"
      aria-valuenow={width}
      aria-valuemin={PAGE_LIST_MIN}
      aria-valuemax={PAGE_LIST_MAX}
      tabIndex={0}
      title="ドラッグで幅を変更（ダブルクリックで元の幅）"
      onPointerDown={start}
      onDoubleClick={() => setPageList({ width: PAGE_LIST_DEFAULT })}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') setPageList({ width: width - 20 });
        else if (e.key === 'ArrowRight') setPageList({ width: width + 20 });
        else return;
        e.preventDefault();
      }}
    />
  );
}

/** Like flatten(), but skips the subpages of folded pages. */
function flattenVisible(nodes: PageNode[], isFolded: (id: string) => boolean, depth = 0, parentId: string | null = null): { node: PageNode; depth: number; parentId: string | null }[] {
  return nodes.flatMap((n) => [{ node: n, depth, parentId }, ...(isFolded(n.id) ? [] : flattenVisible(n.children, isFolded, depth + 1, n.id))]);
}

function PageListBody() {
  const nbId = useStore((s) => s.activeNb);
  const tree = useStore((s) => (s.activeNb ? s.trees[s.activeNb] : undefined));
  const sid = useStore((s) => (s.activeNb ? s.activeSection[s.activeNb] : undefined));
  const activePid = useStore((s) => s.ps?.page.id);
  const liveTitle = useStore((s) => s.ps?.page.title);
  const [drag, setDrag] = useState<{ over: string; zone: 'before' | 'after' | 'child' } | null>(null);
  const foldedMap = useStore((s) => s.foldedPages);
  const sec = tree?.sections.find((s) => s.id === sid);

  if (!nbId || !tree || !sec) return <div className="pages-inner" />;
  const isFolded = (id: string) => !!foldedMap[`${nbId}:${id}`];
  const rows = flattenVisible(sec.pages, isFolded);
  const withChildren = flatten(sec.pages).filter((r) => r.node.children.length).map((r) => r.node.id);

  const addPage = async (parentId: string | null, afterId: string | null = null) => {
    if (!guardWritable(nbId)) return;
    await saveNow();
    const r = await withError(() => call(api.pages.create(nbId, sec.id, '無題のページ', parentId, afterId)));
    if (r) {
      applyTree(r.tree);
      await openPage(nbId, sec.id, r.pageId);
      requestAnimationFrame(() => (document.querySelector('.page-title-input') as HTMLInputElement | null)?.select());
    }
  };

  const move = async (pid: string, toSid: string, parentId: string | null, index: number) => {
    if (!guardWritable(nbId)) return;
    await saveNow();
    const t = await withError(() => call(api.pages.move(nbId, sec.id, pid, toSid, parentId, index)));
    if (t) {
      applyTree(t);
      const ps = get().ps;
      if (ps?.page.id === pid && toSid !== sec.id) {
        set({ ps: { ...ps, sid: toSid } });
        set((s) => ({ activeSection: { ...s.activeSection, [nbId]: toSid } }));
      }
    }
  };

  const siblingsOf = (parentId: string | null) => (parentId ? rows.find((r) => r.node.id === parentId)!.node.children : sec.pages);

  const menu = (row: (typeof rows)[number]): MenuItem[] => {
    const sibs = siblingsOf(row.parentId);
    const idx = sibs.findIndex((n) => n.id === row.node.id);
    const grandParent = row.parentId ? rows.find((r) => r.node.id === row.parentId)!.parentId : null;
    return [
      { label: '新しいページ（この下）', onClick: () => void addPage(row.parentId, row.node.id) },
      {
        label: row.depth + 2 <= MAX_PAGE_LEVEL ? 'サブページを追加' : `サブページを追加（${MAX_PAGE_LEVEL} 階層まで）`,
        disabled: row.depth + 2 > MAX_PAGE_LEVEL,
        onClick: () => void addPage(row.node.id),
      },
      {
        label: '名前の変更…',
        onClick: async () => {
          if (!guardWritable(nbId)) return;
          const title = await prompt('ページの名前', row.node.title);
          if (title === null) return;
          await saveNow();
          const t = await withError(() => call(api.pages.rename(nbId, sec.id, row.node.id, title)));
          if (t) {
            applyTree(t);
            const ps = get().ps;
            if (ps?.page.id === row.node.id) {
              const fresh = await call(api.pages.get(nbId, sec.id, row.node.id)).catch(() => null);
              if (fresh) set({ ps: { ...ps, page: fresh.page, baseRev: fresh.page.rev, lastSavedHash: fresh.page.contentHash } });
            }
          }
        },
      },
      {
        label: '複製',
        onClick: async () => {
          if (!guardWritable(nbId)) return;
          await saveNow();
          const r = await withError(() => call(api.pages.duplicate(nbId, sec.id, row.node.id)));
          if (r) {
            applyTree(r.tree);
            await openPage(nbId, sec.id, r.pageId);
          }
        },
      },
      { separator: true },
      { label: '上へ移動', disabled: idx <= 0, onClick: () => void move(row.node.id, sec.id, row.parentId, idx - 1) },
      { label: '下へ移動', disabled: idx >= sibs.length - 1, onClick: () => void move(row.node.id, sec.id, row.parentId, idx + 2) },
      {
        label: row.depth + 1 + subtreeLevels(row.node) <= MAX_PAGE_LEVEL ? 'サブページにする（右へ）' : `サブページにする（${MAX_PAGE_LEVEL} 階層まで）`,
        disabled: idx <= 0 || row.depth + 1 + subtreeLevels(row.node) > MAX_PAGE_LEVEL,
        onClick: () => void move(row.node.id, sec.id, sibs[idx - 1]?.id ?? null, Number.MAX_SAFE_INTEGER),
      },
      {
        label: 'サブページを解除（左へ）',
        disabled: !row.parentId,
        onClick: () => {
          const gs = siblingsOf(grandParent);
          void move(row.node.id, sec.id, grandParent, gs.findIndex((n) => n.id === row.parentId) + 1);
        },
      },
      {
        label: '別のセクションへ移動',
        submenu: tree.sections.filter((s) => s.id !== sec.id).map((s) => ({ label: s.name, color: s.color, onClick: () => void move(row.node.id, s.id, null, s.pages.length) })),
      },
      { separator: true },
      ...(row.node.children.length
        ? [
            isFolded(row.node.id)
              ? { label: 'サブページを展開', onClick: () => setFolded(nbId, [row.node.id], false) }
              : { label: 'サブページを折りたたむ', onClick: () => setFolded(nbId, [row.node.id], true) },
          ]
        : []),
      { label: 'すべて展開', disabled: !withChildren.some(isFolded), onClick: () => setFolded(nbId, withChildren, false) },
      { label: 'すべて折りたたむ', disabled: !withChildren.length, onClick: () => setFolded(nbId, withChildren, true) },
      { separator: true },
      {
        label: '削除…',
        danger: true,
        onClick: async () => {
          if (!guardWritable(nbId)) return;
          const n = flatten([row.node]).length;
          if (!(await confirmDialog('ページの削除', `ページ「${row.node.title || '無題'}」${n > 1 ? `とサブページ ${n - 1} 件` : ''}を削除します。この操作は元に戻せません。`, { danger: true, okLabel: '削除する' }))) return;
          await saveNow();
          const t = await withError(() => call(api.pages.remove(nbId, sec.id, row.node.id)));
          if (t) {
            applyTree(t);
            if (flatten([row.node]).some((x) => x.node.id === get().ps?.page.id)) {
              set({ ps: null });
              const first = t.sections.find((s) => s.id === sec.id)?.pages[0];
              if (first) await openPage(nbId, sec.id, first.id);
            }
          }
        },
      },
    ];
  };

  const onDrop = async (e: React.DragEvent, row: (typeof rows)[number]) => {
    e.preventDefault();
    const zone = drag?.zone ?? 'after';
    setDrag(null);
    const data = e.dataTransfer.getData('application/x-sharenote-page');
    if (!data) return;
    const { pid } = JSON.parse(data) as { sid: string; pid: string };
    if (pid === row.node.id) return;
    if (zone === 'child') {
      setFolded(nbId, [row.node.id], false); // show where the page went
      return move(pid, sec.id, row.node.id, Number.MAX_SAFE_INTEGER);
    }
    const sibs = siblingsOf(row.parentId);
    const idx = sibs.findIndex((n) => n.id === row.node.id);
    return move(pid, sec.id, row.parentId, zone === 'before' ? idx : idx + 1);
  };

  return (
    <div className="pages-inner">
      <div className="pane-title">
        <span>ページ</span>
        <span className="pane-title-buttons">
          <button className="icon-button" title="ページを追加" onClick={() => void addPage(null)}>
            ＋
          </button>
          <button className="icon-button" title="ページ一覧を閉じる" aria-label="ページ一覧を閉じる" aria-expanded={true} onClick={() => setPageList({ collapsed: true })}>
            «
          </button>
        </span>
      </div>
      <div className="page-items" role="tree" aria-label="ページ">
        {rows.map((row) => (
          <div
            key={row.node.id}
            role="treeitem"
            aria-selected={row.node.id === activePid}
            aria-level={row.depth + 1}
            aria-expanded={row.node.children.length ? !isFolded(row.node.id) : undefined}
            className={`page-item${row.node.id === activePid ? ' active' : ''}${drag?.over === row.node.id ? ` drop-${drag.zone}` : ''}`}
            style={{ paddingLeft: 4 + row.depth * 18 }}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData('application/x-sharenote-page', JSON.stringify({ sid: sec.id, pid: row.node.id }));
              draggedPage = row.node;
            }}
            onDragEnd={() => {
              draggedPage = null;
              setDrag(null);
            }}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes('application/x-sharenote-page')) return;
              const r = e.currentTarget.getBoundingClientRect();
              const y = (e.clientY - r.top) / r.height;
              let zone: 'before' | 'after' | 'child' = y < 0.3 ? 'before' : y > 0.7 ? 'after' : 'child';
              // respect the depth limit (dragged page from another section: unknown here, main checks)
              const levels = draggedPage ? subtreeLevels(draggedPage) : 1;
              const childOk = row.depth + 1 + levels <= MAX_PAGE_LEVEL && !(draggedPage && flatten([draggedPage]).some((x) => x.node.id === row.node.id));
              const siblingOk = row.depth + levels <= MAX_PAGE_LEVEL;
              if (zone === 'child' && !childOk) zone = y < 0.5 ? 'before' : 'after';
              if (zone !== 'child' && !siblingOk) {
                setDrag(null);
                return; // not a valid drop target: no preventDefault -> "not allowed" cursor
              }
              e.preventDefault();
              setDrag({ over: row.node.id, zone });
            }}
            onDragLeave={() => setDrag(null)}
            onDrop={(e) => void onDrop(e, row)}
            onClick={() => void openPage(nbId, sec.id, row.node.id)}
            onDoubleClick={() => menu(row)[2].onClick?.()}
            onContextMenu={(e) => showMenu(e, menu(row))}
            title={row.node.title}
          >
            {row.node.children.length ? (
              <button
                className={`fold-toggle${isFolded(row.node.id) ? ' folded' : ''}`}
                aria-label={isFolded(row.node.id) ? `サブページを展開（${flatten(row.node.children).length} 件）` : 'サブページを折りたたむ'}
                title={isFolded(row.node.id) ? `サブページを展開（${flatten(row.node.children).length} 件）` : 'サブページを折りたたむ'}
                onClick={(e) => {
                  e.stopPropagation();
                  setFolded(nbId, [row.node.id], !isFolded(row.node.id));
                }}
                onDoubleClick={(e) => e.stopPropagation()}
              />
            ) : (
              <span className="fold-spacer" />
            )}
            <span className="page-label">{(row.node.id === activePid ? liveTitle : row.node.title) || <span className="untitled">無題のページ</span>}</span>
          </div>
        ))}
      </div>
      <button className="add-button" onClick={() => void addPage(null)}>
        ＋ ページを追加
      </button>
    </div>
  );
}

export function Welcome() {
  return (
    <div className="welcome">
      <h1>ShareNote</h1>
      <p>ノートはすべてローカルドライブまたはネットワークドライブ（NAS / UNC パス）に保存されます。クラウドは使用しません。</p>
      <div className="row gap center">
        <button className="primary big" onClick={() => openModal({ type: 'newNotebook' })}>
          新しいノートブック
        </button>
        <button className="big" onClick={() => openModal({ type: 'openNotebook' })}>
          既存のノートブックを開く
        </button>
        <button className="big" onClick={() => openModal({ type: 'import' })}>
          インポート
        </button>
      </div>
    </div>
  );
}
