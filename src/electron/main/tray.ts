import { app, Menu, nativeImage, Tray } from 'electron'

import { assetPath } from './assets'

let tray: Tray | null = null
let problem = false

export interface TrayActions {
  showWindow: () => void
}

const trayIcon = (): Electron.NativeImage => nativeImage.createFromPath(assetPath('tray-icon.ico'))

const problemIcon = (): Electron.NativeImage =>
  nativeImage.createFromPath(assetPath('error-icon.png')).resize({ width: 16, height: 16 })

export function initTray(actions: TrayActions): void {
  const trayContextMenu = Menu.buildFromTemplate([
    {
      label: 'Open',
      click: actions.showWindow
    },
    {
      label: 'Quit',
      click: () => {
        app.quit()
      }
    }
  ])

  tray = new Tray(trayIcon())
  tray.setToolTip('SSHFS-Win Manager')
  tray.setContextMenu(trayContextMenu)
  tray.on('click', actions.showWindow)
}

/**
 * Shows the connection state: the tooltip lists the connections, the icon turns into a warning
 * sign while a connection that should be mounted is not available.
 */
export function updateTrayStatus(isProblem: boolean, tooltip: string): void {
  if (!tray) return

  // Windows limits tray tooltips to 127 characters
  tray.setToolTip(tooltip.length > 127 ? tooltip.substring(0, 124) + '...' : tooltip)

  if (isProblem !== problem) {
    problem = isProblem

    const icon = problem ? problemIcon() : trayIcon()

    tray.setImage(icon.isEmpty() ? trayIcon() : icon)
  }
}
