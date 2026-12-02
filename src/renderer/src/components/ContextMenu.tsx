import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';

export interface MenuItem {
  label?: string;
  onClick?: () => void;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  separator?: boolean;
  submenu?: MenuItem[];
  color?: string;
}

const useMenu = create<{ x: number; y: number; items: MenuItem[] } | { items: null }>(() => ({ items: null }));

export function showMenu(e: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void }, items: MenuItem[]) {
  e.preventDefault?.();
  e.stopPropagation?.();
  useMenu.setState({ x: e.clientX, y: e.clientY, items });
}

export function closeMenu() {
  useMenu.setState({ items: null });
}

function MenuList({ items, x, y }: { items: MenuItem[]; x: number; y: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [sub, setSub] = useState<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ x: Math.min(x, window.innerWidth - r.width - 4), y: Math.min(y, window.innerHeight - r.height - 4) });
  }, [x, y]);
  return (
    <div className="ctx-menu" ref={ref} style={{ left: pos.x, top: pos.y }} role="menu" onMouseDown={(e) => e.stopPropagation()}>
      {items.map((it, i) =>
        it.separator ? (
          <div key={i} className="ctx-sep" />
        ) : (
          <div
            key={i}
            role="menuitem"
            className={`ctx-item${it.disabled ? ' disabled' : ''}${it.danger ? ' danger' : ''}`}
            onMouseEnter={() => setSub(it.submenu ? i : null)}
            onClick={() => {
              if (it.disabled || it.submenu) return;
              closeMenu();
              it.onClick?.();
            }}
          >
            <span className="ctx-check">{it.checked ? '✓' : it.color ? <span className="swatch" style={{ background: it.color }} /> : ''}</span>
            <span className="ctx-label">{it.label}</span>
            {it.submenu && <span className="ctx-arrow">›</span>}
            {it.submenu && sub === i && <SubMenu items={it.submenu} parent={ref} index={i} />}
          </div>
        ),
      )}
    </div>
  );
}

function SubMenu({ items, parent, index }: { items: MenuItem[]; parent: React.RefObject<HTMLDivElement | null>; index: number }) {
  const r = parent.current?.getBoundingClientRect();
  const row = parent.current?.children[index]?.getBoundingClientRect();
  if (!r || !row) return null;
  return <MenuList items={items} x={r.right - 2} y={row.top - 4} />;
}

export function ContextMenuHost() {
  const m = useMenu();
  useEffect(() => {
    if (!m.items) return;
    const close = () => closeMenu();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && closeMenu();
    window.addEventListener('mousedown', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', key);
    };
  }, [m.items]);
  if (!m.items || !('x' in m)) return null;
  return <MenuList items={m.items} x={m.x} y={m.y} />;
}
