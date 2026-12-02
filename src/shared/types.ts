// Data structures shared by Main and Renderer.
// Files on disk follow these shapes exactly (see docs/DATA_FORMAT.md).

export const SCHEMA_VERSION = 1 as const;

export interface TagDef {
  id: string;
  name: string;
  color: string;
}

export interface NotebookManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  sectionOrder: string[];
  tagDefinitions: TagDef[];
  rev: number;
}

export interface PageNode {
  id: string;
  title: string;
  children: PageNode[];
}

export interface SectionManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  color: string;
  pages: PageNode[];
  rev: number;
}

/** ProseMirror / TipTap JSON document. */
export interface PMNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PMNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
}

export interface BaseObject {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  tags: string[];
}

export interface TextObject extends BaseObject {
  type: 'text';
  doc: PMNode;
}

export interface TableObject extends BaseObject {
  type: 'table';
  colWidths: number[];
  rows: string[][];
}

export interface ImageObject extends BaseObject {
  type: 'image';
  assetId: string;
  alt?: string;
}

export interface AttachmentObject extends BaseObject {
  type: 'attachment';
  assetId: string;
  fileName: string;
  size: number;
}

export interface InkStroke {
  /** [x, y, pressure] relative to the object's original viewBox. */
  points: [number, number, number][];
}

export interface InkObject extends BaseObject {
  type: 'ink';
  tool: 'pen' | 'highlighter';
  color: string;
  strokeWidth: number;
  /** Original drawing box; strokes are scaled to width/height when resized. */
  vbWidth: number;
  vbHeight: number;
  strokes: InkStroke[];
}

export type CanvasObject = TextObject | TableObject | ImageObject | AttachmentObject | InkObject;
export type CanvasObjectType = CanvasObject['type'];

export interface Page {
  schemaVersion: 1;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
  rev: number;
  contentHash: string;
  objects: CanvasObject[];
}

// ---------- runtime state exchanged over IPC ----------

export type ConnectionState = 'online' | 'offline' | 'readonly-permission' | 'unavailable';

export interface NotebookInfo {
  id: string;
  name: string;
  path: string;
  isNetwork: boolean;
  connection: ConnectionState;
  connectionDetail?: string;
  otherSessions: SessionInfo[];
  pendingSaves: number;
}

export interface SessionInfo {
  instanceId: string;
  user: string;
  host: string;
  since: string;
}

export interface NotebookTree {
  info: NotebookInfo;
  manifest: NotebookManifest;
  sections: SectionManifest[];
}

export type ErrorKind =
  | 'offline'
  | 'permission'
  | 'noSpace'
  | 'busy'
  | 'corrupt'
  | 'conflict'
  | 'notFound'
  | 'readOnly'
  | 'invalid'
  | 'timeout'
  | 'unknown';

export interface AppErrorInfo {
  kind: ErrorKind;
  message: string;
  code?: string;
  path?: string;
  hint?: string;
}

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: AppErrorInfo };

export type SaveResult =
  | { status: 'saved'; rev: number; contentHash: string }
  | { status: 'pending'; error: AppErrorInfo }
  | { status: 'conflict'; copyPageId: string; copyTitle: string; disk: Page | null };

export interface SaveStatusEvent {
  notebookId: string;
  sectionId: string;
  pageId: string;
  state: 'saving' | 'saved' | 'retrying' | 'conflict';
  rev?: number;
  contentHash?: string;
  error?: AppErrorInfo;
  attempt?: number;
  copyPageId?: string;
  copyTitle?: string;
}

export interface PageLease {
  ok: boolean;
  lockedBy?: SessionInfo;
}

/** Result of a forced sync (Shift+F9). */
export interface SyncResult {
  connection: ConnectionState;
  connectionDetail?: string;
  /** pages written from the local journal to the notebook location */
  written: number;
  /** pages that were saved as conflict copies instead */
  conflicts: number;
  /** pages still only in the local journal */
  pending: number;
  /** sections / page tree changed on disk */
  treeChanged: boolean;
}

export interface PollResult {
  treeChanged: boolean;
  /** Current revision of the requested page on disk (null = missing / not requested). */
  pageRev: number | null;
  pageHash: string | null;
}

export interface RecoveryNotice {
  notebookId: string;
  recovered: number;
  conflicts: number;
}

export type SearchScope =
  | { type: 'all' }
  | { type: 'notebook'; notebookId: string }
  | { type: 'section'; notebookId: string; sectionId: string }
  | { type: 'page'; notebookId: string; sectionId: string; pageId: string };

export interface SearchQuery {
  text: string;
  tagId?: string;
  scope: SearchScope;
}

export interface SearchHit {
  notebookId: string;
  notebookName: string;
  sectionId: string;
  sectionName: string;
  pageId: string;
  pageTitle: string;
  snippet: string;
  objectIds: string[];
  score: number;
}

export interface BackupSettings {
  dir: string;
  keep: number;
  autoIntervalMin: number; // 0 = disabled
}

export interface BackupEntry {
  file: string;
  fileName: string;
  createdAt: string;
  size: number;
  pageCount: number;
  notebookName: string;
  notebookId: string;
}

export interface BackupResult {
  file: string;
  files: number;
  warnings: string[];
}

export interface ConflictCopy {
  file: string;
  createdAt: string;
}
