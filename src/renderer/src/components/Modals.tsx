import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { BackupEntry, BackupSettings, TagDef } from '../../../shared/types';
import { api, call, errorText, uuid } from '../api';
import { applyTree, flatten, loadNotebooks, selectNotebook, withError } from '../actions';
import { closeModal, confirmDialog, get, toast, useStore, type ModalDesc } from '../store';

function Dialog({ title, children, footer, onClose, wide }: { title: string; children: ReactNode; footer?: ReactNode; onClose: () => void; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-title">{title}</div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}

function PromptDialog({ m }: { m: Extract<ModalDesc, { type: 'prompt' }> }) {
  const [v, setV] = useState(m.value);
  const done = (r: string | null) => {
    closeModal();
    m.resolve(r);
  };
  return (
    <Dialog
      title={m.title}
      onClose={() => done(null)}
      footer={
        <>
          <button onClick={() => done(null)}>キャンセル</button>
          <button className="primary" disabled={!v.trim()} onClick={() => done(v.trim())}>
            OK
          </button>
        </>
      }
    >
      {m.label && <label className="field-label">{m.label}</label>}
      <input
        autoFocus
        className="text-input"
        value={v}
        onChange={(e) => setV(e.target.value)}
        onFocus={(e) => e.target.select()}
        onKeyDown={(e) => e.key === 'Enter' && v.trim() && done(v.trim())}
      />
    </Dialog>
  );
}

function ConfirmDialog({ m }: { m: Extract<ModalDesc, { type: 'confirm' }> }) {
  const done = (r: boolean) => {
    closeModal();
    m.resolve(r);
  };
  return (
    <Dialog
      title={m.title}
      onClose={() => done(false)}
      footer={
        <>
          <button autoFocus onClick={() => done(false)}>
            キャンセル
          </button>
          <button className={m.danger ? 'danger' : 'primary'} onClick={() => done(true)}>
            {m.okLabel ?? 'OK'}
          </button>
        </>
      }
    >
      <p className="pre">{m.message}</p>
    </Dialog>
  );
}

function PathField({ value, onChange, pickTitle, placeholder }: { value: string; onChange: (v: string) => void; pickTitle: string; placeholder?: string }) {
  return (
    <div className="path-field">
      <input className="text-input" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      <button
        onClick={async () => {
          const p = await withError(() => call(api.notebooks.pickFolder(pickTitle)));
          if (p) onChange(p);
        }}
      >
        参照…
      </button>
    </div>
  );
}

function NewNotebookDialog() {
  const [name, setName] = useState('');
  const [dir, setDir] = useState('');
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const info = await call(api.notebooks.create(dir.trim(), name.trim()));
      await loadNotebooks();
      closeModal();
      await selectNotebook(info.id);
      toast('success', `ノートブック「${info.name}」を作成しました。\n${info.path}`);
    } catch (e) {
      toast('error', errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="新しいノートブック"
      onClose={closeModal}
      footer={
        <>
          <button onClick={closeModal}>キャンセル</button>
          <button className="primary" disabled={!name.trim() || !dir.trim() || busy} onClick={create}>
            {busy ? '作成中…' : '作成'}
          </button>
        </>
      }
    >
      <label className="field-label">名前</label>
      <input className="text-input" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
      <label className="field-label">保存場所（ローカル / ネットワークドライブ / UNC パス）</label>
      <PathField value={dir} onChange={setDir} pickTitle="ノートブックの保存場所" placeholder="例: D:\Notes　Z:\Notes　\\NAS\Documents\Notes" />
      <p className="hint">指定したフォルダーの中に「{name.trim() || '名前'}.sharenote」フォルダーが作成されます。クラウドには保存されません。</p>
    </Dialog>
  );
}

function OpenNotebookDialog() {
  const [dir, setDir] = useState('');
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    try {
      const info = await call(api.notebooks.open(dir.trim()));
      await loadNotebooks();
      closeModal();
      await selectNotebook(info.id);
    } catch (e) {
      toast('error', errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="ノートブックを開く"
      onClose={closeModal}
      footer={
        <>
          <button onClick={closeModal}>キャンセル</button>
          <button className="primary" disabled={!dir.trim() || busy} onClick={open}>
            {busy ? '開いています…' : '開く'}
          </button>
        </>
      }
    >
      <label className="field-label">ノートブックフォルダー（*.sharenote）</label>
      <PathField value={dir} onChange={setDir} pickTitle="ノートブックフォルダーを選択" placeholder="例: \\NAS\Documents\Notes\会議.sharenote" />
    </Dialog>
  );
}

function fmtSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function BackupDialog({ nbId }: { nbId: string }) {
  const nbName = useStore((s) => s.notebooks.find((n) => n.id === nbId)?.name ?? '');
  const [settings, setSettings] = useState<BackupSettings>({ dir: '', keep: 30, autoIntervalMin: 60 });
  const [list, setList] = useState<BackupEntry[]>([]);
  const [busy, setBusy] = useState('');
  const reload = async () => {
    const l = await call(api.backup.list(nbId)).catch(() => []);
    setList(l);
  };
  useEffect(() => {
    void (async () => {
      const s = await call(api.backup.getSettings(nbId)).catch(() => null);
      if (s) setSettings(s);
      await reload();
    })();
  }, [nbId]);
  const saveSettings = async () => {
    const ok = await withError(() => call(api.backup.setSettings(nbId, settings)));
    if (ok !== undefined) {
      toast('success', 'バックアップ設定を保存しました。');
      await reload();
    }
  };
  const run = async () => {
    setBusy('backup');
    try {
      await call(api.backup.setSettings(nbId, settings));
      const r = await call(api.backup.run(nbId));
      toast('success', `バックアップを作成しました（検証済み）。\n${r.file}${r.warnings.length ? '\n' + r.warnings.join('\n') : ''}`);
      await reload();
    } catch (e) {
      toast('error', `バックアップに失敗しました:\n${errorText(e)}`);
    } finally {
      setBusy('');
    }
  };
  const restore = async (file: string, mode: 'new' | 'replace') => {
    const msg =
      mode === 'new'
        ? `このバックアップを新しいノートブックとして復元します（現在のノートブックは変更されません）。\n\n${file}`
        : `現在のノートブックの内容を、このバックアップの内容で置き換えます。\n置き換え前の状態は自動的にバックアップされます。\n他のユーザーが開いている場合は実行できません。\n\n${file}`;
    if (!(await confirmDialog(mode === 'new' ? '新しいノートブックとして復元' : 'ノートブックを置き換えて復元', msg, { danger: mode === 'replace', okLabel: '復元' }))) {
      openModalAgain();
      return;
    }
    openModalAgain();
    setBusy('restore');
    try {
      const info = await call(api.backup.restore(nbId, file, mode, null));
      await loadNotebooks();
      closeModal();
      await selectNotebook(info.id);
      toast('success', `復元しました: ${info.name}\n${info.path}`);
    } catch (e) {
      toast('error', `復元に失敗しました:\n${errorText(e)}`);
    } finally {
      setBusy('');
    }
  };
  const openModalAgain = () => useStore.setState({ modal: { type: 'backup', nbId } });
  return (
    <Dialog title={`バックアップと復元 — ${nbName}`} onClose={closeModal} wide footer={<button onClick={closeModal}>閉じる</button>}>
      <div className="form-grid">
        <label>バックアップ先</label>
        <div className="path-field">
          <input className="text-input" value={settings.dir} placeholder="例: E:\Backup　\\NAS2\Backup" onChange={(e) => setSettings({ ...settings, dir: e.target.value })} />
          <button
            onClick={async () => {
              const p = await withError(() => call(api.backup.pickDir()));
              if (p) setSettings({ ...settings, dir: p });
            }}
          >
            参照…
          </button>
        </div>
        <label>保持する世代数</label>
        <input className="text-input short" type="number" min={1} max={1000} value={settings.keep} onChange={(e) => setSettings({ ...settings, keep: Math.max(1, Number(e.target.value) || 1) })} />
        <label>自動バックアップ</label>
        <select value={settings.autoIntervalMin} onChange={(e) => setSettings({ ...settings, autoIntervalMin: Number(e.target.value) })}>
          <option value={0}>しない</option>
          <option value={15}>15 分ごと（変更がある場合）</option>
          <option value={60}>1 時間ごと（変更がある場合）</option>
          <option value={240}>4 時間ごと（変更がある場合）</option>
          <option value={1440}>1 日ごと（変更がある場合）</option>
        </select>
      </div>
      <div className="row gap">
        <button disabled={!settings.dir} onClick={saveSettings}>
          設定を保存
        </button>
        <button className="primary" disabled={!settings.dir || !!busy} onClick={run}>
          {busy === 'backup' ? 'バックアップ中…' : '今すぐバックアップ'}
        </button>
        <span className="spacer" />
        <button
          disabled={!!busy}
          onClick={async () => {
            const f = await withError(() => call(api.backup.pickArchive()));
            if (f) await restore(f, 'new');
          }}
        >
          ファイルから復元…
        </button>
      </div>
      <div className="backup-list">
        {list.length === 0 && <div className="empty">バックアップはまだありません。</div>}
        {list.map((b) => (
          <div key={b.file} className="backup-row">
            <div className="grow">
              <div>{new Date(b.createdAt).toLocaleString('ja-JP')}</div>
              <div className="sub">
                {b.pageCount} ページ・{fmtSize(b.size)}・{b.fileName}
              </div>
            </div>
            <button disabled={!!busy} onClick={() => restore(b.file, 'new')}>
              新しいノートブックとして復元
            </button>
            <button disabled={!!busy} className="danger-outline" onClick={() => restore(b.file, 'replace')}>
              置き換えて復元
            </button>
          </div>
        ))}
      </div>
      <p className="hint">バックアップは ZIP 形式で保存され、作成時に全ファイルのハッシュを検証しています。</p>
    </Dialog>
  );
}

const TAG_COLORS = ['#e03131', '#1971c2', '#2f9e44', '#f08c00', '#9c36b5', '#0c8599', '#495057', '#d6336c'];

function TagsDialog({ nbId }: { nbId: string }) {
  const tree = useStore((s) => s.trees[nbId]);
  const [defs, setDefs] = useState<TagDef[]>(tree?.manifest.tagDefinitions ?? []);
  const save = async () => {
    const t = await withError(() => call(api.notebooks.setTags(nbId, defs.filter((d) => d.name.trim()))));
    if (t) {
      applyTree(t);
      closeModal();
    }
  };
  return (
    <Dialog
      title="タグの管理"
      onClose={closeModal}
      footer={
        <>
          <button onClick={closeModal}>キャンセル</button>
          <button className="primary" onClick={save}>
            保存
          </button>
        </>
      }
    >
      {defs.map((d, i) => (
        <div key={d.id} className="row gap tag-row">
          <select className="color-select" value={d.color} style={{ color: d.color }} onChange={(e) => setDefs(defs.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)))}>
            {TAG_COLORS.map((c) => (
              <option key={c} value={c} style={{ color: c }}>
                ●
              </option>
            ))}
          </select>
          <input className="text-input" value={d.name} onChange={(e) => setDefs(defs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
          <button title="削除" onClick={() => setDefs(defs.filter((_, j) => j !== i))}>
            削除
          </button>
        </div>
      ))}
      <button onClick={() => setDefs([...defs, { id: uuid(), name: '新しいタグ', color: TAG_COLORS[defs.length % TAG_COLORS.length] }])}>＋ タグを追加</button>
      <p className="hint">タグを削除しても、コンテンツに付けられたタグ情報は残ります（表示されなくなります）。</p>
    </Dialog>
  );
}

function PageLinkDialog({ nbId }: { nbId: string }) {
  const tree = useStore((s) => s.trees[nbId]);
  const [q, setQ] = useState('');
  const items = useMemo(
    () =>
      (tree?.sections ?? []).flatMap((s) =>
        flatten(s.pages)
          .filter((x) => !q || x.node.title.toLowerCase().includes(q.toLowerCase()))
          .map((x) => ({ section: s, ...x })),
      ),
    [tree, q],
  );
  const pick = (sid: string, pid: string, title: string) => {
    closeModal();
    window.dispatchEvent(new CustomEvent('sharenote:insert-page-link', { detail: { href: `sharenote://page/${nbId}/${sid}/${pid}`, title } }));
  };
  return (
    <Dialog title="ページへのリンクを挿入" onClose={closeModal} footer={<button onClick={closeModal}>キャンセル</button>}>
      <input className="text-input" autoFocus placeholder="ページ名で絞り込み" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="link-list">
        {items.map((x) => (
          <div key={x.node.id} className="link-row" style={{ paddingLeft: 8 + x.depth * 16 }} onClick={() => pick(x.section.id, x.node.id, x.node.title || '無題')}>
            <span className="swatch" style={{ background: x.section.color }} /> {x.node.title || '無題'} <span className="sub">— {x.section.name}</span>
          </div>
        ))}
      </div>
    </Dialog>
  );
}

function ImportDialog() {
  const [file, setFile] = useState('');
  const [dir, setDir] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const info = await call(api.backup.importNotebook(file, dir));
      await loadNotebooks();
      closeModal();
      await selectNotebook(info.id);
      toast('success', `インポートしました: ${info.name}\n${info.path}`);
    } catch (e) {
      toast('error', `インポートに失敗しました:\n${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="ノートブックをインポート"
      onClose={closeModal}
      footer={
        <>
          <button onClick={closeModal}>キャンセル</button>
          <button className="primary" disabled={!file || !dir || busy} onClick={run}>
            {busy ? 'インポート中…' : 'インポート'}
          </button>
        </>
      }
    >
      <label className="field-label">エクスポート / バックアップファイル（*.sharenote.zip）</label>
      <div className="path-field">
        <input className="text-input" value={file} onChange={(e) => setFile(e.target.value)} />
        <button
          onClick={async () => {
            const f = await withError(() => call(api.backup.pickArchive()));
            if (f) setFile(f);
          }}
        >
          参照…
        </button>
      </div>
      <label className="field-label">展開先フォルダー</label>
      <PathField value={dir} onChange={setDir} pickTitle="インポート先フォルダー" />
      <p className="hint">新しい ID のノートブックとして展開されます（元のノートブックとは別物として扱われます）。</p>
    </Dialog>
  );
}

function AboutDialog() {
  const info = useStore((s) => s.appInfo);
  return (
    <Dialog title="ShareNote について" onClose={closeModal} footer={<button onClick={closeModal}>閉じる</button>}>
      <p>ShareNote {info?.version}（Electron {info?.electron}）</p>
      <p className="hint">
        すべてのデータはローカルドライブまたはネットワークドライブに保存され、クラウドサービスや外部サーバーには送信されません。テレメトリーもありません。
      </p>
      <p className="sub">
        ユーザー: {info?.user}@{info?.host}
      </p>
      <p className="sub">ローカル退避データ: {info?.journalDir}</p>
      <p className="sub">アプリの設定: {info?.settingsFile}</p>
      <div className="row gap">
        <button onClick={() => void call(api.app.openJournalFolder())}>退避フォルダーを開く</button>
        <button onClick={() => void call(api.app.openLogFolder())}>ログフォルダーを開く</button>
      </div>
    </Dialog>
  );
}

export function Modals() {
  const m = useStore((s) => s.modal);
  if (!m) return null;
  switch (m.type) {
    case 'prompt':
      return <PromptDialog m={m} />;
    case 'confirm':
      return <ConfirmDialog m={m} />;
    case 'newNotebook':
      return <NewNotebookDialog />;
    case 'openNotebook':
      return <OpenNotebookDialog />;
    case 'backup':
      return <BackupDialog nbId={m.nbId} />;
    case 'tags':
      return <TagsDialog nbId={m.nbId} />;
    case 'pageLink':
      return <PageLinkDialog nbId={m.nbId} />;
    case 'import':
      return <ImportDialog />;
    case 'about':
      return <AboutDialog />;
  }
}

void get;
