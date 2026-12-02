// Tracks the focused TipTap editor so the toolbar can apply formatting to it.
import { useSyncExternalStore } from 'react';
import type { Editor } from '@tiptap/react';

let active: { editor: Editor; objectId: string } | null = null;
let version = 0;
const listeners = new Set<() => void>();

function emit() {
  version++;
  for (const l of listeners) l();
}

let last: { editor: Editor; objectId: string } | null = null;

/** The most recently focused editor (survives blur, e.g. while a dialog is open). */
export function getLastEditor() {
  return last && !last.editor.isDestroyed ? last : null;
}

export function setActiveEditor(editor: Editor | null, objectId?: string) {
  if (active?.editor) active.editor.off('transaction', emit);
  active = editor && objectId ? { editor, objectId } : null;
  if (active) last = active;
  if (editor) editor.on('transaction', emit);
  emit();
}

export function clearActiveEditor(editor: Editor) {
  if (active?.editor === editor) setActiveEditor(null);
}

export function getActiveEditor() {
  return active;
}

export function useActiveEditor() {
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => version,
  );
  return active;
}
