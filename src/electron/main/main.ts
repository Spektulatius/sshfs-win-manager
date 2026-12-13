import { app, BrowserWindow, dialog, nativeTheme, net, Notification, powerMonitor } from 'electron'
import { join } from 'node:path'

import { Connection } from '../../shared/connection'
import { Settings } from '../../shared/settings'
import { assetPath } from './assets'
import {
  DEFAULT_SETTINGS,
  loadConnections,
  loadSettings,
  onDataChanged,
  readData,
  writeData
} from './config-store'
import { ConnectionManager } from './connection-manager'
import { initIpcHandlers } from './ipc-handlers'
import { migrateFromV1 } from './migration-v1'
import { removeAllIdentityFiles } from './sshfs-process'
import { initTray, updateTrayStatus } from './tray'

const isDev = process.env.npm_lifecycle_event === 'app:dev'

/** Started by Windows at login: stay in the tray */
const startHidden = process.argv.includes('--systray')

/** How often the network state is checked (to connect as soon as the network is available) */
const NETWORK_CHECK_INTERVAL = 5000

// for tests: keep all data (incl. the 1.x data that is imported) in another folder
if (process.env.SSHFS_WIN_MANAGER_APPDATA) {
  app.setPath('appData', process.env.SSHFS_WIN_MANAGER_APPDATA)
}

// own data folder: SSHFS-Win Manager 1.x keeps its data in "sshfs-win-manager" (it is imported)
app.setPath('userData', join(app.getPath('appData'), 'sshfs-win-manager-2'))

let mainWindow: BrowserWindow | null = null
let quitting = false

// loaded once the app is ready (safeStorage is not usable before)
let connections: Connection[] = []
let settings: Settings = DEFAULT_SETTINGS
let preferredMountPoints: Record<string, string> = {}

function sendToWindows(channel: string, ...args: unknown[]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(channel, ...args)
    }
  }
}

function createWindow(show: boolean): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (show) showWindow()
    return
  }

  mainWindow = new BrowserWindow({
    width: 800,
    height: 500,
    show: false,
    frame: false,
    title: 'SSHFS-Win Manager',
    icon: assetPath('app-icon.png'),
    titleBarStyle: 'hidden',
    maximizable: false,
    minimizable: false,
    fullscreen: false,
    titleBarOverlay: process.platform !== 'darwin',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f1f1f' : '#f5f5f5',
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js')
    }
  })

  // closing the window only hides it: the connections keep running in the tray
  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  if (show) {
    mainWindow.once('ready-to-show', () => mainWindow?.show())
  }

  if (isDev) {
    void mainWindow.loadURL('http://localhost:5173')
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  } else {
    void mainWindow.loadFile(join(__dirname, '../../../index.html'))
  }
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow(true)
    return
  }

  mainWindow.show()
  mainWindow.focus()
}

function notify(text: string, isError = false): void {
  if (!Notification.isSupported()) return

  new Notification({
    title: 'SSHFS-Win Manager',
    body: text,
    icon: assetPath(isError ? 'error-icon.png' : 'app-icon.png')
  }).show()
}

function applyLoginItemSettings(): void {
  // only for the installed app (in development it would register the electron binary)
  if (!app.isPackaged) return

  app.setLoginItemSettings({
    openAtLogin: settings.startupWithOS,
    args: ['--systray']
  })
}

function loadPreferredMountPoints(): Record<string, string> {
  try {
    return JSON.parse(readData('mountpoints') || '{}')
  } catch {
    return {}
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.setAppUserModelId('dev.babum.apps.sshfs-win-manager')

  app.on('second-instance', () => showWindow())

  app
    .whenReady()
    .then(() => {
      try {
        migrateFromV1()
      } catch (error) {
        // not fatal: the import is attempted again on the next start
        console.error('import of SSHFS-Win Manager 1.x data failed:', error)
      }

      // leftovers of a crash: nothing is mounted yet
      removeAllIdentityFiles()

      connections = loadConnections()
      settings = loadSettings()
      preferredMountPoints = loadPreferredMountPoints()

      const manager = new ConnectionManager({
        getConnections: () => connections,
        getSettings: () => settings,
        getPreferredMountPoint: (id) => preferredMountPoints[id] ?? null,
        setPreferredMountPoint: (id, mountPoint) => {
          if (preferredMountPoints[id] === mountPoint) return

          preferredMountPoints[id] = mountPoint
          writeData('mountpoints', JSON.stringify(preferredMountPoints, null, 2))
        },
        notify,
        onStateChange: (states, summary) => {
          sendToWindows('connection-states', states)
          updateTrayStatus(summary.problem, summary.tooltip)
        },
        requestPassword: () => showWindow()
      })

      // the renderer saves the stores; keep the main process copies up to date
      onDataChanged((name) => {
        if (name === 'connections') {
          connections = loadConnections()
          manager.onConnectionsChanged()
        }

        if (name === 'settings') {
          const startupWithOS = settings.startupWithOS

          settings = loadSettings()

          if (settings.startupWithOS !== startupWithOS) {
            applyLoginItemSettings()
          }
        }
      })

      initIpcHandlers(manager)

      initTray({ showWindow })

      createWindow(!startHidden)

      applyLoginItemSettings()

      // connect as soon as the network is available (e.g. computer started without network)
      let online = net.isOnline()

      setInterval(() => {
        const nowOnline = net.isOnline()

        if (nowOnline && !online) {
          manager.onNetworkAvailable()
        }

        online = nowOnline
      }, NETWORK_CHECK_INTERVAL)

      powerMonitor.on('resume', () => manager.onResume())

      // unmount everything before quitting (the sshfs processes would survive the app otherwise)
      app.on('before-quit', (event) => {
        if (quitting) return

        event.preventDefault()
        quitting = true

        manager
          .shutdown()
          .catch((error) => console.error('shutdown failed:', error))
          .finally(() => {
            removeAllIdentityFiles()
            app.quit()
          })
      })

      manager.connectOnStartup()
    })
    .catch((error) => {
      // never keep running half started (it would hold the single instance lock)
      console.error('startup failed:', error)
      dialog.showErrorBox('SSHFS-Win Manager', `Startup failed:\n${error?.stack ?? error}`)
      app.exit(1)
    })

  // a tray app: keep running without windows
  app.on('window-all-closed', () => {})

  app.on('activate', () => showWindow())
}
