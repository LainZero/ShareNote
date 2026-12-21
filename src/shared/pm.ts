// Helpers to turn stored ProseMirror JSON into plain text (search) and HTML (export).
import type { CanvasObject, PMNode } from './types';
import { sanitizeFontFamily } from './fonts';

const BLOCKS = new Set(['paragraph', 'heading', 'listItem', 'taskItem', 'blockquote', 'codeBlock']);

export function pmToText(node: PMNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  const inner = (node.content ?? []).map(pmToText).join('');
  return BLOCKS.has(node.type) ? inner + '\n' : inner;
}

export function objectText(o: CanvasObject): string {
  switch (o.type) {
    case 'text':
      return pmToText(o.doc).trim();
    case 'table':
      return o.rows.map((r) => r.join('\t')).join('\n');
    case 'attachment':
      return o.fileName;
    case 'image':
      return o.alt ?? '';
    default:
      return '';
  }
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeCssValue(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  return /^[#a-zA-Z0-9 ,.'"()%-]{1,80}$/.test(v) ? v.replace(/["]/g, "'") : null;
}

function markWrap(html: string, mark: { type: string; attrs?: Record<string, unknown> }): string {
  switch (mark.type) {
    case 'bold':
      return `<strong>${html}</strong>`;
    case 'italic':
      return `<em>${html}</em>`;
    case 'underline':
      return `<u>${html}</u>`;
    case 'strike':
      return `<s>${html}</s>`;
    case 'code':
      return `<code>${html}</code>`;
    case 'link': {
      const href = typeof mark.attrs?.href === 'string' ? mark.attrs.href : '';
      const ok = /^(https?:|mailto:)/i.test(href);
      return ok ? `<a href="${escapeHtml(href)}">${html}</a>` : `<span class="page-link" title="${escapeHtml(href)}">${html}</span>`;
    }
    case 'textStyle': {
      const styles: string[] = [];
      const c = safeCssValue(mark.attrs?.color);
      const f = safeCssValue(sanitizeFontFamily(mark.attrs?.fontFamily));
      const s = safeCssValue(mark.attrs?.fontSize);
      if (c) styles.push(`color:${c}`);
      if (f) styles.push(`font-family:${f}`);
      if (s) styles.push(`font-size:${s}`);
      return styles.length ? `<span style="${styles.join(';')}">${html}</span>` : html;
    }
    default:
      return html;
  }
}

export function pmToHtml(node: PMNode | undefined): string {
  if (!node) return '';
  const kids = () => (node.content ?? []).map(pmToHtml).join('');
  switch (node.type) {
    case 'doc':
      return kids();
    case 'text': {
      let h = escapeHtml(node.text ?? '');
      for (const m of node.marks ?? []) h = markWrap(h, m);
      return h;
    }
    case 'paragraph':
      return `<p>${kids() || '<br>'}</p>`;
    case 'heading': {
      const lvl = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1)));
      return `<h${lvl}>${kids()}</h${lvl}>`;
    }
    case 'bulletList':
      return `<ul>${kids()}</ul>`;
    case 'orderedList':
      return `<ol>${kids()}</ol>`;
    case 'listItem':
      return `<li>${kids()}</li>`;
    case 'taskList':
      return `<ul class="tasks">${kids()}</ul>`;
    case 'taskItem':
      return `<li><input type="checkbox" disabled${node.attrs?.checked ? ' checked' : ''}> ${kids()}</li>`;
    case 'hardBreak':
      return '<br>';
    case 'blockquote':
      return `<blockquote>${kids()}</blockquote>`;
    case 'codeBlock':
      return `<pre><code>${kids()}</code></pre>`;
    case 'horizontalRule':
      return '<hr>';
    default:
      return kids();
  }
}

export function emptyDoc(): PMNode {
  return { type: 'doc', content: [{ type: 'paragraph' }] };
}
