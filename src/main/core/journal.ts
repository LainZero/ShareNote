// Local journal (write-ahead buffer) on the local disk (%APPDATA%\ShareNote\journal).
// Every page save is written here first; the entry is removed only after the page
// has been written to the notebook location and verified. Survives crashes.
import * as path from 'node:path';
import type { Page } from '../../shared/types';
import type { Fsx } from './fsx';
import { atomicWrite, mkdirParent, readJson, toJson } from './atomic';

export interface JournalEntry {
  notebookId: string;
  notebookPath: string;
  sectionId: string;
  baseRev: number;
  page: Page;
  savedAt: string;
  /** Unique per put(); used to remove only the entry that was actually written. */
  token: string;
}

export class Journal {
  constructor(private fs: Fsx, private dir: string) {}

  private file(notebookId: string, pageId: string) {
    return path.join(this.dir, notebookId, `${pageId}.json`);
  }

  async put(e: JournalEntry): Promise<void> {
    const f = this.file(e.notebookId, e.page.id);
    await atomicWrite(this.fs, f, toJson(e), { ensureDir: mkdirParent(this.fs, f) });
  }

  async remove(notebookId: string, pageId: string): Promise<void> {
    try {
      await this.fs.unlink(this.file(notebookId, pageId));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }

  async get(notebookId: string, pageId: string): Promise<JournalEntry | null> {
    try {
      return await readJson<JournalEntry>(this.fs, this.file(notebookId, pageId));
    } catch {
      return null;
    }
  }

  async list(notebookId: string): Promise<JournalEntry[]> {
    const d = path.join(this.dir, notebookId);
    let names: string[];
    try {
      names = await this.fs.readdir(d);
    } catch {
      return [];
    }
    const out: JournalEntry[] = [];
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        out.push(await readJson<JournalEntry>(this.fs, path.join(d, n)));
      } catch {
        /* unreadable entry: leave it on disk for manual recovery */
      }
    }
    return out;
  }

  folder(notebookId: string): string {
    return path.join(this.dir, notebookId);
  }
}
