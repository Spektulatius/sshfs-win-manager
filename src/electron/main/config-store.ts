import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Connection } from '../../shared/connection'
import { Settings } from '../../shared/settings'

export const DEFAULT_SSHFS_BIN =
  process.platform === 'win32'
    ? 'C:\\Program Files\\SSHFS-Win\\bin\\sshfs.exe'
    : '/usr/local/bin/sshfs'

export const DEFAULT_SETTINGS: Settings = {
  sshfsBin: DEFAULT_SSHFS_BIN,
  startupWithOS: false,
  processStatusCheckInterval: 5,
  theme: 'system',
  healthCheck: true
}

type ChangeListener = (name: string) => void

const listeners: ChangeListener[] = []

/** Writes via a temporary file, so a crash or power loss never leaves a truncated file */
function writeFileAtomic(filePath: string, data: string | Buffer): void {
  const tmpPath = `${filePath}.tmp`

  writeFileSync(tmpPath, data)
  renameSync(tmpPath, filePath)
}

function assertValidName(name: string): void {
  // names come from the renderer: never allow paths
  if (!/^[a-z0-9_-]+$/i.test(name)) {
    throw new Error(`Invalid storage name: ${name}`)
  }
}

/** Directory holding the persisted stores (inside the user data folder, never the app folder) */
export function dataDir(): string {
  const dir = join(app.getPath('userData'), 'data')

  mkdirSync(dir, { recursive: true })

  return dir
}

export function dataFileExists(name: string, safe = false): boolean {
  assertValidName(name)

  return existsSync(join(dataDir(), `${name}.${safe ? 'dat' : 'json'}`))
}

export function readData(name: string): string {
  assertValidName(name)

  const filePath = join(dataDir(), `${name}.json`)

  return existsSync(filePath) ? readFileSync(filePath, 'utf-8') : ''
}

export function writeData(name: string, data: string): void {
  assertValidName(name)

  writeFileAtomic(join(dataDir(), `${name}.json`), data)

  listeners.forEach((listener) => listener(name))
}

/** Reads data encrypted with the OS key store (DPAPI on Windows) */
export function readSafeData(name: string): string {
  assertValidName(name)

  const filePath = join(dataDir(), `${name}.dat`)

  if (!existsSync(filePath)) return ''

  return safeStorage.decryptString(readFileSync(filePath))
}

export function writeSafeData(name: string, data: string): void {
  assertValidName(name)

  writeFileAtomic(join(dataDir(), `${name}.dat`), safeStorage.encryptString(data))

  listeners.forEach((listener) => listener(name))
}

export function onDataChanged(listener: ChangeListener): void {
  listeners.push(listener)
}

function parse<T>(data: string): T | null {
  if (data === '') return null

  try {
    return JSON.parse(data) as T
  } catch (error) {
    console.error('could not parse stored data:', error)
    return null
  }
}

export function loadConnections(): Connection[] {
  let data = ''

  try {
    data = readSafeData('connections')
  } catch (error) {
    console.error('could not decrypt connections:', error)
  }

  return parse<{ connections?: Connection[] }>(data)?.connections ?? []
}

export function loadSettings(): Settings {
  const stored = parse<{ settings?: Partial<Settings> }>(readData('settings'))?.settings ?? {}

  return { ...DEFAULT_SETTINGS, ...stored }
}
