// Error classification: turns low-level fs errors into user-facing information
// (kind, Japanese message, recommended action) so the cause can be identified.
import type { AppErrorInfo, ErrorKind } from '../../shared/types';

export class AppError extends Error {
  constructor(
    public kind: ErrorKind,
    message: string,
    public code?: string,
    public filePath?: string,
    public hint?: string,
  ) {
    super(message);
  }
  toInfo(): AppErrorInfo {
    return { kind: this.kind, message: this.message, code: this.code, path: this.filePath, hint: this.hint };
  }
}

const OFFLINE_CODES = new Set([
  'ENOTCONN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EIO',
  'UNKNOWN', // libuv maps several SMB errors (e.g. ERROR_NETNAME_DELETED) to UNKNOWN
  'ENXIO',
  'EAI_AGAIN',
]);

const HINTS: Record<ErrorKind, string> = {
  offline: 'ネットワークドライブ / NAS への接続を確認してください。接続が戻ると自動的に再保存されます。',
  timeout: 'NAS の応答がありません。ネットワークの状態を確認してください。自動的に再試行します。',
  permission: '保存先フォルダーへの書き込み権限を確認してください（共有のアクセス権・読み取り専用属性）。',
  noSpace: '保存先の空き容量を確保してください。編集内容はローカルに退避されています。',
  busy: 'ウイルス対策ソフトや他のアプリがファイルを使用中です。自動的に再試行します。',
  corrupt: '保存結果の検証に失敗しました。元のファイルは変更されていません。自動的に再試行します。',
  conflict: '他のユーザーまたは別のウィンドウが同じデータを更新しました。',
  notFound: 'ファイルまたはフォルダーが見つかりません。移動・削除されていないか確認してください。',
  readOnly: '現在は読み取り専用です。',
  invalid: '入力内容を確認してください。',
  unknown: '詳細をログ（%APPDATA%\\ShareNote\\logs）で確認してください。',
};

export function classify(err: unknown, filePath?: string): AppError {
  if (err instanceof AppError) return err;
  const e = err as NodeJS.ErrnoException;
  const code = e?.code;
  const p = filePath ?? (e?.path as string | undefined);
  const raw = e?.message ?? String(err);
  let kind: ErrorKind = 'unknown';
  let msg = raw;
  if (code === 'ETIMEDOUT') {
    kind = 'timeout';
    msg = `保存先が応答しません (${code})`;
  } else if (code && OFFLINE_CODES.has(code)) {
    kind = 'offline';
    msg = `保存先に接続できません (${code})`;
  } else if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    kind = 'permission';
    msg = `アクセスが拒否されました (${code})`;
  } else if (code === 'ENOSPC' || code === 'EDQUOT') {
    kind = 'noSpace';
    msg = `保存先の空き容量が不足しています (${code})`;
  } else if (code === 'EBUSY' || code === 'EAGAIN') {
    kind = 'busy';
    msg = `ファイルが他のプロセスで使用中です (${code})`;
  } else if (code === 'ENOENT') {
    kind = 'notFound';
    msg = `ファイルが見つかりません (${code})`;
  }
  return new AppError(kind, msg, code, p, HINTS[kind]);
}

export function hintFor(kind: ErrorKind): string {
  return HINTS[kind];
}

/** Errors that mean "the storage location is (probably) gone" rather than a per-file problem. */
export function isConnectivityError(e: AppError): boolean {
  return e.kind === 'offline' || e.kind === 'timeout';
}
