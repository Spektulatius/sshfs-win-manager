import { exec, execFile, spawn } from 'child_process'
import net from 'net'

import { dirname } from 'path'
import { existsSync as fileExistsSync } from 'fs'

const DRIVE_LETTERS = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('')

// sshfs connect timeout in seconds (see -oConnectTimeout below)
export const SSH_CONNECT_TIMEOUT = 10

// Drive letters chosen by attempts that are still connecting, so that concurrent attempts
// (e.g. several connections at startup) do not pick the same free letter
const reservedLetters = new Set()

// Errors flagged as fatal will not be retried automatically (retrying cannot fix them)
function fatalError (message) {
  const error = new Error(message)
  error.fatal = true
  return error
}

function normalizeDriveLetter (mountPoint) {
  return mountPoint ? mountPoint.substr(0, 1).toUpperCase() + ':' : null
}

class ProcessHandlerWin {
  constructor (settings) {
    this.settings = settings
  }

  /**
   * Spawns sshfs for the given connection.
   *
   * options.getExcludedPids(): sshfs PIDs owned by the manager (never killed as stale)
   * options.isAborted(): checked right before spawning
   * options.onSpawn(child, mountPoint): called right after the process was spawned
   *
   * Resolves with the child process once sshfs reports the service as started.
   */
  create (conn, options = {}) {
    return new Promise(async (resolve, reject) => {
      let reservedMountPoint = null

      try {
        if (this.settings.sshfsBinary.endsWith('sshfs-win.exe')) {
          this.settings.sshfsBinary = this.settings.sshfsBinary.replace(/sshfs-win\.exe$/, 'sshfs.exe')
        }

        if (!fileExistsSync(this.settings.sshfsBinary)) {
          reject(fatalError(`SSHFS binary not found at "${this.settings.sshfsBinary}". Check your settings`)); return
        }

        const mountPoint = await this.resolveMountPoint(conn, options.getExcludedPids || (() => []))

        reservedMountPoint = mountPoint

        // release the reserved letter once this attempt is over (mounted or failed)
        const releaseLetter = () => reservedLetters.delete(mountPoint)
        const resolveAndRelease = value => { releaseLetter(); resolve(value) }
        const rejectAndRelease = error => { releaseLetter(); reject(error) }

        let cmdArgs = [
          `${conn.user}@${conn.host}:${conn.folder}`,
          mountPoint,
          `-p${conn.port}`,
          `-ovolname=${conn.name.substr(0, 32)}`,
          '-odebug',
          '-ologlevel=debug1',
          '-oStrictHostKeyChecking=no',
          '-oUserKnownHostsFile=/dev/null',
          // Fail fast when the server is unreachable (e.g. no network yet at boot) so the
          // manager can retry, and detect dead connections instead of hanging forever.
          `-oConnectTimeout=${SSH_CONNECT_TIMEOUT}`,
          '-oServerAliveInterval=15',
          '-oServerAliveCountMax=3'
        ]

        if (conn.advanced.customCmdlOptionsEnabled) {
          let optionalArgs = []

          conn.advanced.customCmdlOptions.forEach(arg => {
            cmdArgs = cmdArgs.filter(a => a.substr(2, arg.name.length) !== arg.name)

            if (arg.value !== '') {
              optionalArgs.push(`-o${arg.name}=${arg.value}`)
            } else {
              optionalArgs.push(`-o${arg.name}`)
            }
          })

          cmdArgs = [
            ...cmdArgs,
            ...optionalArgs
          ]
        } else {
          cmdArgs = [
            ...cmdArgs,
            ...[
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
          ]
        }

        if (conn.advanced.reconnect && !cmdArgs.some(a => /^-oreconnect(=|$)/.test(a))) {
          cmdArgs.push('-oreconnect')
        }

        if (conn.authType === 'password' || conn.authType === 'password-ask') {
          cmdArgs.push('-oPreferredAuthentications=password')
          cmdArgs.push('-opassword_stdin')
        }

        if (conn.authType === 'key-file') {
          cmdArgs.push('-oPreferredAuthentications=publickey')
          cmdArgs.push(`-oIdentityFile="${conn.keyFile.replace(/\\/g, '/')}"`)
        }

        if (options.isAborted && options.isAborted()) {
          rejectAndRelease(fatalError('Application is shutting down')); return
        }

        console.log('-'.repeat(80))
        console.log('date:', new Date().toISOString())
        console.log('conn:', `{${conn.uuid}}`, `(${conn.name})`)
        console.log('conntype:', conn.authType)
        console.log('cmd:', `"${this.settings.sshfsBinary}" ${cmdArgs.join(' ')}`)

        const child = spawn(this.settings.sshfsBinary, cmdArgs, {
          env: {
            PATH: dirname(this.settings.sshfsBinary)
          },
          windowsHide: true
        })

        child.on('error', error => {
          console.log(`{${conn.uuid}}`, 'spawn error:', error.message)

          rejectAndRelease(error)
        })

        if (options.onSpawn) {
          options.onSpawn(child, mountPoint)
        }

        if (conn.authType === 'password' || conn.authType === 'password-ask') {
          child.stdin.on('error', () => {})
          child.stdin.write(conn.password + '\n')
        }

        child.stdout.on('data', data => {
          console.log(`{${conn.uuid}} stdout:`, data.toString())
        })

        let debugOutput = ''
        let lastDebugMessage = ''

        child.stderr.on('data', data => {
          data = data.toString().trim()

          console.log(`{${conn.uuid}} stderr:`, data)

          debugOutput += data
          debugOutput = debugOutput.substr(-512)
          lastDebugMessage = data

          if (data.includes('service sshfs has been started')) {
            resolveAndRelease(child)
          }
        })

        child.on('close', exitCode => {
          console.log(`{${conn.uuid}}`, 'exit:', exitCode)

          if (debugOutput.includes('no such identity')) {
            rejectAndRelease(fatalError('Private key not found: ' + conn.keyFile))
          }

          if (debugOutput.includes('mount point in use')) {
            rejectAndRelease(new Error(`Drive letter ${mountPoint} is already in use`))
          }

          if (debugOutput.includes('Permission denied')) {
            if (conn.authType === 'key-file') {
              rejectAndRelease(fatalError('Invalid user name or key'))
            } else {
              rejectAndRelease(fatalError('Invalid user name or password'))
            }
          }

          rejectAndRelease(new Error(lastDebugMessage || `sshfs exited with code ${exitCode}`))
        })
      } catch (error) {
        if (reservedMountPoint) {
          reservedLetters.delete(reservedMountPoint)
        }

        reject(error)
      }
    })
  }

  /**
   * Determines the drive letter to mount on. Kills orphaned sshfs processes (e.g. left over
   * from a crashed manager instance) that still occupy the wanted drive letter for this very
   * connection, and refuses to mount on letters that are taken (incl. remembered network drives).
   */
  async resolveMountPoint (conn, getExcludedPids) {
    const wanted = conn.mountPoint === 'auto'
      ? normalizeDriveLetter(conn.preferredMountPoint)
      : normalizeDriveLetter(conn.mountPoint)

    if (wanted) {
      await this.killStaleProcesses(conn, wanted, getExcludedPids)
    }

    const used = await this.getUsedDriveLetters()

    // from here on everything is synchronous, so checking and reserving a letter is atomic
    const available = DRIVE_LETTERS
      .filter(l => !used.includes(l) && !reservedLetters.has(l + ':'))
      .map(l => l + ':')

    if (wanted && available.includes(wanted)) {
      reservedLetters.add(wanted)
      return wanted
    }

    if (conn.mountPoint !== 'auto' && !conn.advanced.fallbackMountPoint) {
      throw new Error(`Drive letter ${wanted} is already in use (by another drive or a remembered network drive; ` +
        `remove it e.g. with "net use ${wanted} /delete" or choose another letter)`)
    }

    if (available.length === 0) {
      throw new Error('No free drive letter available')
    }

    if (conn.mountPoint !== 'auto') {
      console.log(`{${conn.uuid}}`, `drive letter ${wanted} is in use, falling back to ${available[0]}`)
    }

    reservedLetters.add(available[0])

    return available[0]
  }

  runPowerShell (script, timeout = 20000) {
    return new Promise((resolve, reject) => {
      let settled = false

      const finish = (fn, value) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          fn(value)
        }
      }

      // own timer: execFile reports its timeout only once the child has exited, which can take
      // very long if PowerShell got stuck on a hung network drive
      const timer = setTimeout(() => finish(reject, new Error('PowerShell timed out')), timeout)

      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        windowsHide: true,
        timeout: timeout + 5000
      }, (err, stdout) => {
        if (err) {
          finish(reject, err)
        } else {
          finish(resolve, stdout.toString())
        }
      })
    })
  }

  /**
   * Returns the upper case drive letters (without colon) currently in use, including
   * remembered (persistent) network drive mappings that are not connected right now.
   */
  async getUsedDriveLetters () {
    // cmdlets only (works with PowerShell 2.0 and in ConstrainedLanguage mode)
    const script =
      '$ErrorActionPreference = \'Stop\'; ' +
      '$l = @(Get-PSDrive -PSProvider FileSystem | ForEach-Object { $_.Name }); ' +
      '$l += @(Get-ChildItem HKCU:\\Network -ErrorAction SilentlyContinue | ForEach-Object { $_.PSChildName }); ' +
      '$l | ForEach-Object { $_.ToUpper() } | Sort-Object -Unique'

    try {
      const stdout = await this.runPowerShell(script)

      return stdout.split(/\r?\n/).map(l => l.trim().toUpperCase()).filter(l => /^[A-Z]$/.test(l))
    } catch (error) {
      // no synchronous fallback (a stat on a hung drive would freeze the UI); if the letter is
      // taken after all, sshfs reports "mount point in use" and the attempt is retried
      console.log('could not query drive letters via PowerShell:', error.message)

      return []
    }
  }

  /**
   * Returns all running sshfs.exe processes as [{ pid, parentAlive, commandLine }].
   * parentAlive: whether the program that started it (e.g. a manager instance) still runs.
   */
  async getSshfsProcesses () {
    const script =
      '$ErrorActionPreference = \'Stop\'; ' +
      'Get-WmiObject Win32_Process -Filter "Name=\'sshfs.exe\'" | ' +
      'Sort-Object CreationDate | ' +
      'ForEach-Object { ' +
      '$alive = [int][bool](Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue); ' +
      '[string]$_.ProcessId + [char]9 + $alive + [char]9 + $_.CommandLine }'

    const stdout = await this.runPowerShell(script)

    return stdout.split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line !== '')
      .map(line => {
        const [pid, alive, ...rest] = line.split('\t')

        return { pid: parseInt(pid), parentAlive: alive !== '0', commandLine: rest.join('\t') }
      })
      .filter(p => !isNaN(p.pid))
  }

  async killStaleProcesses (conn, mountPoint, getExcludedPids) {
    let processes = []

    try {
      processes = await this.getSshfsProcesses()
    } catch (error) {
      console.log('could not list sshfs processes:', error.message)
      return
    }

    const remote = `${conn.user}@${conn.host}:${conn.folder}`

    // evaluated after the (slow) query so processes spawned meanwhile are excluded as well
    const excludePids = getExcludedPids()

    const stale = processes.filter(p => {
      if (excludePids.includes(p.pid)) {
        return false
      }

      // still owned by a running program (e.g. another manager instance): not an orphan
      if (p.parentAlive) {
        return false
      }

      // split like Windows argv parsing: quoted arguments (e.g. paths with spaces) stay together
      const tokens = (p.commandLine.match(/(?:[^\s"]+|"(?:\\.|[^"\\])*"?)+/g) || [])
        .map(t => t.replace(/"((?:\\.|[^"\\])*)"?/g, '$1').replace(/\\(["\\])/g, '$1'))

      return tokens.includes(remote) && tokens.some(t => t.toUpperCase() === mountPoint)
    })

    for (const p of stale) {
      console.log(`{${conn.uuid}}`, `killing orphaned sshfs process ${p.pid} occupying ${mountPoint}`)

      await this.terminate(p.pid)
    }
  }

  terminate (pid) {
    return new Promise(resolve => {
      exec(`taskkill /PID ${pid} /T /F`, { windowsHide: true }, () => {
        resolve()
      })
    })
  }

  isRunning (pid) {
    if (!pid) {
      return false
    }

    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error.code === 'EPERM'
    }
  }

  exists (pid) {
    return Promise.resolve(this.isRunning(pid))
  }

  /**
   * Checks whether the mounted drive actually answers by listing its root directory in a
   * separate process (a hung network drive would otherwise block this process).
   *
   * Resolves with 'ok', 'failed' (filesystem error or no answer within the timeout) or
   * 'unknown' (the probe itself could not run, e.g. PowerShell blocked by policy).
   */
  probeMount (mountPoint, timeout) {
    const path = normalizeDriveLetter(mountPoint) + '\\'
    const script =
      'try { $null = Get-ChildItem -LiteralPath \'' + path + '\' -Force -ErrorAction Stop | Select-Object -First 1; exit 0 } ' +
      'catch [System.UnauthorizedAccessException] { exit 0 } ' +
      'catch { exit 1 }'

    return new Promise(resolve => {
      let settled = false
      let timer = null

      const finish = result => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(result)
        }
      }

      // Own timer: execFile only reports its timeout once the child has really exited, which a
      // process stuck in I/O on a hung WinFsp volume may not do for minutes.
      timer = setTimeout(() => finish('failed'), timeout)

      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        windowsHide: true,
        timeout: timeout + 5000
      }, err => {
        if (!err) {
          finish('ok')
        } else if (err.killed) {
          finish('failed')
        } else if (err.code === 1) {
          finish('failed')
        } else {
          finish('unknown')
        }
      })
    })
  }

  /**
   * Checks whether a TCP connection to the server can be established.
   */
  isHostReachable (host, port, timeout = 5000) {
    return new Promise(resolve => {
      const socket = net.connect({ host, port: parseInt(port) || 22 })

      const done = result => {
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

  async getLastSpawnedProcess () {
    const processes = await this.getSshfsProcesses()

    if (processes.length === 0) {
      throw new Error('Process not found')
    }

    return { pid: processes[processes.length - 1].pid, creationDate: null }
  }
}

export default ProcessHandlerWin
