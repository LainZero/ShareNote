// Advisory locks stored in <notebook>/.locks.
//  - session-<instanceId>.json : who has the notebook open (heartbeat counter)
//  - page-<pageId>.json        : page edit lease
// Liveness is judged by whether the heartbeat counter changes, measured with OUR
// clock, so clock skew between PCs / NAS does not matter.
// Locks are advisory only; the revision check in the repository is the final guard.
import * as path from 'node:path';
import type { Fsx } from './fsx';
import type { SessionInfo } from '../../shared/types';
import { atomicWrite, readJson, toJson } from './atomic';
import { mkdirInside } from './repo';

export interface LockFile extends SessionInfo {
  counter: number;
  updatedAt: string;
  pageId?: string;
}

export interface Identity {
  instanceId: string;
  user: string;
  host: string;
}

export const HEARTBEAT_MS = 15000;
export const STALE_MS = 60000;
/** A lock whose own timestamp is this old is considered stale on first sight. */
const FIRST_SIGHT_STALE_MS = 5 * 60000;

export class LockManager {
  private counter = 0;
  private since = new Date().toISOString();
  private seen = new Map<string, { counter: number; at: number }>();
  private leases = new Set<string>();

  constructor(
    private fs: Fsx,
    private root: string,
    private me: Identity,
    private now: () => number = Date.now,
  ) {}

  private dir() {
    return path.join(this.root, '.locks');
  }
  private sessionFile(id = this.me.instanceId) {
    return path.join(this.dir(), `session-${id}.json`);
  }
  private pageFile(pageId: string) {
    return path.join(this.dir(), `page-${pageId}.json`);
  }

  private wopts() {
    return { tmpTag: this.me.instanceId.slice(0, 8), ensureDir: () => mkdirInside(this.fs, this.root, this.dir()) };
  }

  private body(pageId?: string): LockFile {
    return {
      instanceId: this.me.instanceId,
      user: this.me.user,
      host: this.me.host,
      since: this.since,
      counter: this.counter,
      updatedAt: new Date(this.now()).toISOString(),
      pageId,
    };
  }

  /** Writes session + all held page leases. Called every HEARTBEAT_MS. */
  async heartbeat(): Promise<void> {
    this.counter++;
    await atomicWrite(this.fs, this.sessionFile(), toJson(this.body()), this.wopts());
    for (const pid of this.leases) {
      const cur = await this.readLock(this.pageFile(pid));
      if (cur && cur.instanceId !== this.me.instanceId) {
        // someone took over the lease; we no longer hold it
        this.leases.delete(pid);
        continue;
      }
      await atomicWrite(this.fs, this.pageFile(pid), toJson(this.body(pid)), this.wopts());
    }
  }

  private async readLock(p: string): Promise<LockFile | null> {
    try {
      return await readJson<LockFile>(this.fs, p);
    } catch {
      return null;
    }
  }

  isAlive(l: LockFile): boolean {
    if (l.instanceId === this.me.instanceId) return true;
    const key = `${l.instanceId}:${l.pageId ?? ''}`;
    const t = this.now();
    const prev = this.seen.get(key);
    if (!prev) {
      this.seen.set(key, { counter: l.counter, at: t });
      const age = t - Date.parse(l.updatedAt);
      return !(Number.isFinite(age) && age > FIRST_SIGHT_STALE_MS);
    }
    if (prev.counter !== l.counter) {
      this.seen.set(key, { counter: l.counter, at: t });
      return true;
    }
    return t - prev.at < STALE_MS;
  }

  async otherSessions(): Promise<SessionInfo[]> {
    let names: string[] = [];
    try {
      names = await this.fs.readdir(this.dir());
    } catch {
      return [];
    }
    const out: SessionInfo[] = [];
    for (const n of names) {
      if (!n.startsWith('session-') || !n.endsWith('.json')) continue;
      const l = await this.readLock(path.join(this.dir(), n));
      if (!l || l.instanceId === this.me.instanceId) continue;
      if (this.isAlive(l)) out.push({ instanceId: l.instanceId, user: l.user, host: l.host, since: l.since });
    }
    return out;
  }

  /** Try to take the edit lease of a page. force=true takes it over from another holder. */
  async acquirePage(pageId: string, force = false): Promise<{ ok: boolean; lockedBy?: SessionInfo }> {
    const f = this.pageFile(pageId);
    const cur = await this.readLock(f);
    if (cur && cur.instanceId !== this.me.instanceId && this.isAlive(cur) && !force) {
      return { ok: false, lockedBy: { instanceId: cur.instanceId, user: cur.user, host: cur.host, since: cur.since } };
    }
    if (!cur) {
      try {
        await mkdirInside(this.fs, this.root, this.dir());
        await this.fs.writeFileSync(f, Buffer.from(toJson(this.body(pageId))), 'wx');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST' && !force) return this.acquirePage(pageId, false);
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        await atomicWrite(this.fs, f, toJson(this.body(pageId)), this.wopts());
      }
    } else {
      await atomicWrite(this.fs, f, toJson(this.body(pageId)), this.wopts());
    }
    this.leases.add(pageId);
    return { ok: true };
  }

  async releasePage(pageId: string): Promise<void> {
    if (!this.leases.has(pageId)) return;
    this.leases.delete(pageId);
    const cur = await this.readLock(this.pageFile(pageId));
    if (cur && cur.instanceId === this.me.instanceId) {
      try {
        await this.fs.unlink(this.pageFile(pageId));
      } catch {
        /* ignore */
      }
    }
  }

  holds(pageId: string) {
    return this.leases.has(pageId);
  }

  async releaseAll(): Promise<void> {
    for (const p of [...this.leases]) await this.releasePage(p).catch(() => undefined);
    try {
      await this.fs.unlink(this.sessionFile());
    } catch {
      /* ignore */
    }
  }
}
