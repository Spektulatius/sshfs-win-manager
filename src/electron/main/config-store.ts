import { app, safeStorage } from 'electron'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync
} from 'node:fs'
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

/** data: the content that was written (plain text, also for encrypted stores) */
type ChangeListener = (name: string, data: string) => void

const listeners: ChangeListener[] = []

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Windows: virus scanners, the indexer or sync tools briefly lock files */
function isSharingError(error: unknown): boolean {
  return ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException)?.code ?? '')
}

/**
 * Writes via a flushed temporary file, so a crash or power loss never leaves a truncated file.
 * The previous version is kept as <file>.bak (used when the file itself cannot be read).
 */
function writeFileAtomic(filePath: string, data: string | Buffer): void {
  const tmpPath = `${filePath}.tmp`
  const fd = openSync(tmpPath, 'w')

  try {
    writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf-8') : data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }

  for (let attempt = 1; ; attempt++) {
    try {
      if (existsSync(filePath)) {
        copyFileSync(filePath, `${filePath}.bak`)
      }

      renameSync(tmpPath, filePath)
      return
    } catch (error) {
      if (attempt >= 10 || !isSharingError(error)) {
        rmSync(tmpPath, { force: true })
        throw error
      }

      sleepSync(50 * attempt)
    }
  }
}

/** Reads a file, falling back to its backup if the file is missing, empty or unusable */
function readWithBackup<T>(filePath: string, decode: (data: Buffer) => T): T | null {
  let firstError: unknown = null

  for (const path of [filePath, `${filePath}.bak`]) {
    if (!existsSync(path)) continue

    try {
      const data = readFileSync(path)

      if (data.length === 0 || data.every((byte) => byte === 0)) {
        throw new Error(`${path} is empty`)
      }

      return decode(data)
    } catch (error) {
      console.error(`could not read ${path}:`, error)
      firstError ??= error
    }
  }

  if (firstError) throw firstError

  return null
}

function decodeJson(data: Buffer): string {
  const text = data.toString('utf-8')

  JSON.parse(text) // only use valid data

  return text
}

function decodeSafe(data: Buffer): string {
  const text = safeStorage.decryptString(data)

  JSON.parse(text)

  return text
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

  return readWithBackup(join(dataDir(), `${name}.json`), decodeJson) ?? ''
}

export function writeData(name: string, data: string): void {
  assertValidName(name)

  writeFileAtomic(join(dataDir(), `${name}.json`), data)

  listeners.forEach((listener) => listener(name, data))
}

/** Reads data encrypted with the OS key store (DPAPI on Windows) */
export function readSafeData(name: string): string {
  assertValidName(name)

  return readWithBackup(join(dataDir(), `${name}.dat`), decodeSafe) ?? ''
}

export function writeSafeData(name: string, data: string): void {
  assertValidName(name)

  writeFileAtomic(join(dataDir(), `${name}.dat`), safeStorage.encryptString(data))

  listeners.forEach((listener) => listener(name, data))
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

/** Parses the connections store; null if the data is unusable */
export function parseConnections(data: string): Connection[] | null {
  if (data === '') return []

  const connections = parse<{ connections?: Connection[] }>(data)?.connections

  return Array.isArray(connections) ? connections : null
}

/**
 * Loads the connections at startup. If they cannot be decrypted (e.g. after a Windows password
 * reset by an administrator or a profile moved to another PC), the files are moved aside, so the
 * user can enter the connections again (and they get saved) while the old data is kept.
 */
export function loadConnections(): { connections: Connection[]; unreadableBackup: string | null } {
  try {
    return {
      connections: parseConnections(readSafeData('connections')) ?? [],
      unreadableBackup: null
    }
  } catch (error) {
    console.error('could not decrypt connections:', error)

    const filePath = join(dataDir(), 'connections.dat')
    const backup = `${filePath}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`

    try {
      if (existsSync(filePath)) renameSync(filePath, backup)
      if (existsSync(`${filePath}.bak`)) renameSync(`${filePath}.bak`, `${backup}.bak`)
    } catch (renameError) {
      console.error('could not move the unreadable connections aside:', renameError)
    }

    return { connections: [], unreadableBackup: backup }
  }
}

/**
 * Loads the settings (from data, if given, otherwise from the file). Returns null if they exist
 * but cannot be read, so the caller can keep its current settings.
 */
export function loadSettings(data?: string): Settings | null {
  try {
    const text = data ?? readData('settings')

    if (text === '') return { ...DEFAULT_SETTINGS }

    const stored = parse<{ settings?: Partial<Settings> }>(text)

    if (!stored) return null

    return { ...DEFAULT_SETTINGS, ...(stored.settings ?? {}) }
  } catch (error) {
    console.error('could not load settings:', error)
    return null
  }
}
