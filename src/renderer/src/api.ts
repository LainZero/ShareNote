// Typed access to the preload API. `call` unwraps IpcResult and throws ApiError.
import type { ShareNoteApi } from '../../shared/api';
import type { AppErrorInfo, IpcResult } from '../../shared/types';

declare global {
  interface Window {
    shareNote: ShareNoteApi;
  }
}

export const api = window.shareNote;

export class ApiError extends Error {
  constructor(public info: AppErrorInfo) {
    super(info.message);
  }
}

export async function call<T>(p: Promise<IpcResult<T>>): Promise<T> {
  const r = await p;
  if (!r.ok) throw new ApiError(r.error);
  return r.data;
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const i = e.info;
    return [i.message, i.path ? `場所: ${i.path}` : '', i.code ? `コード: ${i.code}` : '', i.hint ?? ''].filter(Boolean).join('\n');
  }
  return e instanceof Error ? e.message : String(e);
}

export function errorInfo(e: unknown): AppErrorInfo {
  if (e instanceof ApiError) return e.info;
  return { kind: 'unknown', message: e instanceof Error ? e.message : String(e) };
}

export const uuid = () => crypto.randomUUID();
