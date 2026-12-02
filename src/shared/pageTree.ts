// Page hierarchy rules shared by Main (enforcement) and Renderer (UI).
import type { PageNode } from './types';

/** A top-level page is level 1; subpages may go down to this level. */
export const MAX_PAGE_LEVEL = 3;

/** 1-based level of a page in the tree (0 = not found). */
export function pageLevel(nodes: PageNode[], id: string, level = 1): number {
  for (const n of nodes) {
    if (n.id === id) return level;
    const l = pageLevel(n.children, id, level + 1);
    if (l) return l;
  }
  return 0;
}

/** Number of levels a page occupies including its subpages (leaf = 1). */
export function subtreeLevels(n: PageNode): number {
  return 1 + Math.max(0, ...n.children.map(subtreeLevels));
}

/** Whether a page (with its subpages) fits under parentId (null = top level). */
export function fitsUnder(nodes: PageNode[], parentId: string | null, node: PageNode | null): boolean {
  const parentLevel = parentId ? pageLevel(nodes, parentId) : 0;
  if (parentId && !parentLevel) return false;
  return parentLevel + (node ? subtreeLevels(node) : 1) <= MAX_PAGE_LEVEL;
}

export const DEPTH_LIMIT_MESSAGE = `サブページは ${MAX_PAGE_LEVEL} 階層まで（最上位のページを 1 階層目とします）です。`;
