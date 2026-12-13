import { contextBridge, ipcRenderer } from 'electron'

import type { ConnectionState } from '../../shared/connection'
import type { ThemeSource } from '../../shared/settings'

export interface ElectronAPI {
  os: NodeJS.Platform
  user: string

  dialog: (options: Electron.OpenDialogOptions) => Promise<Electron.OpenDialogReturnValue>
  storeData: (path: string, data: string) => Promise<void>
  loadData: (path: string) => Promise<string>
  storeSafeData: (path: string, data: string) => Promise<void>
  loadSafeData: (path: string) => Promise<string>
  updateNativeTheme: (theme: ThemeSource) => Promise<void>

  /** Connects (password only for 'request-password' connections) */
  connect: (connectionId: string, password?: string) => Promise<void>
  cancelPasswordRequest: (connectionId: string) => Promise<void>
  disconnect: (connectionId: string) => Promise<void>
  getConnectionStates: () => Promise<ConnectionState[]>
  /** Subscribes to connection state changes; returns a function to unsubscribe */
  onConnectionStates: (callback: (states: ConnectionState[]) => void) => () => void
  /** Opens a mounted drive in the Explorer */
  openPath: (path: string) => Promise<void>
}

contextBridge.exposeInMainWorld('electronAPI', {
  os: process.platform,
  user: process.env.USER ?? process.env.USERNAME ?? '',

  dialog: (options: Electron.OpenDialogOptions) => ipcRenderer.invoke('dialog', options),

  storeData: (name: string, data: string) => ipcRenderer.invoke('storeData', name, data),

  loadData: (name: string) => ipcRenderer.invoke('loadData', name),

  storeSafeData: (name: string, data: string) => ipcRenderer.invoke('storeSafeData', name, data),

  loadSafeData: (name: string) => ipcRenderer.invoke('loadSafeData', name),

  updateNativeTheme: (theme: ThemeSource) => ipcRenderer.invoke('updateNativeTheme', theme),

  connect: (connectionId: string, password?: string) =>
    ipcRenderer.invoke('connect', connectionId, password),

  cancelPasswordRequest: (connectionId: string) =>
    ipcRenderer.invoke('cancelPasswordRequest', connectionId),

  disconnect: (connectionId: string) => ipcRenderer.invoke('disconnect', connectionId),

  getConnectionStates: () => ipcRenderer.invoke('getConnectionStates'),

  onConnectionStates: (callback: (states: ConnectionState[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, states: ConnectionState[]): void =>
      callback(states)

    ipcRenderer.on('connection-states', listener)

    return () => {
      ipcRenderer.removeListener('connection-states', listener)
    }
  },

  openPath: (path: string) => ipcRenderer.invoke('openPath', path)
} satisfies ElectronAPI)
