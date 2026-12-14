import { app } from 'electron'
import { ChildProcessWithoutNullStreams, exec, execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect as netConnect } from 'node:net'
import { dirname, join } from 'node:path'

import { Connection } from '../../shared/connection'
import { Settings } from '../../shared/settings'

const DRIVE_LETTERS = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('')

/** sshfs connect timeout in seconds (passed as -oConnectTimeout) */
export const SSH_CONNECT_TIMEOUT = 10

/** Result of a mount health probe */
export type ProbeResult = 'ok' | 'failed' | 'unknown'

/** Errors that cannot be fixed by retrying (wrong credentials, missing binary, ...) */
export class FatalError extends Error {
  readonly fatal = true
}

export function isFatal(error: unknown): boolean {
  return (error as { fatal?: boolean } | null)?.fatal === true
}

/** The server rejected the credentials (may be temporary, e.g. while the server is starting) */
export class AuthError extends FatalError {
  readonly auth = true
}

export function isAuthError(error: unknown): boolean {
  return (error as { auth?: boolean } | null)?.auth === true
}

export interface SpawnOptions {
  /** PIDs of sshfs processes owned by the manager: never killed as orphans */
  getExcludedPids: () => number[]
  /** Checked right before spawning */
  isAborted: () => boolean
  /** Called right after the process was spawned */
  onSpawn: (child: ChildProcessWithoutNullStreams, mountPoint: string) => void
}

/** Drive letters chosen by attempts that are still connecting (prevents concurrent picks) */
const reservedLetters = new Set<string>()

function normalizeDriveLetter(mountPoint: string | null | undefined): string | null {
  return mountPoint ? mountPoint.substring(0, 1).toUpperCase() + ':' : null
}

function log(conn: Connection, ...args: unknown[]): void {
  console.log(`{${conn.id}}`, ...args)
}

/** Default sshfs options for Windows (same as SSHFS-Win Manager 1.x) */
const DEFAULT_OPTIONS = [
  '-oidmap=user',
  '-ouid=-1',
  '-ogid=-1',
  '-oumask=000',
  '-ocreate_umask=000',
  '-omax_readahead=1GB',
  '-oallow_other',
  '-olarge_read',
  '-okernel_cache',
  '-ofollow_symlinks'
]

/**
 * Builds the sshfs command line. User defined options override default options of the same name.
 */
export function buildArgs(
  conn: Connection,
  mountPoint: string,
  identityFile: string | null
): string[] {
  let args = [
    `${conn.username}@${conn.host}:${conn.remotePath || '/'}`,
    mountPoint,
    `-p${parseInt(conn.port) || 22}`,
    // commas would split the -o option list
    `-ovolname=${
      (conn.name || conn.host)
        .replace(/[,=\\]/g, ' ')
        .trim()
        .substring(0, 32) || conn.host
    }`,
    '-odebug',
    '-ologlevel=debug1',
    '-oStrictHostKeyChecking=no',
    '-oUserKnownHostsFile=/dev/null',
    // fail fast when the server is unreachable (e.g. no network yet at boot) so the manager can
    // retry, and detect dead connections instead of hanging forever
    `-oConnectTimeout=${SSH_CONNECT_TIMEOUT}`,
    '-oServerAliveInterval=15',
    '-oServerAliveCountMax=3',
    ...(conn.replaceDefaultOptions ? [] : DEFAULT_OPTIONS)
  ]

  for (const option of conn.options ?? []) {
    const key = option.key.trim().replace(/^-o/, '')

    if (key === '') continue

    args = args.filter((a) => a !== `-o${key}` && !a.startsWith(`-o${key}=`))
    args.push(option.value !== '' ? `-o${key}=${option.value}` : `-o${key}`)
  }

  if (conn.reconnect && !args.some((a) => /^-oreconnect(=|$)/.test(a))) {
    args.push('-oreconnect')
  }

  switch (conn.authMethod) {
    case 'password':
    case 'request-password':
      args.push('-oPreferredAuthentications=password', '-opassword_stdin')
      break

    case 'key':
    case 'key-file':
      args.push(
        '-oPreferredAuthentications=publickey',
        `-oIdentityFile="${(identityFile ?? '').replace(/\\/g, '/')}"`
      )
      break

    case 'agent':
      // default ssh behaviour (keys from the user's ssh folder)
      break
  }

  return args
}

function keysDir(): string {
  return join(app.getPath('userData'), 'keys')
}

function identityFilePath(connectionId: string): string {
  return join(keysDir(), `${connectionId.replace(/[^a-z0-9-]/gi, '')}.key`)
}

/**
 * Writes a pasted private key to a temporary file for sshfs. It only exists while the connection
 * is mounted (sshfs re-reads it on reconnect) and is removed afterwards.
 */
function writeIdentityFile(conn: Connection): string {
  mkdirSync(keysDir(), { recursive: true })

  const filePath = identityFilePath(conn.id)
  const key = (conn.key ?? '').replace(/\r\n/g, '\n').trim() + '\n'

  writeFileSync(filePath, key, { encoding: 'utf-8', mode: 0o600 })

  return filePath
}

export function removeIdentityFile(connectionId: string): void {
  try {
    rmSync(identityFilePath(connectionId), { force: true, maxRetries: 3, retryDelay: 100 })
  } catch (error) {
    console.error('removing the temporary key file failed:', error)
  }
}

/** Removes all temporary key files (at startup nothing is mounted) */
export function removeAllIdentityFiles(): void {
  try {
    rmSync(keysDir(), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (error) {
    // never fatal: leftovers are removed on the next start
    console.error('removing temporary key files failed:', error)
  }
}

function runPowerShell(script: string, timeout = 20000): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false

    // own timer: execFile reports its timeout only once the child has exited, which can take
    // very long if PowerShell got stuck on a hung network drive
    const timer = setTimeout(() => finish(() => reject(new Error('PowerShell timed out'))), timeout)

    function finish(fn: () => void): void {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        fn()
      }
    }

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: timeout + 5000 },
      (err, stdout) => {
        if (err) {
          finish(() => reject(err))
        } else {
          finish(() => resolve(stdout.toString()))
        }
      }
    )
  })
}

/**
 * Returns the upper case drive letters (without colon) currently in use, including remembered
 * (persistent) network drive mappings that are not connected right now.
 */
export async function getUsedDriveLetters(): Promise<string[]> {
  // cmdlets only (works with PowerShell 2.0 and in ConstrainedLanguage mode)
  const script =
    "$ErrorActionPreference = 'Stop'; " +
    '$l = @(Get-PSDrive -PSProvider FileSystem | ForEach-Object { $_.Name }); ' +
    '$l += @(Get-ChildItem HKCU:\\Network -ErrorAction SilentlyContinue | ForEach-Object { $_.PSChildName }); ' +
    '$l | ForEach-Object { $_.ToUpper() } | Sort-Object -Unique'

  try {
    const stdout = await runPowerShell(script)

    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim().toUpperCase())
      .filter((l) => /^[A-Z]$/.test(l))
  } catch (error) {
    // no synchronous fallback (a stat on a hung drive would block the main process); if the
    // letter is taken after all, sshfs reports "mount point in use" and the attempt is retried
    console.log('could not query drive letters via PowerShell:', (error as Error).message)

    return []
  }
}

interface SshfsProcessInfo {
  pid: number
  /** Whether the process that started it (e.g. a manager instance) is still running */
  parentAlive: boolean
  commandLine: string
}

/** Returns all running sshfs.exe processes */
export async function getSshfsProcesses(): Promise<SshfsProcessInfo[]> {
  // the parent counts as alive only if it started before the sshfs process (Windows reuses PIDs)
  const script =
    "$ErrorActionPreference = 'Stop'; " +
    '$started = @{}; ' +
    'Get-WmiObject Win32_Process | ForEach-Object { $started[[int]$_.ProcessId] = $_.CreationDate }; ' +
    'Get-WmiObject Win32_Process -Filter "Name=\'sshfs.exe\'" | ' +
    'Sort-Object CreationDate | ' +
    'ForEach-Object { ' +
    '$parentStarted = $started[[int]$_.ParentProcessId]; ' +
    '$alive = [int]($parentStarted -ne $null -and $parentStarted -le $_.CreationDate); ' +
    '[string]$_.ProcessId + [char]9 + $alive + [char]9 + $_.CommandLine }'

  const stdout = await runPowerShell(script)

  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [pid, alive, ...rest] = line.split('\t')

      return { pid: parseInt(pid), parentAlive: alive !== '0', commandLine: rest.join('\t') }
    })
    .filter((p) => !isNaN(p.pid))
}

/** Splits a Windows command line like argv parsing does (quoted arguments stay together) */
export function splitCommandLine(commandLine: string): string[] {
  return (commandLine.match(/(?:[^\s"]+|"(?:\\.|[^"\\])*"?)+/g) ?? []).map((t) =>
    t.replace(/"((?:\\.|[^"\\])*)"?/g, '$1').replace(/\\(["\\])/g, '$1')
  )
}

/**
 * Kills orphaned sshfs processes (left over from a crashed manager: the process that started them
 * is gone) that still occupy the wanted drive letter for this very connection.
 */
async function killStaleProcesses(
  conn: Connection,
  mountPoint: string,
  getExcludedPids: () => number[]
): Promise<void> {
  let processes: SshfsProcessInfo[] = []

  try {
    processes = await getSshfsProcesses()
  } catch (error) {
    log(conn, 'could not list sshfs processes:', (error as Error).message)
    return
  }

  const remote = `${conn.username}@${conn.host}:${conn.remotePath || '/'}`

  // evaluated after the (slow) query so processes spawned meanwhile are excluded as well
  const excluded = getExcludedPids()

  const stale = processes.filter((p) => {
    if (excluded.includes(p.pid)) return false

    // still owned by a running program (e.g. another manager instance): not an orphan
    if (p.parentAlive) return false

    const tokens = splitCommandLine(p.commandLine)

    return tokens.includes(remote) && tokens.some((t) => t.toUpperCase() === mountPoint)
  })

  for (const p of stale) {
    log(conn, `killing orphaned sshfs process ${p.pid} occupying ${mountPoint}`)

    await terminate(p.pid)
  }
}

/**
 * Determines (and reserves) the drive letter to mount on. Refuses letters that are taken,
 * including remembered network drives, unless a fallback letter is allowed.
 */
async function resolveMountPoint(
  conn: Connection,
  preferredMountPoint: string | null,
  getExcludedPids: () => number[]
): Promise<string> {
  const wanted = conn.automaticMountPoint
    ? normalizeDriveLetter(preferredMountPoint)
    : normalizeDriveLetter(conn.mountPoint)

  if (!conn.automaticMountPoint && !wanted) {
    throw new FatalError('No drive letter configured')
  }

  if (wanted) {
    await killStaleProcesses(conn, wanted, getExcludedPids)
  }

  const used = await getUsedDriveLetters()

  // from here on everything is synchronous, so checking and reserving a letter is atomic
  const available = DRIVE_LETTERS.filter(
    (l) => !used.includes(l) && !reservedLetters.has(l + ':')
  ).map((l) => l + ':')

  if (wanted && available.includes(wanted)) {
    reservedLetters.add(wanted)
    return wanted
  }

  if (!conn.automaticMountPoint && !conn.fallbackMountPoint) {
    throw new Error(
      `Drive letter ${wanted} is already in use (by another drive or a remembered network drive; ` +
        `remove it e.g. with "net use ${wanted} /delete" or choose another letter)`
    )
  }

  if (available.length === 0) {
    throw new Error('No free drive letter available')
  }

  if (!conn.automaticMountPoint) {
    log(conn, `drive letter ${wanted} is in use, falling back to ${available[0]}`)
  }

  reservedLetters.add(available[0])

  return available[0]
}

/**
 * Spawns sshfs for the connection. Resolves with the child process once sshfs reports the
 * service as started.
 */
export function spawnSshfs(
  conn: Connection,
  settings: Settings,
  password: string | null,
  preferredMountPoint: string | null,
  options: SpawnOptions
): Promise<ChildProcessWithoutNullStreams> {
  return new Promise((resolve, reject) => {
    let reservedMountPoint: string | null = null

    const release = (): void => {
      if (reservedMountPoint) {
        reservedLetters.delete(reservedMountPoint)
        reservedMountPoint = null
      }
    }

    const resolveAndRelease = (child: ChildProcessWithoutNullStreams): void => {
      release()
      resolve(child)
    }

    const rejectAndRelease = (error: Error): void => {
      release()

      if (conn.authMethod === 'key') {
        removeIdentityFile(conn.id)
      }

      reject(error)
    }

    const run = async (): Promise<void> => {
      let sshfsBin = settings.sshfsBin || ''

      if (sshfsBin.endsWith('sshfs-win.exe')) {
        sshfsBin = sshfsBin.replace(/sshfs-win\.exe$/, 'sshfs.exe')
      }

      if (!existsSync(sshfsBin)) {
        throw new FatalError(`SSHFS binary not found at "${sshfsBin}". Check your settings`)
      }

      if (!conn.host?.trim() || !conn.username?.trim()) {
        throw new FatalError('Host and username are required')
      }

      if (conn.authMethod === 'key' && !conn.key?.trim()) {
        throw new FatalError('No private key configured')
      }

      if ((conn.authMethod === 'key' || conn.authMethod === 'key-file') && conn.keyPassphrase) {
        throw new FatalError(
          'Private keys protected by a passphrase are not supported by sshfs-win'
        )
      }

      if (conn.authMethod === 'key-file' && !existsSync(conn.keyFile)) {
        throw new FatalError(`Private key not found: ${conn.keyFile}`)
      }

      const identityFile =
        conn.authMethod === 'key'
          ? writeIdentityFile(conn)
          : conn.authMethod === 'key-file'
            ? conn.keyFile
            : null

      const mountPoint = await resolveMountPoint(conn, preferredMountPoint, options.getExcludedPids)

      reservedMountPoint = mountPoint

      if (options.isAborted()) {
        throw new FatalError('Application is shutting down')
      }

      const args = buildArgs(conn, mountPoint, identityFile)

      console.log('-'.repeat(80))
      console.log('date:', new Date().toISOString())
      log(conn, `(${conn.name})`, 'auth:', conn.authMethod)
      console.log('cmd:', `"${sshfsBin}" ${args.join(' ')}`)

      const child = spawn(sshfsBin, args, {
        env: { PATH: dirname(sshfsBin) },
        windowsHide: true
      })

      child.on('error', (error) => {
        log(conn, 'spawn error:', error.message)
        rejectAndRelease(error)
      })

      options.onSpawn(child, mountPoint)

      if (conn.authMethod === 'password' || conn.authMethod === 'request-password') {
        child.stdin.on('error', () => {})
        child.stdin.write((password ?? '') + '\n')
      }

      // after mounting, the debug output (one line per file operation) is no longer logged
      let mounted = false

      child.stdout.on('data', (data) => {
        if (!mounted) log(conn, 'stdout:', data.toString())
      })

      let debugOutput = ''
      let lastDebugMessage = ''

      child.stderr.on('data', (data) => {
        const raw = data.toString()
        const text = raw.trim()

        if (!mounted) log(conn, 'stderr:', text)

        // untrimmed: the start message may be split across two chunks
        debugOutput = (debugOutput + raw).slice(-512)

        if (text) lastDebugMessage = text

        if (!mounted && debugOutput.includes('service sshfs has been started')) {
          mounted = true
          resolveAndRelease(child)
        }
      })

      child.on('close', (exitCode) => {
        log(conn, 'exit:', exitCode)

        // the temporary key file is only needed while sshfs runs
        if (conn.authMethod === 'key') {
          removeIdentityFile(conn.id)
        }

        if (debugOutput.includes('no such identity')) {
          rejectAndRelease(new FatalError(`Private key not found: ${identityFile}`))
        }

        if (debugOutput.includes('mount point in use')) {
          rejectAndRelease(new Error(`Drive letter ${mountPoint} is already in use`))
        }

        if (debugOutput.includes('Permission denied')) {
          rejectAndRelease(
            new AuthError(
              conn.authMethod === 'password' || conn.authMethod === 'request-password'
                ? 'Invalid user name or password'
                : 'Invalid user name or key'
            )
          )
        }

        rejectAndRelease(new Error(lastDebugMessage || `sshfs exited with code ${exitCode}`))
      })
    }

    run().catch((error: Error) => rejectAndRelease(error))
  })
}

export function terminate(pid: number): Promise<void> {
  return new Promise((resolve) => {
    exec(`taskkill /PID ${pid} /T /F`, { windowsHide: true }, () => resolve())
  })
}

export function isRunning(pid: number | null | undefined): boolean {
  if (!pid) return false

  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Checks whether the mounted drive answers by listing its root directory in a separate process
 * (a hung network drive would otherwise block this process).
 */
export function probeMount(mountPoint: string, timeout: number): Promise<ProbeResult> {
  const path = normalizeDriveLetter(mountPoint) + '\\'
  const script =
    `try { $null = Get-ChildItem -LiteralPath '${path}' -Force -ErrorAction Stop | Select-Object -First 1; exit 0 } ` +
    'catch [System.UnauthorizedAccessException] { exit 0 } ' +
    'catch { exit 1 }'

  return new Promise((resolve) => {
    let settled = false

    const finish = (result: ProbeResult): void => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
    }

    // own timer: a process stuck in I/O on a hung WinFsp volume may not exit for minutes
    const timer = setTimeout(() => finish('failed'), timeout)

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: timeout + 5000 },
      (err) => {
        if (!err) {
          finish('ok')
        } else if (err.killed || err.code === 1) {
          finish('failed')
        } else {
          // the probe itself could not run (e.g. PowerShell blocked by policy)
          finish('unknown')
        }
      }
    )
  })
}

/** Checks whether a TCP connection to the server can be established */
export function isHostReachable(
  host: string,
  port: string | number,
  timeout = 5000
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port: parseInt(String(port)) || 22 })

    const done = (result: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(result)
    }

    socket.setTimeout(timeout)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}
