import type { SearchScope } from '../../../shared/types';
import { api, call, errorText } from '../api';
import { openPage, selectNotebook } from '../actions';
import { get, set, toast, useStore } from '../store';

export async function runSearch() {
  const s = get();
  const q = s.search;
  const ps = s.ps;
  let scope: SearchScope = { type: 'all' };
  if (q.scope !== 'all' && s.activeNb) {
    const sid = s.activeSection[s.activeNb];
    if (q.scope === 'notebook') scope = { type: 'notebook', notebookId: s.activeNb };
    else if (q.scope === 'section' && sid) scope = { type: 'section', notebookId: s.activeNb, sectionId: sid };
    else if (q.scope === 'page' && ps) scope = { type: 'page', notebookId: ps.nbId, sectionId: ps.sid, pageId: ps.page.id };
  }
  if (!q.text.trim() && !q.tagId) return;
  set({ search: { ...q, busy: true, open: true } });
  try {
    const results = await call(api.search.query({ text: q.text, tagId: q.tagId || undefined, scope }));
    set((st) => ({ search: { ...st.search, results, busy: false } }));
  } catch (e) {
    set((st) => ({ search: { ...st.search, busy: false } }));
    toast('error', errorText(e));
  }
}

export function SearchBox() {
  const q = useStore((s) => s.search);
  const defs = useStore((s) => (s.activeNb ? s.trees[s.activeNb]?.manifest.tagDefinitions : undefined)) ?? [];
  const upd = (patch: Partial<typeof q>) => set((s) => ({ search: { ...s.search, ...patch } }));
  return (
    <div className="search-box" role="search">
      <input
        className="search-input"
        placeholder="検索 (Ctrl+F)"
        value={q.text}
        onChange={(e) => upd({ text: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void runSearch();
          if (e.key === 'Escape') upd({ open: false });
        }}
        aria-label="検索語"
      />
      <select value={q.scope} onChange={(e) => upd({ scope: e.target.value as typeof q.scope })} title="検索範囲" aria-label="検索範囲">
        <option value="all">すべてのノートブック</option>
        <option value="notebook">このノートブック</option>
        <option value="section">このセクション</option>
        <option value="page">このページ</option>
      </select>
      <select value={q.tagId} onChange={(e) => upd({ tagId: e.target.value })} title="タグで絞り込み" aria-label="タグ">
        <option value="">タグ: すべて</option>
        {defs.map((d) => (
          <option key={d.id} value={d.id}>
            タグ: {d.name}
          </option>
        ))}
      </select>
      <button onClick={() => void runSearch()}>検索</button>
    </div>
  );
}

function Highlight({ text, q }: { text: string; q: string }) {
  const words = q.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return <>{text}</>;
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return (
    <>
      {text.split(re).map((part, i) =>
        i % 2 ? (
          <mark key={i}>{part}</mark>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

export function SearchPanel() {
  const q = useStore((s) => s.search);
  if (!q.open) return null;
  return (
    <div className="search-panel" role="region" aria-label="検索結果">
      <div className="pane-title">
        <span>検索結果{q.results ? `（${q.results.length} 件）` : ''}</span>
        <button className="icon-button" title="閉じる" onClick={() => set((s) => ({ search: { ...s.search, open: false } }))}>
          ×
        </button>
      </div>
      {q.busy && <div className="empty">検索中…</div>}
      {!q.busy && q.results?.length === 0 && <div className="empty">見つかりませんでした。</div>}
      <div className="search-results">
        {q.results?.map((h) => (
          <div
            key={`${h.notebookId}:${h.pageId}`}
            className="search-hit"
            onClick={async () => {
              if (get().activeNb !== h.notebookId) await selectNotebook(h.notebookId);
              await openPage(h.notebookId, h.sectionId, h.pageId, { highlight: h.objectIds });
            }}
          >
            <div className="hit-title">
              <Highlight text={h.pageTitle || '無題のページ'} q={q.text} />
            </div>
            <div className="hit-path">
              {h.notebookName} › {h.sectionName}
            </div>
            <div className="hit-snippet">
              <Highlight text={h.snippet} q={q.text} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
