// The complete API exposed to the renderer via preload (contextBridge).
// Each method maps to exactly one IPC channel `${namespace}:${method}`.
import type {
  BackupEntry,
  BackupResult,
  BackupSettings,
  IpcResult,
  NotebookInfo,
  NotebookTree,
  Page,
  PageLease,
  PollResult,
  SaveResult,
  SearchHit,
  SearchQuery,
  SyncResult,
  TagDef,
} from './types';

type R<T> = Promise<IpcResult<T>>;

export interface AppInfo {
  version: string;
  user: string;
  host: string;
  instanceId: string;
  userDataDir: string;
  journalDir: string;
  /** application settings file (settings.json next to the exe, or the %APPDATA% fallback) */
  settingsFile: string;
  electron: string;
}

export interface ImportedAsset {
  assetId: string;
  fileName: string;
  size: number;
  isImage: boolean;
}

export interface ShareNoteApi {
  app: {
    info(): R<AppInfo>;
    openJournalFolder(): R<void>;
    openLogFolder(): R<void>;
    flushDone(): R<void>;
    getTheme(): R<ThemeInfo>;
    setTheme(theme: ThemeSetting): R<ThemeInfo>;
    getMinimizeToTray(): R<boolean>;
    setMinimizeToTray(on: boolean): R<boolean>;
  };
  notebooks: {
    list(): R<NotebookInfo[]>;
    pickFolder(title: string): R<string | null>;
    create(parentDir: string, name: string): R<NotebookInfo>;
    open(path: string): R<NotebookInfo>;
    close(id: string): R<void>;
    tree(id: string): R<NotebookTree>;
    refresh(id: string): R<NotebookTree>;
    rename(id: string, name: string): R<NotebookTree>;
    remove(id: string): R<void>;
    reveal(id: string): R<void>;
    setTags(id: string, defs: TagDef[]): R<NotebookTree>;
    retry(id: string): R<void>;
    /** forced sync (Shift+F9) */
    sync(id: string): R<SyncResult>;
  };
  sections: {
    create(nb: string, name: string): R<{ tree: NotebookTree; sectionId: string; pageId: string }>;
    update(nb: string, sid: string, patch: { name?: string; color?: string }): R<NotebookTree>;
    remove(nb: string, sid: string): R<NotebookTree>;
    reorder(nb: string, order: string[]): R<NotebookTree>;
  };
  pages: {
    create(nb: string, sid: string, title: string, parentId: string | null, afterId: string | null): R<{ tree: NotebookTree; pageId: string }>;
    get(nb: string, sid: string, pid: string): R<{ page: Page; fromJournal: boolean }>;
    save(nb: string, sid: string, page: Page, baseRev: number): R<SaveResult>;
    rename(nb: string, sid: string, pid: string, title: string): R<NotebookTree>;
    remove(nb: string, sid: string, pid: string): R<NotebookTree>;
    duplicate(nb: string, sid: string, pid: string): R<{ tree: NotebookTree; pageId: string }>;
    move(nb: string, fromSid: string, pid: string, toSid: string, parentId: string | null, index: number): R<NotebookTree>;
    acquire(nb: string, pid: string, force: boolean): R<PageLease>;
    release(nb: string, pid: string): R<void>;
    poll(nb: string, sid: string | null, pid: string | null): R<PollResult>;
    exportHtml(nb: string, page: Page): R<string | null>;
    saveCopyAs(nb: string, page: Page): R<string | null>;
  };
  assets: {
    pickAndImport(nb: string, kind: 'image' | 'file'): R<ImportedAsset[]>;
    importData(nb: string, data: Uint8Array, fileName: string): R<ImportedAsset>;
    openAttachment(nb: string, assetId: string, fileName: string): R<void>;
  };
  search: {
    query(q: SearchQuery): R<SearchHit[]>;
  };
  backup: {
    getSettings(nb: string): R<BackupSettings | null>;
    setSettings(nb: string, s: BackupSettings): R<void>;
    pickDir(): R<string | null>;
    run(nb: string): R<BackupResult>;
    list(nb: string): R<BackupEntry[]>;
    restore(nb: string, file: string, mode: 'new' | 'replace', parentDir: string | null): R<NotebookInfo>;
    pickArchive(): R<string | null>;
    exportNotebook(nb: string): R<string | null>;
    importNotebook(file: string, parentDir: string): R<NotebookInfo>;
  };
  shell: {
    openExternal(url: string): R<void>;
  };
  events: {
    on(channel: EventChannel, cb: (payload: unknown) => void): () => void;
  };
}

export type ThemeSetting = 'system' | 'light' | 'dark';
export interface ThemeInfo {
  setting: ThemeSetting;
  /** what is actually shown (OS setting resolved) */
  dark: boolean;
}

export const EVENT_CHANNELS = ['theme-changed', 'notebook-state', 'tree-changed', 'save-status', 'recovery', 'flush-request', 'backup-done', 'notebooks-changed'] as const;
export type EventChannel = (typeof EVENT_CHANNELS)[number];

/** Namespaces and methods (used by preload to build the API and by main to check registration). */
export const API_SHAPE = {
  app: ['info', 'openJournalFolder', 'openLogFolder', 'flushDone', 'getTheme', 'setTheme', 'getMinimizeToTray', 'setMinimizeToTray'],
  notebooks: ['list', 'pickFolder', 'create', 'open', 'close', 'tree', 'refresh', 'rename', 'remove', 'reveal', 'setTags', 'retry', 'sync'],
  sections: ['create', 'update', 'remove', 'reorder'],
  pages: ['create', 'get', 'save', 'rename', 'remove', 'duplicate', 'move', 'acquire', 'release', 'poll', 'exportHtml', 'saveCopyAs'],
  assets: ['pickAndImport', 'importData', 'openAttachment'],
  search: ['query'],
  backup: ['getSettings', 'setSettings', 'pickDir', 'run', 'list', 'restore', 'pickArchive', 'exportNotebook', 'importNotebook'],
  shell: ['openExternal'],
} as const;
