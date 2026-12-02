// Preload: exposes ONLY the typed ShareNote API. ipcRenderer itself, Node.js
// modules and arbitrary channels are never exposed to the renderer.
import { contextBridge, ipcRenderer } from 'electron';
import { API_SHAPE, EVENT_CHANNELS, type EventChannel } from '../shared/api';

const api: Record<string, unknown> = {};
for (const [ns, methods] of Object.entries(API_SHAPE)) {
  const obj: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const m of methods) {
    const channel = `${ns}:${m}`;
    obj[m] = (...args: unknown[]) => ipcRenderer.invoke(channel, ...args);
  }
  api[ns] = Object.freeze(obj);
}

api.events = Object.freeze({
  on(channel: EventChannel, cb: (payload: unknown) => void) {
    if (!(EVENT_CHANNELS as readonly string[]).includes(channel)) throw new Error(`unknown event channel: ${channel}`);
    const listener = (_e: unknown, payload: unknown) => cb(payload);
    ipcRenderer.on(`evt:${channel}`, listener);
    return () => ipcRenderer.removeListener(`evt:${channel}`, listener);
  },
});

contextBridge.exposeInMainWorld('shareNote', Object.freeze(api));
