// File-system abstraction. All storage code goes through this interface so that
// (a) every call has a timeout (SMB calls can block for a long time when a NAS drops), and
// (b) tests can inject faults (ENOSPC, EACCES, EBUSY, disconnects, partial writes).
import * as fsp from 'node:fs/promises';
import type { Stats } from 'node:fs';

export interface Fsx {
  readFile(p: string): Promise<Buffer>;
  /** Writes and fsyncs (FlushFileBuffers) before closing. flag 'wx' = fail if exists. */
  writeFileSync(p: string, data: Buffer, flag?: 'w' | 'wx'): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string): Promise<void>;
  unlink(p: string): Promise<void>;
  stat(p: string): Promise<Stats>;
  mkdir(p: string): Promise<void>;
  readdir(p: string): Promise<string[]>;
  rm(p: string): Promise<void>;
  exists(p: string): Promise<boolean>;
}

export class TimeoutError extends Error {
  code = 'ETIMEDOUT';
  constructor(op: string, p: string, ms: number) {
    super(`${op} がタイムアウトしました (${ms}ms): ${p}`);
    (this as unknown as { path: string }).path = p;
  }
}

function withTimeout<T>(op: string, p: string, ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(op, p, ms)), ms);
  });
  return Promise.race([work, t]).finally(() => clearTimeout(timer));
}

export function createRealFs(timeoutMs = 15000): Fsx {
  const T = <X>(op: string, p: string, w: Promise<X>) => withTimeout(op, p, timeoutMs, w);
  return {
    readFile: (p) => T('read', p, fsp.readFile(p)),
    writeFileSync: (p, data, flag = 'w') =>
      T(
        'write',
        p,
        (async () => {
          const fh = await fsp.open(p, flag);
          try {
            await fh.writeFile(data);
            await fh.sync();
          } finally {
            await fh.close();
          }
        })(),
      ),
    rename: (a, b) => T('rename', a, fsp.rename(a, b)),
    copyFile: (a, b) => T('copy', a, fsp.copyFile(a, b)),
    unlink: (p) => T('unlink', p, fsp.unlink(p)),
    stat: (p) => T('stat', p, fsp.stat(p)),
    mkdir: (p) => T('mkdir', p, fsp.mkdir(p, { recursive: true }).then(() => undefined)),
    readdir: (p) => T('readdir', p, fsp.readdir(p)),
    rm: (p) => T('rm', p, fsp.rm(p, { recursive: true, force: true, maxRetries: 3 })),
    exists: (p) =>
      T(
        'stat',
        p,
        fsp.stat(p).then(
          () => true,
          (e: NodeJS.ErrnoException) => {
            if (e.code === 'ENOENT') return false;
            throw e;
          },
        ),
      ),
  };
}
