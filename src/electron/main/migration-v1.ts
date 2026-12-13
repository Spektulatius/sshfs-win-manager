import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Connection } from '../../shared/connection'
import { Settings } from '../../shared/settings'
import { DEFAULT_SETTINGS, dataFileExists, writeData, writeSafeData } from './config-store'

interface V1Connection {
  uuid?: string
  name?: string
  host?: string
  port?: number | string
  user?: string
  folder?: string
  authType?: 'password' | 'password-ask' | 'key-file' | 'key-input'
  password?: string
  key?: string
  keyFile?: string
  mountPoint?: string
  /** last drive letter used by an 'auto' connection */
  preferredMountPoint?: string | null
  advanced?: {
    connectOnStartup?: boolean
    reconnect?: boolean
    fallbackMountPoint?: boolean
    customCmdlOptionsEnabled?: boolean
    customCmdlOptions?: { name: string; value?: string }[]
  }
}

interface V1Settings {
  sshfsBinary?: string
  startupWithOS?: boolean
  healthCheck?: boolean
}

const AUTH_METHODS: Record<string, Connection['authMethod']> = {
  password: 'password',
  'password-ask': 'request-password',
  'key-file': 'key-file',
  'key-input': 'key'
}

/** Location of the SSHFS-Win Manager 1.x data (vuex-electron / electron-store) */
export function v1DataFile(): string {
  return join(app.getPath('appData'), 'sshfs-win-manager', 'vuex.json')
}

/**
 * Imports connections and settings from SSHFS-Win Manager 1.x on the first start of 2.x.
 * The 1.x data is left untouched.
 */
export function migrateFromV1(): void {
  if (dataFileExists('connections', true) || !existsSync(v1DataFile())) return

  let state: { Data?: { connections?: V1Connection[] }; Settings?: { settings?: V1Settings } }

  try {
    state = JSON.parse(readFileSync(v1DataFile(), 'utf-8')).state ?? {}
  } catch (error) {
    console.error('could not read SSHFS-Win Manager 1.x data:', error)
    return
  }

  const connections: Connection[] = (state.Data?.connections ?? []).map((c) => {
    const advanced = c.advanced ?? {}
    const auto = !c.mountPoint || c.mountPoint === 'auto'

    return {
      id: c.uuid || randomUUID(),
      name: c.name ?? '',
      host: c.host ?? '',
      port: String(c.port ?? 22),
      username: c.user ?? '',
      authMethod: AUTH_METHODS[c.authType ?? 'password'] ?? 'password',
      password: c.password ?? '',
      key: c.key ?? '',
      keyFile: c.keyFile ?? '',
      keyPassphrase: '',
      remotePath: c.folder || '/',
      automaticMountPoint: auto,
      mountPoint: auto ? '' : (c.mountPoint ?? ''),
      connectOnStartup: !!advanced.connectOnStartup,
      reconnect: !!advanced.reconnect,
      fallbackMountPoint: !!advanced.fallbackMountPoint,
      // in 1.x custom params replaced the default sshfs options
      replaceDefaultOptions: !!advanced.customCmdlOptionsEnabled,
      options: advanced.customCmdlOptionsEnabled
        ? (advanced.customCmdlOptions ?? [])
            .filter((o) => o.name)
            .map((o) => ({ id: randomUUID(), key: o.name, value: o.value ?? '' }))
        : [],
      status: 'disconnected'
    }
  })

  // keep the drive letters of 'auto' connections
  if (!dataFileExists('mountpoints')) {
    const preferred: Record<string, string> = {}

    ;(state.Data?.connections ?? []).forEach((c, i) => {
      const letter = /^([a-z]):?$/i.exec(c.preferredMountPoint ?? '')

      if (connections[i].automaticMountPoint && letter) {
        preferred[connections[i].id] = letter[1].toUpperCase() + ':'
      }
    })

    writeData('mountpoints', JSON.stringify(preferred, null, 2))
  }

  if (!dataFileExists('groups')) {
    writeData(
      'groups',
      JSON.stringify(
        { groups: [{ id: 'all', name: 'All', connections: connections.map((c) => c.id) }] },
        null,
        2
      )
    )
  }

  if (!dataFileExists('settings')) {
    const v1 = state.Settings?.settings ?? {}

    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      sshfsBin: v1.sshfsBinary || DEFAULT_SETTINGS.sshfsBin,
      startupWithOS: !!v1.startupWithOS,
      healthCheck: v1.healthCheck !== false
    }

    writeData('settings', JSON.stringify({ settings }, null, 2))
  }

  // written last: its existence marks the import as complete (an interrupted import is redone)
  writeSafeData('connections', JSON.stringify({ connections }))

  console.log(`imported ${connections.length} connection(s) from SSHFS-Win Manager 1.x`)
}
