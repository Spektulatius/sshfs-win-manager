import { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'

import { Connection } from '../../shared/connection'
import { Settings } from '../../shared/settings'
import {
  FatalError,
  SSH_CONNECT_TIMEOUT,
  isRunning,
  probeMount,
  spawnSshfs,
  terminate
} from './sshfs-process'

const WATCH_INTERVAL_DEFAULT = 5

/**
 * Tracks the sshfs processes of all connections.
 *
 * Events:
 * - 'not-found' (pid): a mounted process ended without being terminated by the manager
 */
export class ProcessManager extends EventEmitter {
  shuttingDown = false

  private processList: number[] = []
  private watchList = new Map<number, NodeJS.Timeout>()
  /** sshfs processes that were spawned but are not mounted yet (still connecting) */
  private pendingChildren = new Set<ChildProcessWithoutNullStreams>()
  /** Abort functions of attempts that are still connecting, by connection id */
  private pendingCancels = new Map<string, () => void>()

  constructor(private getSettings: () => Settings) {
    super()
  }

  /**
   * Mounts a connection. Resolves with { pid, mountPoint } once the drive is available. If sshfs
   * does not report a successful start within the track timeout, the mount is accepted if the drive
   * answers, otherwise the process is killed and the promise rejects (so callers can retry cleanly).
   */
  create(
    conn: Connection,
    password: string | null,
    preferredMountPoint: string | null
  ): Promise<{ pid: number; mountPoint: string }> {
    if (this.shuttingDown) {
      return Promise.reject(new FatalError('Application is shutting down'))
    }

    // never kill an attempt before sshfs had a fair chance to connect, authenticate and mount
    const trackTimeout = (SSH_CONNECT_TIMEOUT + 20) * 1000

    return new Promise((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams | null = null
      let mountPoint = ''
      let settled = false
      let timer: NodeJS.Timeout | null = null

      const succeed = (): void => {
        if (!child) return

        if (settled) {
          // the attempt was cancelled meanwhile: make sure its process does not survive
          if (isRunning(child.pid)) void terminate(child.pid!)
          return
        }

        settled = true
        if (timer) clearTimeout(timer)
        this.pendingChildren.delete(child)
        this.pendingCancels.delete(conn.id)

        const pid = child.pid!

        if (this.shuttingDown) {
          void terminate(pid)
          reject(new FatalError('Application is shutting down'))
          return
        }

        this.processList.push(pid)
        this.watch(pid)

        child.once('exit', () => this.lost(pid))

        resolve({ pid, mountPoint })
      }

      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        this.pendingCancels.delete(conn.id)

        if (child) {
          this.pendingChildren.delete(child)

          if (isRunning(child.pid)) {
            void terminate(child.pid!)
          }
        }

        reject(error)
      }

      const onTimeout = (): void => {
        if (settled) return

        const timeoutError = new Error(
          `Process timeout: no successful connection after ${trackTimeout / 1000}s`
        )

        if (!child || !isRunning(child.pid)) {
          fail(timeoutError)
          return
        }

        // generous timeout: PowerShell starts slowly at login
        void probeMount(mountPoint, 15000).then((result) => {
          if (settled) return

          if (result === 'ok' && isRunning(child!.pid)) {
            console.log(
              `{${conn.id}}`,
              'start message not received, but drive is mounted: tracking process',
              child!.pid
            )
            succeed()
          } else {
            fail(timeoutError)
          }
        })
      }

      this.pendingCancels.set(conn.id, () => fail(new FatalError('Cancelled')))

      spawnSshfs(conn, this.getSettings(), password, preferredMountPoint, {
        getExcludedPids: () => [
          ...this.processList,
          ...Array.from(this.pendingChildren)
            .map((c) => c.pid)
            .filter((pid): pid is number => !!pid)
        ],
        isAborted: () => this.shuttingDown || settled,
        onSpawn: (c, mp) => {
          if (settled) {
            // cancelled while preparing: do not keep the process
            if (c.pid) void terminate(c.pid)
            return
          }

          child = c
          mountPoint = mp
          this.pendingChildren.add(c)
          timer = setTimeout(onTimeout, trackTimeout)
        }
      }).then(succeed, fail)
    })
  }

  /** Aborts a connection attempt that is still in progress (kills its sshfs process) */
  cancel(connectionId: string): void {
    this.pendingCancels.get(connectionId)?.()
  }

  async terminate(pid: number): Promise<void> {
    // unwatch first so the exit is not reported as an unexpected connection loss
    this.unwatch(pid)

    await terminate(pid)

    this.processList = this.processList.filter((p) => p !== pid)
  }

  /** Kills all processes, including the ones still connecting */
  async terminateAll(): Promise<void> {
    this.shuttingDown = true

    const pending = Array.from(this.pendingChildren).map((c) => {
      this.pendingChildren.delete(c)
      return c.pid ? terminate(c.pid) : Promise.resolve()
    })

    await Promise.all([...this.processList.slice().map((pid) => this.terminate(pid)), ...pending])
  }

  private watch(pid: number): void {
    if (this.watchList.has(pid)) return

    // the setting is free text: never poll more often than once per second
    const seconds = Number(this.getSettings().processStatusCheckInterval)
    const interval =
      (Number.isFinite(seconds) && seconds >= 1
        ? Math.min(seconds, 3600)
        : WATCH_INTERVAL_DEFAULT) * 1000

    this.watchList.set(
      pid,
      setInterval(() => {
        if (!isRunning(pid)) {
          this.lost(pid)
        }
      }, interval)
    )
  }

  private unwatch(pid: number): void {
    const timer = this.watchList.get(pid)

    if (timer) clearInterval(timer)

    this.watchList.delete(pid)
  }

  private lost(pid: number): void {
    if (!this.watchList.has(pid)) return

    this.unwatch(pid)

    this.processList = this.processList.filter((p) => p !== pid)

    this.emit('not-found', pid)
  }
}
