import { contextBridge, ipcRenderer } from 'electron';
import type { TMenuAction } from '../shared/types';

const bridge = {
  invoke: (method: string, args: unknown[]) => ipcRenderer.invoke('api', method, args),
  onMenu: (listener: (action: TMenuAction) => void) => {
    const handler = (_event: unknown, action: TMenuAction) => listener(action);
    ipcRenderer.on('menu', handler);
    return () => void ipcRenderer.off('menu', handler);
  },
};

export type TBridge = typeof bridge;

contextBridge.exposeInMainWorld('bridge', bridge);
