// zod schemas validating every IPC argument coming from the renderer.
import * as path from 'node:path';
import { z } from 'zod';
import type { PMNode } from '../shared/types';

export const zId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'invalid id');
export const zName = z.string().trim().min(1).max(200);
export const zTitle = z.string().max(300);
export const zAbsPath = z
  .string()
  .min(3)
  .max(1000)
  .refine((p) => path.win32.isAbsolute(p) && !p.includes('\0'), 'absolute Windows path (drive letter or UNC) required');
const num = z.number().finite().min(-1e6).max(1e6);
export const zAssetId = z.string().regex(/^[a-f0-9]{64}(\.[a-z0-9]{1,10})?$/);
export const zColor = z.string().regex(/^#[0-9a-fA-F]{3,8}$/);

const zMark = z.object({ type: z.string().max(40), attrs: z.record(z.string(), z.unknown()).optional() });
export const zPMNode: z.ZodType<PMNode> = z.lazy(() =>
  z.object({
    type: z.string().max(40),
    attrs: z.record(z.string(), z.unknown()).optional(),
    content: z.array(zPMNode).max(20000).optional(),
    marks: z.array(zMark).max(20).optional(),
    text: z.string().max(1_000_000).optional(),
  }),
);

const base = {
  id: zId,
  x: num,
  y: num,
  width: z.number().finite().min(1).max(1e5),
  height: z.number().finite().min(0).max(1e5),
  zIndex: z.number().int().min(-1e6).max(1e6),
  tags: z.array(zId).max(50),
};

export const zObject = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('text'), doc: zPMNode }),
  z.object({
    ...base,
    type: z.literal('table'),
    colWidths: z.array(z.number().finite().min(10).max(5000)).max(100),
    rows: z.array(z.array(z.string().max(100_000)).max(100)).max(1000),
  }),
  z.object({ ...base, type: z.literal('image'), assetId: zAssetId, alt: z.string().max(2000).optional() }),
  z.object({ ...base, type: z.literal('attachment'), assetId: zAssetId, fileName: z.string().min(1).max(260), size: z.number().int().min(0) }),
  z.object({
    ...base,
    type: z.literal('ink'),
    tool: z.enum(['pen', 'highlighter']),
    color: zColor,
    strokeWidth: z.number().finite().min(0.5).max(100),
    vbWidth: z.number().finite().min(1).max(1e5),
    vbHeight: z.number().finite().min(1).max(1e5),
    strokes: z.array(z.object({ points: z.array(z.tuple([num, num, z.number().finite().min(0).max(1)])).max(20000) })).max(2000),
  }),
]);

export const zPage = z.object({
  schemaVersion: z.literal(1),
  id: zId,
  title: zTitle,
  createdAt: z.string().max(40),
  updatedAt: z.string().max(40),
  updatedBy: z.string().max(200),
  rev: z.number().int().min(0),
  contentHash: z.string().max(100),
  objects: z.array(zObject).max(5000),
});

export const zTagDefs = z.array(z.object({ id: zId, name: zName, color: zColor })).max(100);

const zScope = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }),
  z.object({ type: z.literal('notebook'), notebookId: zId }),
  z.object({ type: z.literal('section'), notebookId: zId, sectionId: zId }),
  z.object({ type: z.literal('page'), notebookId: zId, sectionId: zId, pageId: zId }),
]);
export const zSearch = z.object({ text: z.string().max(500), tagId: zId.optional(), scope: zScope });

export const zBackupSettings = z.object({
  dir: zAbsPath,
  keep: z.number().int().min(1).max(1000),
  autoIntervalMin: z.number().int().min(0).max(60 * 24 * 7),
});

export const zSectionPatch = z.object({ name: zName.optional(), color: zColor.optional() });
