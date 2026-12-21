// Export a page as a self-contained HTML file (images embedded as data URLs).
import type { Page } from '../../shared/types';
import { escapeHtml, pmToHtml } from '../../shared/pm';
import { strokePath } from '../../shared/ink';

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
};

export function mimeOf(assetId: string): string {
  const ext = assetId.split('.')[1]?.toLowerCase() ?? '';
  return MIME[ext] ?? 'application/octet-stream';
}

export async function pageToHtml(page: Page, readAsset: (id: string) => Promise<Buffer>): Promise<string> {
  const parts: string[] = [];
  let maxX = 800;
  let maxY = 600;
  for (const o of [...page.objects].sort((a, b) => a.zIndex - b.zIndex)) {
    maxX = Math.max(maxX, o.x + o.width + 40);
    maxY = Math.max(maxY, o.y + o.height + 40);
    const pos = `left:${o.x}px;top:${o.y}px;width:${o.width}px;z-index:${o.zIndex}`;
    switch (o.type) {
      case 'text':
        parts.push(`<div class="obj text" style="${pos}">${pmToHtml(o.doc)}</div>`);
        break;
      case 'table':
        parts.push(
          `<table class="obj" style="${pos}">${o.rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c).replace(/\n/g, '<br>')}</td>`).join('')}</tr>`).join('')}</table>`,
        );
        break;
      case 'image': {
        let src = '';
        try {
          src = `data:${mimeOf(o.assetId)};base64,${(await readAsset(o.assetId)).toString('base64')}`;
        } catch {
          /* missing asset */
        }
        parts.push(`<img class="obj" style="${pos};height:${o.height}px" src="${src}" alt="${escapeHtml(o.alt ?? '')}">`);
        break;
      }
      case 'attachment':
        parts.push(`<div class="obj att" style="${pos}">📎 ${escapeHtml(o.fileName)} (${Math.ceil(o.size / 1024)} KB)</div>`);
        break;
      case 'ink': {
        const hl = o.tool === 'highlighter';
        const paths = o.strokes.map((s) => `<path d="${strokePath(s.points, o.strokeWidth, hl)}"/>`).join('');
        parts.push(
          `<svg class="obj" style="${pos};height:${o.height}px;${hl ? 'mix-blend-mode:multiply;opacity:.45' : ''}" viewBox="0 0 ${o.vbWidth} ${o.vbHeight}" preserveAspectRatio="none"><g fill="${escapeHtml(o.color)}">${paths}</g></svg>`,
        );
        break;
      }
    }
  }
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${escapeHtml(page.title)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>body{font-family:'Yu Gothic UI','Meiryo',sans-serif;margin:0}h1{margin:16px 40px;font-weight:400}
.canvas{position:relative;width:${maxX}px;height:${maxY}px}.obj{position:absolute}.text{white-space:pre-wrap;tab-size:4}.text p{margin:0 0 4px}
table.obj{border-collapse:collapse}td{border:1px solid #999;padding:4px 6px;vertical-align:top}
.att{border:1px solid #ccc;border-radius:4px;padding:6px 10px;background:#f7f7f7}ul.tasks{list-style:none;padding-left:4px}</style></head>
<body><h1>${escapeHtml(page.title)}</h1><div class="canvas">${parts.join('\n')}</div></body></html>`;
}
