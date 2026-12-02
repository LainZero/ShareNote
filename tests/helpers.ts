import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRealFs, type Fsx } from '../src/main/core/fsx';

export async function tmpDir(prefix = 'sn-test-'): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

export type FaultOp = keyof Fsx;
export interface Fault {
  op: FaultOp;
  code: string;
  /** only paths matching */
  match?: RegExp;
  /** fail this many times (default: forever) */
  times?: number;
}

/** Real fs with injectable failures, used to simulate NAS / network problems. */
export class FaultyFs implements Fsx {
  faults: Fault[] = [];
  offline = false;
  inner: Fsx = createRealFs(5000);

  private check(op: FaultOp, p: string) {
    if (this.offline) throw Object.assign(new Error(`simulated disconnect: ${p}`), { code: 'ENOTCONN', path: p });
    for (const f of this.faults) {
      if (f.op !== op) continue;
      if (f.match && !f.match.test(p)) continue;
      if (f.times !== undefined) {
        if (f.times <= 0) continue;
        f.times--;
      }
      throw Object.assign(new Error(`simulated ${f.code} on ${op}: ${p}`), { code: f.code, path: p });
    }
  }
  readFile = async (p: string) => (this.check('readFile', p), this.inner.readFile(p));
  writeFileSync = async (p: string, d: Buffer, flag?: 'w' | 'wx') => (this.check('writeFileSync', p), this.inner.writeFileSync(p, d, flag));
  rename = async (a: string, b: string) => (this.check('rename', b), this.inner.rename(a, b));
  copyFile = async (a: string, b: string) => (this.check('copyFile', b), this.inner.copyFile(a, b));
  unlink = async (p: string) => (this.check('unlink', p), this.inner.unlink(p));
  stat = async (p: string) => (this.check('stat', p), this.inner.stat(p));
  mkdir = async (p: string) => (this.check('mkdir', p), this.inner.mkdir(p));
  readdir = async (p: string) => (this.check('readdir', p), this.inner.readdir(p));
  rm = async (p: string) => (this.check('rm', p), this.inner.rm(p));
  exists = async (p: string) => (this.check('exists', p), this.inner.exists(p));
}

export function identity(name = 'alice') {
  return { instanceId: randomUUID(), user: name, host: `${name}-pc` };
}
