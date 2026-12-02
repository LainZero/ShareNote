import { api, call } from '../api';
import { saveNow, syncNow, withError } from '../actions';
import { get, toast, useStore } from '../store';

function time(t?: number) {
  return t ? new Date(t).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
}

export function StatusBar() {
  const save = useStore((s) => s.save);
  const ps = useStore((s) => s.ps);
  const info = useStore((s) => s.notebooks.find((n) => n.id === s.activeNb));
  const dirty = !!ps && ps.version !== ps.savedVersion;
  const syncing = useStore((s) => s.syncing);

  let saveText = '';
  let saveCls = 'ok';
  if (save.state === 'saving') {
    saveText = '保存中…';
    saveCls = 'busy';
  } else if (dirty) {
    saveText = '未保存の変更があります（自動保存待ち）';
    saveCls = 'busy';
  } else if (save.state === 'retrying') {
    saveText = `ローカルに退避済み・保存先への書き込み待ち${save.attempt ? `（再試行 ${save.attempt} 回目）` : ''}: ${save.error?.message ?? ''}`;
    saveCls = 'warn';
  } else if (save.state === 'error') {
    saveText = `保存エラー: ${save.error?.message ?? ''}`;
    saveCls = 'error';
  } else if (save.state === 'conflict') {
    saveText = `競合コピーとして保存しました ${time(save.at)}`;
    saveCls = 'warn';
  } else if (save.state === 'saved') saveText = `保存済み ${time(save.at)}`;
  else if (ps) saveText = '保存済み';

  let connText = '';
  let connCls = 'ok';
  if (info) {
    const kind = info.isNetwork ? 'ネットワーク' : 'ローカル';
    if (info.connection === 'online') connText = `${kind}: 接続中`;
    else if (info.connection === 'offline') {
      connText = `${kind}: 切断（読み取り専用）`;
      connCls = 'error';
    } else if (info.connection === 'readonly-permission') {
      connText = `${kind}: 書き込み権限なし（読み取り専用）`;
      connCls = 'error';
    } else {
      connText = `${kind}: 利用不可`;
      connCls = 'error';
    }
  }

  const showRecovery = save.state === 'retrying' || save.state === 'error' || (info?.pendingSaves ?? 0) > 0;

  return (
    <div className="statusbar" role="status">
      <span className={`st save ${saveCls}`} title={save.error ? [save.error.message, save.error.path, save.error.code, save.error.hint].filter(Boolean).join('\n') : undefined}>
        ● {saveText}
      </span>
      {showRecovery && info && (
        <span className="st-actions">
          <button
            onClick={async () => {
              await saveNow();
              await withError(() => call(api.notebooks.retry(info.id)));
            }}
          >
            今すぐ再試行
          </button>
          <button
            onClick={async () => {
              const p = get().ps;
              if (!p) return;
              const f = await withError(() => call(api.pages.saveCopyAs(p.nbId, p.page)));
              if (f) toast('success', `ページのコピーを保存しました:\n${f}`);
            }}
          >
            別の場所に保存…
          </button>
          <button onClick={() => void call(api.app.openJournalFolder())}>退避フォルダーを開く</button>
        </span>
      )}
      <span className="spacer" />
      {info && info.pendingSaves > 0 && <span className="st warn">書き込み待ち {info.pendingSaves} ページ</span>}
      {info && info.otherSessions.length > 0 && (
        <span className="st" title={info.otherSessions.map((o) => `${o.user}（${o.host}）`).join('\n')}>
          👥 他に {info.otherSessions.length} 人が開いています
        </span>
      )}
      {info && (
        <button className="st-sync" title={'今すぐ同期 (Shift+F9)\n保存・書き込み待ちの再送・最新の内容の読み込みをすぐに行います'} disabled={syncing || info.connection === 'unavailable'} onClick={() => void syncNow()}>
          <span className={syncing ? 'spin' : undefined}>⟳</span> {syncing ? '同期中…' : '同期'}
        </button>
      )}
      {info && (
        <span className={`st conn ${connCls}`} title={[info.path, info.connectionDetail].filter(Boolean).join('\n')}>
          {info.isNetwork ? '🖧' : '💻'} {connText}
        </span>
      )}
      {info && (
        <span className="st path" title={info.path}>
          {info.path}
        </span>
      )}
    </div>
  );
}
