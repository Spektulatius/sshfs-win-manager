import { BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron'

import { ThemeSource } from '../../shared/settings'
import { readData, readSafeData, writeData, writeSafeData } from './config-store'
import { ConnectionManager } from './connection-manager'

export function initIpcHandlers(manager: ConnectionManager): void {
  ipcMain.handle('dialog', async (event, options: Electron.OpenDialogOptions) => {
    const window = BrowserWindow.fromWebContents(event.sender)

    return window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
  })

  ipcMain.handle('storeData', (event, name: string, data: string) => {
    writeData(name, data)
  })

  ipcMain.handle('loadData', (event, name: string) => {
    return readData(name)
  })

  ipcMain.handle('storeSafeData', (event, name: string, data: string) => {
    writeSafeData(name, data)
  })

  ipcMain.handle('loadSafeData', (event, name: string) => {
    return readSafeData(name)
  })

  ipcMain.handle('updateNativeTheme', (event, theme: ThemeSource) => {
    nativeTheme.themeSource = theme
  })

  ipcMain.handle('connect', (event, connectionId: string, password?: string) => {
    manager.connect(connectionId, { password })
  })

  ipcMain.handle('cancelPasswordRequest', (event, connectionId: string) => {
    manager.cancelPasswordRequest(connectionId)
  })

  ipcMain.handle('disconnect', async (event, connectionId: string) => {
    await manager.disconnect(connectionId)
  })

  ipcMain.handle('getConnectionStates', () => {
    return manager.getStates()
  })

  ipcMain.handle('openPath', async (event, path: string) => {
    // only drive roots (the mounted drives) may be opened
    if (!/^[A-Z]:\\?$/i.test(path)) return

    await shell.openPath(path.substring(0, 2) + '\\')
  })
}
