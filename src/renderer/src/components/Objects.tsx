import { useEffect, useRef, useState } from 'react';
import type { AttachmentObject, ImageObject, InkObject, TableObject } from '../../../shared/types';
import { strokePath } from '../../../shared/ink';
import { patchObject, updateObjects } from '../actions';
import { api, call, errorText } from '../api';
import { toast } from '../store';

// ---------------------------------------------------------------- table

function Cell({ value, editable, onChange, onFocus }: { value: string; editable: boolean; onChange: (v: string) => void; onFocus: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el && el.innerText !== value && document.activeElement !== el) el.innerText = value;
  }, [value]);
  return (
    <div
      ref={ref}
      className="cell"
      contentEditable={editable ? 'plaintext-only' : false}
      suppressContentEditableWarning
      onInput={(e) => onChange((e.currentTarget as HTMLDivElement).innerText)}
      onFocus={onFocus}
      onKeyDown={(e) => {
        if (e.key === 'Tab') {
          e.preventDefault();
          const cells = [...(e.currentTarget.closest('table')?.querySelectorAll<HTMLElement>('.cell') ?? [])];
          const i = cells.indexOf(e.currentTarget);
          cells[e.shiftKey ? i - 1 : i + 1]?.focus();
        }
      }}
    />
  );
}

export function TableView({ obj, editable }: { obj: TableObject; editable: boolean }) {
  const [focus, setFocus] = useState<{ r: number; c: number } | null>(null);
  const update = (fn: (rows: string[][], colWidths: number[]) => { rows: string[][]; colWidths: number[] }) => {
    const r = fn(obj.rows.map((x) => [...x]), [...obj.colWidths]);
    patchObject(obj.id, { rows: r.rows, colWidths: r.colWidths, width: r.colWidths.reduce((a, b) => a + b, 0) } as Partial<TableObject>);
  };
  const cols = obj.colWidths.length;
  const f = focus ?? { r: obj.rows.length - 1, c: cols - 1 };
  const ops = [
    { label: '行↑', title: '上に行を挿入', run: () => update((rows, w) => (rows.splice(f.r, 0, Array(cols).fill('')), { rows, colWidths: w })) },
    { label: '行↓', title: '下に行を挿入', run: () => update((rows, w) => (rows.splice(f.r + 1, 0, Array(cols).fill('')), { rows, colWidths: w })) },
    { label: '列←', title: '左に列を挿入', run: () => update((rows, w) => (rows.forEach((r) => r.splice(f.c, 0, '')), w.splice(f.c, 0, 120), { rows, colWidths: w })) },
    { label: '列→', title: '右に列を挿入', run: () => update((rows, w) => (rows.forEach((r) => r.splice(f.c + 1, 0, '')), w.splice(f.c + 1, 0, 120), { rows, colWidths: w })) },
    {
      label: '行削除',
      title: '行を削除',
      disabled: obj.rows.length <= 1,
      run: () => update((rows, w) => (rows.splice(f.r, 1), setFocus(null), { rows, colWidths: w })),
    },
    {
      label: '列削除',
      title: '列を削除',
      disabled: cols <= 1,
      run: () => update((rows, w) => (rows.forEach((r) => r.splice(f.c, 1)), w.splice(f.c, 1), setFocus(null), { rows, colWidths: w })),
    },
  ];
  return (
    <div className="table-wrap">
      {editable && (
        <div className="table-tools" onMouseDown={(e) => e.preventDefault()}>
          {ops.map((o) => (
            <button key={o.label} title={o.title} aria-label={o.title} disabled={o.disabled} onClick={o.run}>
              {o.label}
            </button>
          ))}
        </div>
      )}
      <table className="table">
        <colgroup>
          {obj.colWidths.map((w, i) => (
            <col key={i} style={{ width: w }} />
          ))}
        </colgroup>
        <tbody>
          {obj.rows.map((row, r) => (
            <tr key={r}>
              {row.map((v, c) => (
                <td key={c}>
                  <Cell
                    value={v}
                    editable={editable}
                    onFocus={() => setFocus({ r, c })}
                    onChange={(nv) =>
                      updateObjects(
                        (objs) => objs.map((o) => (o.id === obj.id && o.type === 'table' ? { ...o, rows: o.rows.map((rr, i) => (i === r ? rr.map((cc, j) => (j === c ? nv : cc)) : rr)) } : o)),
                        `cell:${obj.id}:${r}:${c}`,
                      )
                    }
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- image / attachment

export function assetUrl(nbId: string, assetId: string) {
  return `sn-asset://${nbId}/${assetId}`;
}

export function ImageView({ obj, nbId }: { obj: ImageObject; nbId: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <div className="img-broken">画像を読み込めません（{obj.assetId.slice(0, 8)}…）</div>;
  return <img className="image" src={assetUrl(nbId, obj.assetId)} alt={obj.alt ?? ''} draggable={false} onError={() => setBroken(true)} />;
}

function fileIcon(name: string) {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (['pdf'].includes(ext)) return '📕';
  if (['doc', 'docx', 'odt', 'rtf', 'txt', 'md'].includes(ext)) return '📄';
  if (['xls', 'xlsx', 'csv', 'ods'].includes(ext)) return '📊';
  if (['ppt', 'pptx', 'odp'].includes(ext)) return '📽';
  if (['zip', '7z', 'rar', 'lzh'].includes(ext)) return '🗜';
  if (['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg'].includes(ext)) return '🖼';
  if (['mp3', 'wav', 'm4a', 'mp4', 'mov', 'avi'].includes(ext)) return '🎞';
  return '📎';
}

export function AttachmentView({ obj, nbId }: { obj: AttachmentObject; nbId: string }) {
  const open = () => call(api.assets.openAttachment(nbId, obj.assetId, obj.fileName)).catch((e) => toast('error', errorText(e)));
  const kb = obj.size < 1024 * 1024 ? `${Math.max(1, Math.round(obj.size / 1024))} KB` : `${(obj.size / 1024 / 1024).toFixed(1)} MB`;
  return (
    <div className="attachment" onDoubleClick={open} title="ダブルクリックで開く">
      <span className="att-icon">{fileIcon(obj.fileName)}</span>
      <span className="att-text">
        <span className="att-name">{obj.fileName}</span>
        <span className="att-size">{kb}</span>
      </span>
      <button
        className="att-open"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          void open();
        }}
      >
        開く
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- ink

/** The default (near-black) pen color is drawn in the theme's ink color so it stays visible in dark mode. */
export const DEFAULT_INK = '#1e1e1e';
export function inkFill(color: string) {
  return color.toLowerCase() === DEFAULT_INK ? 'var(--ink-default)' : color;
}

export function InkView({ obj }: { obj: InkObject }) {
  const hl = obj.tool === 'highlighter';
  return (
    <svg className={`ink${hl ? ' highlighter' : ''}`} viewBox={`0 0 ${obj.vbWidth} ${obj.vbHeight}`} preserveAspectRatio="none" width="100%" height="100%">
      <g style={{ fill: inkFill(obj.color) }}>
        {obj.strokes.map((s, i) => (
          <path key={i} d={strokePath(s.points, obj.strokeWidth, hl)} />
        ))}
      </g>
    </svg>
  );
}
