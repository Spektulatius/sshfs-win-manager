import { Connection, ConnectionState, ConnectionStatus } from '../../shared/connection'
import { Settings } from '../../shared/settings'
import { ProcessManager } from './process-manager'
import {
  isAuthError,
  isFatal,
  isHostReachable,
  probeMount,
  removeIdentityFile
} from './sshfs-process'

/** Delays (in seconds) between automatic connection attempts. The last value repeats forever. */
const RETRY_DELAYS = [5, 10, 20, 30, 60]

/**
 * Delay (in seconds) between attempts after the server rejected stored credentials: it may only be
 * temporary (server still starting), but frequent attempts could lock the account (fail2ban etc.)
 */
const AUTH_RETRY_DELAY = 300

/** Delay before retrying when the network came back or the system resumed */
const NETWORK_CHANGE_RETRY_DELAY = 3000

/** Mount health check: periodically list the drive's root directory to detect a hung mount */
const HEALTH_CHECK_INTERVAL = 20000
const HEALTH_CHECK_TIMEOUT = 15000
/** Failed checks in a row before the mount is considered dead while the server is unreachable... */
const HEALTH_CHECK_MAX_FAILURES = 3
/** ...and while the server still answers (the mount might only be busy, e.g. a large upload) */
const HEALTH_CHECK_MAX_FAILURES_HOST_REACHABLE = 9

/**
 * A connection only counts as recovered (backoff reset, "connected again" message) after it stayed
 * up this long, so a flapping connection does not reconnect every few seconds.
 */
const STABLE_CONNECTION_TIME = 60000

interface Keeper {
  /** Whether the connection should be mounted */
  wanted: boolean
  /** Retry failed attempts automatically */
  autoRetry: boolean
  /** An attempt is in progress */
  busy: boolean
  attempt: number
  retryTimer: NodeJS.Timeout | null
  healthTimer: NodeJS.Timeout | null
  healthFailures: number
  probing: boolean
  stableTimer: NodeJS.Timeout | null
  /** Password for 'request-password' connections (kept in memory only) */
  password: string | null
  /** The user has been told that the connection is down */
  outageNotified: boolean
  lastFallbackMountPoint: string | null
  /** Waiting for the user to enter the password */
  passwordRequested: boolean
  /** A running unmount (disconnect or remount) */
  terminating: Promise<void> | null
  /** Credentials were rejected: retry slowly, not on network changes */
  authBackoff: boolean
  /** The network came back during an attempt: retry soon if it fails */
  retryNow: boolean
  pid: number | null
  status: ConnectionStatus
  statusMessage: string
  activeMountPoint: string | null
}

export interface ConnectionManagerDeps {
  getConnections: () => Connection[]
  getSettings: () => Settings
  getPreferredMountPoint: (connectionId: string) => string | null
  setPreferredMountPoint: (connectionId: string, mountPoint: string) => void
  notify: (text: string, isError?: boolean) => void
  /** Called whenever any connection state changed */
  onStateChange: (states: ConnectionState[], summary: { problem: boolean; tooltip: string }) => void
  /** A 'request-password' connection must be connected but no password is known */
  requestPassword: (connection: Connection) => void
}

export class ConnectionManager {
  readonly processManager: ProcessManager

  private keepers = new Map<string, Keeper>()
  private pidOwners = new Map<number, string>()
  private stateChangeQueued = false

  constructor(private deps: ConnectionManagerDeps) {
    this.processManager = new ProcessManager(deps.getSettings)

    this.processManager.on('not-found', (pid: number) => this.onProcessLost(pid))
  }

  // ---------------------------------------------------------------- public API

  /** Connects all connections flagged "connect on startup"; they keep retrying until mounted */
  connectOnStartup(): void {
    for (const conn of this.deps.getConnections()) {
      if (conn.connectOnStartup) {
        try {
          this.connect(conn.id, { auto: true })
        } catch (error) {
          console.log(`{${conn.id}}`, 'could not start connection:', (error as Error).message)
        }
      }
    }
  }

  /**
   * Connects a connection (user action, or auto = startup). For 'request-password' connections a
   * password must be given, otherwise the renderer is asked for it.
   */
  connect(connectionId: string, options: { password?: string; auto?: boolean } = {}): void {
    const conn = this.getConn(connectionId)

    if (!conn) return

    const keeper = this.getKeeper(connectionId)

    if (keeper.status === 'connected' || keeper.busy) return

    if (keeper.terminating) {
      // still unmounting: connect once that is done
      void keeper.terminating.then(() => this.connect(connectionId, options))
      return
    }

    keeper.wanted = true
    // a startup connection that had to ask for its password keeps retrying like the others
    keeper.autoRetry =
      options.auto === true || !!conn.reconnect || (keeper.passwordRequested && keeper.autoRetry)
    keeper.attempt = 0
    keeper.outageNotified = false
    keeper.lastFallbackMountPoint = null
    keeper.authBackoff = false
    keeper.retryNow = false

    if (options.password !== undefined) {
      keeper.password = options.password
    }

    keeper.passwordRequested = false

    this.clearRetry(keeper)

    if (conn.authMethod === 'request-password' && keeper.password === null) {
      keeper.passwordRequested = true
      this.setStatus(connectionId, 'waiting', 'Password required')
      this.deps.requestPassword(conn)
      return
    }

    this.attemptConnect(connectionId)
  }

  /** User cancelled a password request */
  cancelPasswordRequest(connectionId: string): void {
    const keeper = this.getKeeper(connectionId)

    keeper.passwordRequested = false

    if (keeper.status !== 'connected' && !keeper.busy) {
      keeper.wanted = false
      this.clearRetry(keeper)
      this.setStatus(connectionId, 'disconnected')
    }
  }

  disconnect(connectionId: string): Promise<void> {
    const keeper = this.getKeeper(connectionId)

    keeper.wanted = false
    keeper.outageNotified = false
    keeper.password = null
    keeper.passwordRequested = false

    this.clearRetry(keeper)
    this.clearStableTimer(keeper)
    this.stopHealthCheck(keeper)

    if (keeper.terminating) {
      return keeper.terminating
    }

    const pid = keeper.pid

    if (keeper.busy) {
      // still connecting: abort the attempt (kills its sshfs process)
      this.setStatus(connectionId, 'disconnecting')
      this.processManager.cancel(connectionId)
      return Promise.resolve()
    }

    if (keeper.status !== 'connected' || !pid) {
      // not mounted (e.g. waiting for the next retry)
      this.setStatus(connectionId, 'disconnected')
      return Promise.resolve()
    }

    this.setStatus(connectionId, 'disconnecting')

    keeper.terminating = this.processManager.terminate(pid).then(() => {
      keeper.terminating = null
      this.pidOwners.delete(pid)

      // a newer attempt may own the keeper by now
      if (keeper.pid !== pid) return

      keeper.pid = null
      keeper.activeMountPoint = null

      if (!keeper.busy) {
        this.setStatus(connectionId, 'disconnected')
      }
    })

    return keeper.terminating
  }

  /** The stored connections changed (edited, added, deleted) */
  onConnectionsChanged(): void {
    const ids = new Set(this.deps.getConnections().map((c) => c.id))

    for (const [id, keeper] of this.keepers) {
      if (!ids.has(id)) {
        // deleted connection: unmount it and forget it
        void this.disconnect(id).then(() => {
          this.stopHealthCheck(keeper)
          this.keepers.delete(id)
          removeIdentityFile(id)
          this.emitStateChange()
        })
      }
    }

    this.emitStateChange()
  }

  /** The network became available (e.g. computer started without network) */
  onNetworkAvailable(): void {
    setTimeout(() => this.retryWaitingConnections('network available'), NETWORK_CHANGE_RETRY_DELAY)
  }

  /** The system resumed from sleep/hibernate: connections are often dead now */
  onResume(): void {
    setTimeout(() => {
      this.retryWaitingConnections('system resumed')

      for (const [id, keeper] of this.keepers) {
        if (keeper.status === 'connected') {
          this.runHealthCheck(id)
        }
      }
    }, NETWORK_CHANGE_RETRY_DELAY)
  }

  getStates(): ConnectionState[] {
    return this.deps.getConnections().map((conn) => {
      const keeper = this.keepers.get(conn.id)

      return {
        id: conn.id,
        status: keeper?.status ?? 'disconnected',
        statusMessage: keeper?.statusMessage ?? '',
        activeMountPoint: keeper?.activeMountPoint ?? null,
        passwordRequired: !!keeper?.passwordRequested && keeper.status === 'waiting'
      }
    })
  }

  /** Unmounts everything; no new attempts are started afterwards */
  async shutdown(): Promise<void> {
    for (const keeper of this.keepers.values()) {
      keeper.wanted = false

      this.clearRetry(keeper)
      this.clearStableTimer(keeper)
      this.stopHealthCheck(keeper)
    }

    await this.processManager.terminateAll()
  }

  // ---------------------------------------------------------------- internals

  private getConn(connectionId: string): Connection | undefined {
    return this.deps.getConnections().find((c) => c.id === connectionId)
  }

  private getKeeper(connectionId: string): Keeper {
    let keeper = this.keepers.get(connectionId)

    if (!keeper) {
      keeper = {
        wanted: false,
        autoRetry: false,
        busy: false,
        attempt: 0,
        retryTimer: null,
        healthTimer: null,
        healthFailures: 0,
        probing: false,
        stableTimer: null,
        password: null,
        outageNotified: false,
        lastFallbackMountPoint: null,
        passwordRequested: false,
        terminating: null,
        authBackoff: false,
        retryNow: false,
        pid: null,
        status: 'disconnected',
        statusMessage: '',
        activeMountPoint: null
      }

      this.keepers.set(connectionId, keeper)
    }

    return keeper
  }

  private setStatus(connectionId: string, status: ConnectionStatus, message = ''): void {
    const keeper = this.getKeeper(connectionId)

    keeper.status = status
    keeper.statusMessage = message

    this.emitStateChange()
  }

  /** Reports state changes once per tick */
  private emitStateChange(): void {
    if (this.stateChangeQueued) return

    this.stateChangeQueued = true

    queueMicrotask(() => {
      this.stateChangeQueued = false

      this.deps.onStateChange(this.getStates(), this.getSummary())
    })
  }

  private getSummary(): { problem: boolean; tooltip: string } {
    let problem = false

    const lines: string[] = []

    for (const conn of this.deps.getConnections()) {
      const keeper = this.keepers.get(conn.id)

      if (!keeper || (!keeper.wanted && keeper.status === 'disconnected')) continue

      if (
        keeper.wanted &&
        (keeper.status === 'waiting' ||
          keeper.status === 'disconnected' ||
          (keeper.outageNotified && keeper.status !== 'connected'))
      ) {
        problem = true
      }

      const label = keeper.activeMountPoint ?? (conn.automaticMountPoint ? '' : conn.mountPoint)

      const statusLabel: Record<ConnectionStatus, string> = {
        connected: 'connected',
        connecting: 'connecting...',
        disconnecting: 'disconnecting...',
        waiting: 'NOT CONNECTED (retrying)',
        disconnected: 'not connected'
      }

      lines.push(`${label} ${conn.name}: ${statusLabel[keeper.status]}`.trim())
    }

    return { problem, tooltip: ['SSHFS-Win Manager', ...lines].join('\n') }
  }

  private attemptConnect(connectionId: string): void {
    const keeper = this.getKeeper(connectionId)
    const conn = this.getConn(connectionId)

    this.clearRetry(keeper)

    if (
      !conn ||
      !keeper.wanted ||
      keeper.busy ||
      keeper.terminating ||
      keeper.status === 'connected' ||
      this.processManager.shuttingDown
    ) {
      return
    }

    keeper.busy = true

    this.setStatus(
      connectionId,
      'connecting',
      keeper.attempt > 0 ? `Reconnecting (attempt ${keeper.attempt + 1})...` : ''
    )

    const preferred = conn.automaticMountPoint
      ? this.deps.getPreferredMountPoint(connectionId)
      : null

    this.processManager
      .create(conn, keeper.password ?? conn.password ?? '', preferred)
      .then(
        ({ pid, mountPoint }) => this.onMounted(connectionId, pid, mountPoint),
        (error: Error) => this.onConnectFailed(connectionId, error)
      )
      .catch((error) => console.error(`{${connectionId}}`, 'internal error:', error))
  }

  private onMounted(connectionId: string, pid: number, mountPoint: string): void {
    const keeper = this.getKeeper(connectionId)

    keeper.busy = false
    keeper.authBackoff = false
    keeper.retryNow = false

    const c = this.getConn(connectionId)

    if (!c || !keeper.wanted) {
      // cancelled or deleted in the meantime
      void this.processManager.terminate(pid)
      this.setStatus(connectionId, 'disconnected')
      return
    }

    keeper.pid = pid
    keeper.activeMountPoint = mountPoint
    keeper.autoRetry = !!c.reconnect

    this.pidOwners.set(pid, connectionId)

    if (c.automaticMountPoint) {
      this.deps.setPreferredMountPoint(connectionId, mountPoint)
    }

    this.setStatus(connectionId, 'connected')

    const fellBack =
      !c.automaticMountPoint &&
      c.mountPoint.toUpperCase().substring(0, 2) !== mountPoint.toUpperCase()

    // report a fallback letter once, not again on every automatic reconnect
    if (fellBack && keeper.lastFallbackMountPoint !== mountPoint) {
      this.deps.notify(
        `'${c.name}': drive letter ${c.mountPoint} is in use, mounted as ${mountPoint} instead`,
        true
      )
    }

    keeper.lastFallbackMountPoint = fellBack ? mountPoint : null

    // reset the backoff and report the recovery only once the connection proved to be stable
    this.clearStableTimer(keeper)

    keeper.stableTimer = setTimeout(() => {
      keeper.stableTimer = null

      if (keeper.status === 'connected' && keeper.pid === pid) {
        keeper.attempt = 0

        if (keeper.outageNotified) {
          keeper.outageNotified = false

          this.deps.notify(`'${c.name}' is connected again (${mountPoint})`)
          this.emitStateChange()
        }
      }
    }, STABLE_CONNECTION_TIME)

    this.startHealthCheck(connectionId)
  }

  private onConnectFailed(connectionId: string, error: Error): void {
    const keeper = this.getKeeper(connectionId)

    keeper.busy = false

    const c = this.getConn(connectionId)
    const message = error?.message ?? String(error)

    keeper.pid = null
    keeper.activeMountPoint = null

    if (!c) {
      this.setStatus(connectionId, 'disconnected')
      return
    }

    const retryAuth = isAuthError(error) && c.authMethod !== 'request-password' && keeper.autoRetry

    if (
      keeper.wanted &&
      keeper.autoRetry &&
      (!isFatal(error) || retryAuth) &&
      !this.processManager.shuttingDown
    ) {
      if (!keeper.outageNotified) {
        keeper.outageNotified = true

        this.deps.notify(
          `Can't connect to '${c.name}': ${message}\n` +
            (retryAuth
              ? `Retrying every ${AUTH_RETRY_DELAY / 60} minutes. Check the password if this persists.`
              : 'Retrying automatically in the background.'),
          true
        )
      }

      keeper.authBackoff = retryAuth

      // the network came back while this attempt was running: start the backoff again
      if (keeper.retryNow) {
        keeper.retryNow = false
        keeper.attempt = 0
      }

      this.scheduleRetry(connectionId, message, retryAuth ? AUTH_RETRY_DELAY : undefined)
    } else {
      const wasWanted = keeper.wanted

      keeper.wanted = false
      keeper.outageNotified = false

      // a wrong password must be asked for again next time
      if (c.authMethod === 'request-password') {
        keeper.password = null
      }

      this.setStatus(connectionId, 'disconnected', wasWanted ? message : '')

      if (wasWanted && !this.processManager.shuttingDown) {
        this.deps.notify(`Can't connect to '${c.name}': ${message}`, true)
      }
    }
  }

  private scheduleRetry(connectionId: string, reason = '', fixedDelay?: number): void {
    const keeper = this.getKeeper(connectionId)

    this.clearRetry(keeper)

    if (!this.getConn(connectionId) || !keeper.wanted || this.processManager.shuttingDown) {
      return
    }

    const delay = fixedDelay ?? RETRY_DELAYS[Math.min(keeper.attempt, RETRY_DELAYS.length - 1)]

    keeper.attempt++

    if (reason.length > 80) {
      reason = reason.substring(0, 77) + '...'
    }

    console.log(`{${connectionId}}`, `retrying in ${delay}s`, reason ? `(${reason})` : '')

    this.setStatus(
      connectionId,
      'waiting',
      `Not connected, retrying in ${delay}s` + (reason ? ` - ${reason}` : '')
    )

    keeper.retryTimer = setTimeout(() => {
      keeper.retryTimer = null
      this.attemptConnect(connectionId)
    }, delay * 1000)
  }

  private clearRetry(keeper: Keeper): void {
    if (keeper.retryTimer) {
      clearTimeout(keeper.retryTimer)
      keeper.retryTimer = null
    }
  }

  private clearStableTimer(keeper: Keeper): void {
    if (keeper.stableTimer) {
      clearTimeout(keeper.stableTimer)
      keeper.stableTimer = null
    }
  }

  private retryWaitingConnections(reason: string): void {
    for (const [id, keeper] of this.keepers) {
      // connections waiting for a password stay waiting; rejected credentials keep their slow pace
      if (!keeper.wanted || keeper.passwordRequested || keeper.authBackoff) continue

      if (keeper.busy) {
        // the running attempt may have started without network: retry soon if it fails
        keeper.retryNow = true
        continue
      }

      if (keeper.status === 'waiting' && keeper.retryTimer) {
        console.log(`{${id}}`, `${reason}: retrying now`)

        keeper.attempt = 0
        this.clearRetry(keeper)
        this.attemptConnect(id)
      }
    }
  }

  private onProcessLost(pid: number): void {
    const connectionId = this.pidOwners.get(pid)

    this.pidOwners.delete(pid)

    if (!connectionId) return

    const keeper = this.getKeeper(connectionId)
    const conn = this.getConn(connectionId)

    this.stopHealthCheck(keeper)
    this.clearStableTimer(keeper)

    keeper.pid = null
    keeper.activeMountPoint = null

    if (!conn) {
      this.setStatus(connectionId, 'disconnected')
      return
    }

    if (keeper.wanted && conn.reconnect && !this.processManager.shuttingDown) {
      keeper.autoRetry = true

      if (!keeper.outageNotified) {
        keeper.outageNotified = true

        this.deps.notify(`'${conn.name}' lost its connection. Reconnecting automatically...`, true)
      }

      this.scheduleRetry(connectionId, 'connection lost')
    } else {
      keeper.wanted = false

      this.setStatus(connectionId, 'disconnected', 'Connection lost')

      this.deps.notify(
        `'${conn.name}' was disconnected due to a connection error.\nCheck your internet connection`,
        true
      )
    }
  }

  private startHealthCheck(connectionId: string): void {
    const keeper = this.getKeeper(connectionId)

    this.stopHealthCheck(keeper)

    keeper.healthTimer = setInterval(() => this.runHealthCheck(connectionId), HEALTH_CHECK_INTERVAL)
  }

  private stopHealthCheck(keeper: Keeper): void {
    if (keeper.healthTimer) {
      clearInterval(keeper.healthTimer)
      keeper.healthTimer = null
    }

    keeper.healthFailures = 0
  }

  private runHealthCheck(connectionId: string): void {
    const keeper = this.getKeeper(connectionId)
    const conn = this.getConn(connectionId)

    if (this.deps.getSettings().healthCheck === false) return

    if (
      !conn ||
      keeper.probing ||
      keeper.status !== 'connected' ||
      !keeper.activeMountPoint ||
      !keeper.pid
    ) {
      return
    }

    keeper.probing = true

    const pid = keeper.pid
    const mountPoint = keeper.activeMountPoint

    void probeMount(mountPoint, HEALTH_CHECK_TIMEOUT)
      .then(async (result) => ({
        result,
        reachable: result === 'failed' ? await isHostReachable(conn.host, conn.port) : true
      }))
      .then(({ result, reachable }) => {
        keeper.probing = false

        if (keeper.pid !== pid || keeper.status !== 'connected') return

        if (result === 'unknown') {
          // the probe could not run at all (e.g. PowerShell blocked): never judge the mount by it
          console.log(`{${connectionId}}`, 'health check could not be performed')
          return
        }

        if (result === 'ok') {
          if (keeper.healthFailures > 0) {
            console.log(`{${connectionId}}`, `drive ${mountPoint} is responding again`)
          }

          keeper.healthFailures = 0
          return
        }

        keeper.healthFailures++

        console.log(
          `{${connectionId}}`,
          `drive ${mountPoint} is not responding (${keeper.healthFailures}x, server ${reachable ? 'reachable' : 'unreachable'})`
        )

        const limit = reachable
          ? HEALTH_CHECK_MAX_FAILURES_HOST_REACHABLE
          : HEALTH_CHECK_MAX_FAILURES

        if (keeper.healthFailures >= limit) {
          this.remountUnresponsive(connectionId, pid, mountPoint)
        }
      })
      .catch((error: Error) => {
        keeper.probing = false
        console.log(`{${connectionId}}`, 'health check failed:', error?.message)
      })
  }

  /**
   * Kills a hung mount so the drive disappears (Explorer then reports errors instead of hanging or
   * silently failing) and, if enabled, reconnects it.
   */
  private remountUnresponsive(connectionId: string, pid: number, mountPoint: string): void {
    const keeper = this.getKeeper(connectionId)
    const conn = this.getConn(connectionId)

    if (!conn) return

    this.stopHealthCheck(keeper)
    this.clearStableTimer(keeper)

    const reconnect = keeper.wanted && !!conn.reconnect && !this.processManager.shuttingDown

    if (!keeper.outageNotified || !reconnect) {
      this.deps.notify(
        `'${conn.name}' (${mountPoint}) is not responding. The drive was disconnected` +
          (reconnect ? ' and will be reconnected automatically.' : '.'),
        true
      )
    }

    keeper.outageNotified = reconnect

    if (!reconnect) {
      keeper.wanted = false
    }

    this.setStatus(connectionId, 'disconnecting', 'Drive not responding')

    keeper.terminating = this.processManager.terminate(pid).then(() => {
      keeper.terminating = null
      this.pidOwners.delete(pid)

      // a newer attempt may own the keeper by now
      if (keeper.pid !== pid) return

      keeper.pid = null
      keeper.activeMountPoint = null

      if (keeper.wanted) {
        keeper.autoRetry = true
        this.scheduleRetry(connectionId, 'drive was not responding')
      } else {
        this.setStatus(connectionId, 'disconnected', 'Drive was not responding')
      }
    })
  }
}
