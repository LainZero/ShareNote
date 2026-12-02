// Atomic, verified file write:
//   tmp write + fsync -> read back + hash verify -> (keep .prev) -> rename over target.
// The original file is never modified until the final rename, so a crash or a
// disconnect at any point leaves either the old or the new complete file.
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { Fsx } from './fsx';
import { AppError, classify } from './errors';

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface AtomicWriteOptions {
  keepPrev?: boolean;
  /** Suffix unique to this process so two instances never share a tmp file. */
  tmpTag?: string;
  /**
   * Called when the target directory does not exist. Without it the write fails.
   * Notebook writes pass a guarded function that never re-creates a vanished notebook root.
   */
  ensureDir?: () => Promise<void>;
}

/** ensureDir for local files (journal, settings, index, extraction): create parents freely. */
export const mkdirParent = (fs: Fsx, target: string) => () => fs.mkdir(path.dirname(target));

export async function atomicWrite(fs: Fsx, target: string, data: Buffer | string, opts: AtomicWriteOptions = {}): Promise<void> {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const expected = sha256(buf);
  const tmp = `${target}.tmp-${opts.tmpTag ?? randomUUID().slice(0, 8)}`;
  try {
    try {
      await fs.writeFileSync(tmp, buf);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || !opts.ensureDir) throw e;
      await opts.ensureDir();
      await fs.writeFileSync(tmp, buf);
    }
    const back = await fs.readFile(tmp);
    if (sha256(back) !== expected) {
      throw new AppError('corrupt', '書き込み結果の検証に失敗しました（ハッシュ不一致）', 'EVERIFY', tmp);
    }
    if (opts.keepPrev) {
      try {
        await fs.copyFile(target, `${target}.prev`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    await renameWithRetry(fs, tmp, target);
  } catch (e) {
    try {
      await fs.unlink(tmp);
    } catch {
      /* best effort; stale tmp files are cleaned up later */
    }
    throw classify(e, target);
  }
}

async function renameWithRetry(fs: Fsx, from: string, to: string): Promise<void> {
  // On Windows a rename onto a file held open by another process (AV scanner,
  // indexer, another client) fails with EPERM/EBUSY/EACCES for a short time.
  const delays = [50, 100, 250, 500, 1000, 2000];
  for (let i = 0; ; i++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!transient || i >= delays.length) throw e;
      await sleep(delays[i]);
    }
  }
}

export async function readJson<T>(fs: Fsx, p: string): Promise<T> {
  const buf = await fs.readFile(p);
  try {
    return JSON.parse(buf.toString('utf8')) as T;
  } catch {
    throw new AppError('corrupt', `JSON の読み込みに失敗しました（ファイルが破損している可能性）: ${path.basename(p)}`, 'EJSON', p);
  }
}

/** Read JSON, falling back to the `.prev` generation if the main file is unreadable. */
export async function readJsonWithFallback<T>(fs: Fsx, p: string): Promise<{ value: T; fromPrev: boolean }> {
  try {
    return { value: await readJson<T>(fs, p), fromPrev: false };
  } catch (e) {
    const ae = classify(e, p);
    if (ae.kind !== 'corrupt') throw ae;
    const prev = `${p}.prev`;
    if (await fs.exists(prev)) return { value: await readJson<T>(fs, prev), fromPrev: true };
    throw ae;
  }
}

export function toJson(v: unknown): string {
  return JSON.stringify(v, null, 1);
}
