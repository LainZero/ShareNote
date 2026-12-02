// Backup / restore / export / import of notebooks as verified ZIP archives.
//  - consistent snapshot: structure files are re-read until their revisions are stable
//  - written to a tmp file, read back and every entry verified (SHA-256) before rename
//  - generations: keep the newest N archives per notebook
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import * as path from 'node:path';
import yazl from 'yazl';
import yauzl from 'yauzl';
import type { BackupEntry, BackupResult, NotebookManifest } from '../../shared/types';
import type { Fsx } from './fsx';
import { AppError, classify } from './errors';
import { atomicWrite, mkdirParent, sha256, toJson } from './atomic';
import { NOTEBOOK_EXT, NOTEBOOK_FILE } from './repo';
import { safeFolderName } from './service';

export const BACKUP_SUFFIX = '.sharenote.zip';
const MANIFEST = 'backup-manifest.json';

interface FileRec {
  path: string; // posix-style relative path inside the notebook folder
  sha256: string;
  size: number;
}

export interface BackupManifest {
  format: 'sharenote-backup';
  version: 1;
  notebookId: string;
  notebookName: string;
  createdAt: string;
  createdBy: string;
  pageCount: number;
  files: FileRec[];
  warnings: string[];
}

function stamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function walk(fs: Fsx, root: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const name of await fs.readdir(path.join(root, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    if (r === '.locks' || /\.tmp-[\w-]+$/.test(name) || name.endsWith('.prev')) continue;
    const st = await fs.stat(path.join(root, r));
    if (st.isDirectory()) out.push(...(await walk(fs, root, r)));
    else out.push(r);
  }
  return out;
}

function isStructure(rel: string) {
  return rel === NOTEBOOK_FILE || rel.endsWith('/section.json');
}

/** Hash a file as stored on disk by streaming it (assets can be large). */
function hashFile(p: string): Promise<{ hash: string; size: number }> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    let size = 0;
    createReadStream(p)
      .on('data', (c) => {
        h.update(c);
        size += (c as Buffer).length;
      })
      .on('error', reject)
      .on('end', () => resolve({ hash: h.digest('hex'), size }));
  });
}

export class BackupService {
  constructor(
    private fs: Fsx,
    private who: string,
    private tmpTag: string,
  ) {}

  /**
   * Create a verified archive of the notebook at `root`.
   * outFile given -> export to that file; otherwise into backupDir/<name>/ with generations.
   */
  async backup(root: string, opts: { backupDir?: string; outFile?: string; keep?: number }): Promise<BackupResult> {
    const fs = this.fs;
    const warnings: string[] = [];
    let manifest!: NotebookManifest;
    let jsonFiles = new Map<string, Buffer>();
    let otherFiles: string[] = [];
    try {
      // consistent snapshot of JSON files
      for (let attempt = 0; attempt < 4; attempt++) {
        const files = await walk(fs, root);
        jsonFiles = new Map();
        otherFiles = [];
        for (const rel of files) {
          if (rel.endsWith('.json') && !rel.startsWith('assets/')) jsonFiles.set(rel, await fs.readFile(path.join(root, rel)));
          else otherFiles.push(rel);
        }
        // verify structure revisions did not change while we were reading
        let stable = true;
        for (const [rel, buf] of jsonFiles) {
          if (!isStructure(rel)) continue;
          const now = await fs.readFile(path.join(root, rel)).catch(() => null);
          if (!now || sha256(now) !== sha256(buf)) {
            stable = false;
            break;
          }
        }
        if (stable) break;
        if (attempt === 3) warnings.push('バックアップ中に他のユーザーが構造を変更し続けたため、取得時点の内容が混在している可能性があります。');
      }
      const nbBuf = jsonFiles.get(NOTEBOOK_FILE);
      if (!nbBuf) throw new AppError('notFound', 'notebook.json がありません', 'ENOENT', root);
      manifest = JSON.parse(nbBuf.toString('utf8'));
    } catch (e) {
      throw classify(e, root);
    }

    const recs: FileRec[] = [];
    for (const [rel, buf] of jsonFiles) recs.push({ path: rel, sha256: sha256(buf), size: buf.length });
    for (const rel of otherFiles) {
      const { hash, size } = await hashFile(path.join(root, rel));
      recs.push({ path: rel, sha256: hash, size });
    }
    const bm: BackupManifest = {
      format: 'sharenote-backup',
      version: 1,
      notebookId: manifest.id,
      notebookName: manifest.name,
      createdAt: new Date().toISOString(),
      createdBy: this.who,
      pageCount: [...jsonFiles.keys()].filter((k) => /\/pages\/[^/]+\.json$/.test(k)).length,
      files: recs,
      warnings,
    };

    let finalFile: string;
    if (opts.outFile) finalFile = opts.outFile;
    else {
      if (!opts.backupDir) throw new AppError('invalid', 'バックアップ先が設定されていません', 'EINVAL');
      const dir = path.join(opts.backupDir, safeFolderName(manifest.name));
      finalFile = path.join(dir, `${safeFolderName(manifest.name)}_${stamp()}${BACKUP_SUFFIX}`);
    }
    const tmp = `${finalFile}.tmp-${this.tmpTag}`;
    try {
      await fs.mkdir(path.dirname(finalFile));
      await new Promise<void>((resolve, reject) => {
        const zip = new yazl.ZipFile();
        const out = createWriteStream(tmp);
        out.on('error', reject);
        out.on('close', () => resolve());
        zip.outputStream.on('error', reject).pipe(out);
        zip.addBuffer(Buffer.from(toJson(bm)), MANIFEST);
        for (const [rel, buf] of jsonFiles) zip.addBuffer(buf, `notebook/${rel}`);
        for (const rel of otherFiles) zip.addFile(path.join(root, rel), `notebook/${rel}`);
        zip.end();
      });
      // fsync is not exposed for streams; re-open and verify contents instead
      await this.verify(tmp);
      await fs.rename(tmp, finalFile);
    } catch (e) {
      await fs.unlink(tmp).catch(() => undefined);
      throw classify(e, finalFile);
    }
    if (!opts.outFile && opts.keep && opts.keep > 0) {
      const removed = await this.prune(path.dirname(finalFile), opts.keep).catch((e) => {
        warnings.push(`古い世代の削除に失敗しました: ${classify(e).message}`);
        return 0;
      });
      void removed;
    }
    return { file: finalFile, files: recs.length + 1, warnings };
  }

  /** Delete the oldest archives, keeping `keep` newest. Only touches *.sharenote.zip. */
  async prune(dir: string, keep: number): Promise<number> {
    const names = (await this.fs.readdir(dir)).filter((n) => n.endsWith(BACKUP_SUFFIX)).sort();
    const victims = names.slice(0, Math.max(0, names.length - keep));
    for (const v of victims) await this.fs.unlink(path.join(dir, v));
    return victims.length;
  }

  async list(backupDir: string, notebookName?: string): Promise<BackupEntry[]> {
    const dirs = notebookName ? [path.join(backupDir, safeFolderName(notebookName))] : [backupDir];
    const out: BackupEntry[] = [];
    for (const d of dirs) {
      let names: string[] = [];
      try {
        names = (await this.fs.readdir(d)).filter((n) => n.endsWith(BACKUP_SUFFIX));
      } catch (e) {
        if (classify(e).kind === 'notFound') continue;
        throw classify(e, d);
      }
      for (const n of names) {
        const f = path.join(d, n);
        try {
          const m = await this.readManifest(f);
          const st = await this.fs.stat(f);
          out.push({ file: f, fileName: n, createdAt: m.createdAt, size: st.size, pageCount: m.pageCount, notebookName: m.notebookName, notebookId: m.notebookId });
        } catch {
          /* not a valid archive: skip */
        }
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private open(file: string): Promise<yauzl.ZipFile> {
    return new Promise((resolve, reject) =>
      yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: false, validateEntrySizes: true }, (err, z) => (err || !z ? reject(err ?? new Error('zip open failed')) : resolve(z))),
    );
  }

  /** Iterate entries; handler receives entry and a lazy buffer reader. */
  private async each(file: string, fn: (name: string, read: () => Promise<Buffer>) => Promise<void>) {
    const z = await this.open(file);
    try {
      await new Promise<void>((resolve, reject) => {
        z.on('error', reject);
        z.on('end', () => resolve());
        z.on('entry', (entry: yauzl.Entry) => {
          const read = () =>
            new Promise<Buffer>((res, rej) =>
              z.openReadStream(entry, (err, s) => {
                if (err || !s) return rej(err);
                const chunks: Buffer[] = [];
                s.on('data', (c: Buffer) => chunks.push(c));
                s.on('error', rej);
                s.on('end', () => res(Buffer.concat(chunks)));
              }),
            );
          fn(entry.fileName, read).then(() => z.readEntry(), reject);
        });
        z.readEntry();
      });
    } finally {
      z.close();
    }
  }

  async readManifest(file: string): Promise<BackupManifest> {
    let m: BackupManifest | null = null;
    const z = await this.open(file);
    try {
      m = await new Promise<BackupManifest | null>((resolve, reject) => {
        z.on('error', reject);
        z.on('end', () => resolve(null));
        z.on('entry', (entry: yauzl.Entry) => {
          if (entry.fileName !== MANIFEST) return z.readEntry();
          z.openReadStream(entry, (err, s) => {
            if (err || !s) return reject(err);
            const chunks: Buffer[] = [];
            s.on('data', (c: Buffer) => chunks.push(c));
            s.on('end', () => {
              try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
              } catch (e) {
                reject(e);
              }
            });
          });
        });
        z.readEntry();
      });
    } finally {
      z.close();
    }
    if (!m || m.format !== 'sharenote-backup') throw new AppError('corrupt', 'ShareNote のバックアップファイルではありません', 'EFORMAT', file);
    return m;
  }

  /** Verify every file of an archive against its manifest. */
  async verify(file: string): Promise<BackupManifest> {
    const m = await this.readManifest(file);
    const expected = new Map(m.files.map((f) => [`notebook/${f.path}`, f.sha256]));
    const seen = new Set<string>();
    await this.each(file, async (name, read) => {
      if (name === MANIFEST || name.endsWith('/')) return;
      const exp = expected.get(name);
      if (!exp) throw new AppError('corrupt', `マニフェストにないファイルが含まれています: ${name}`, 'EVERIFY', file);
      if (sha256(await read()) !== exp) throw new AppError('corrupt', `バックアップの検証に失敗しました: ${name}`, 'EVERIFY', file);
      seen.add(name);
    });
    for (const k of expected.keys()) if (!seen.has(k)) throw new AppError('corrupt', `バックアップにファイルが欠けています: ${k}`, 'EVERIFY', file);
    return m;
  }

  private safeRel(name: string): string {
    const rel = name.slice('notebook/'.length);
    if (!name.startsWith('notebook/') || !rel || rel.includes('..') || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.includes('\\')) {
      throw new AppError('corrupt', `不正なパスがアーカイブに含まれています: ${name}`, 'EZIPSLIP');
    }
    return rel;
  }

  /** Extract a verified archive into a NEW folder (must not exist). */
  async extractTo(file: string, targetRoot: string): Promise<BackupManifest> {
    const m = await this.verify(file);
    if (await this.fs.exists(targetRoot)) throw new AppError('invalid', `復元先が既に存在します: ${targetRoot}`, 'EEXIST', targetRoot);
    await this.fs.mkdir(targetRoot);
    await this.each(file, async (name, read) => {
      if (name === MANIFEST || name.endsWith('/')) return;
      const rel = this.safeRel(name);
      const target = path.join(targetRoot, ...rel.split('/'));
      await atomicWrite(this.fs, target, await read(), { tmpTag: this.tmpTag, ensureDir: mkdirParent(this.fs, target) });
    });
    return m;
  }

  /** Restore as a new notebook (new id) under parentDir. Returns the new folder. */
  async restoreAsNew(file: string, parentDir: string, newName?: string): Promise<string> {
    const m = await this.readManifest(file);
    const name = newName ?? `${m.notebookName}（復元 ${stamp().slice(0, 13)}）`;
    const root = path.join(parentDir, safeFolderName(name) + NOTEBOOK_EXT);
    const tmpRoot = `${root}.restore-${this.tmpTag}`;
    try {
      await this.extractTo(file, tmpRoot);
      const nbFile = path.join(tmpRoot, NOTEBOOK_FILE);
      const nb = JSON.parse((await this.fs.readFile(nbFile)).toString('utf8')) as NotebookManifest;
      nb.id = randomUUID();
      nb.name = name;
      nb.updatedAt = new Date().toISOString();
      await atomicWrite(this.fs, nbFile, toJson(nb));
      if (await this.fs.exists(root)) throw new AppError('invalid', `復元先が既に存在します: ${root}`, 'EEXIST', root);
      await this.fs.rename(tmpRoot, root);
    } catch (e) {
      await this.fs.rm(tmpRoot).catch(() => undefined);
      throw classify(e, root);
    }
    return root;
  }

  /**
   * Replace the notebook folder `root` with the archive contents. The caller must have
   * closed the notebook and made a safety backup. The old folder is kept until the new
   * one is in place.
   */
  async restoreReplace(file: string, root: string, expectedId: string): Promise<void> {
    const m = await this.readManifest(file);
    if (m.notebookId !== expectedId) {
      throw new AppError('invalid', 'このバックアップは別のノートブックのものです。「新しいノートブックとして復元」を使用してください。', 'EIDMISMATCH', file);
    }
    const tmpRoot = `${root}.restore-${this.tmpTag}`;
    const oldRoot = `${root}.old-${stamp()}`;
    try {
      await this.extractTo(file, tmpRoot);
      await this.fs.rename(root, oldRoot);
      try {
        await this.fs.rename(tmpRoot, root);
      } catch (e) {
        await this.fs.rename(oldRoot, root).catch(() => undefined); // roll back
        throw e;
      }
    } catch (e) {
      await this.fs.rm(tmpRoot).catch(() => undefined);
      throw classify(e, root);
    }
    await this.fs.rm(oldRoot).catch(() => undefined);
  }
}
