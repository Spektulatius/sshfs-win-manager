import { EventEmitter } from 'events'
import os from 'os'

import store from './store'
import ProcessHandlerWin, { SSH_CONNECT_TIMEOUT } from './ProcessHandlerWin'

let processList = []
let processWatchList = {}

// sshfs processes that were spawned but are not mounted yet (still connecting)
const pendingChildren = new Set()

class ProcessManager extends EventEmitter {
  WATCH_INTERVAL = 5000

  constructor (processHandler) {
    super()

    this.processHandler = processHandler
    this.shuttingDown = false
  }

  /**
   * Mounts a connection. Resolves with { pid, mountPoint } once the drive is available.
   * If sshfs does not report a successful start within the configured track timeout, the
   * mount is accepted if the drive exists, otherwise the process is killed and the promise
   * rejects (so callers can retry cleanly).
   */
  create (conn) {
    if (this.shuttingDown) {
      return Promise.reject(Object.assign(new Error('Application is shutting down'), { fatal: true }))
    }

    this.processHandler.settings = store.state.Settings.settings

    // never kill an attempt before sshfs had a fair chance to connect, authenticate and mount
    const trackTimeout = Math.max(parseInt(this.processHandler.settings.processTrackTimeout) || 15, SSH_CONNECT_TIMEOUT + 20) * 1000

    return new Promise((resolve, reject) => {
      let child = null
      let mountPoint = null
      let settled = false
      let timer = null

      const succeed = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        pendingChildren.delete(child)

        if (this.shuttingDown) {
          this.processHandler.terminate(child.pid)
          reject(Object.assign(new Error('Application is shutting down'), { fatal: true }))
          return
        }

        processList.push(child.pid)

        this.watch(child.pid)

        child.once('exit', () => this.lost(child.pid))

        this.emit('created', { conn, process: child })

        resolve({ pid: child.pid, mountPoint })
      }

      const fail = error => {
        if (settled) return
        settled = true
        clearTimeout(timer)

        if (child) {
          pendingChildren.delete(child)
        }

        if (child && this.processHandler.isRunning(child.pid)) {
          this.processHandler.terminate(child.pid)
        }

        reject(error)
      }

      const onTimeout = () => {
        if (settled) return

        const timeoutError = new Error(`Process timeout: no successful connection after ${trackTimeout / 1000}s`)

        if (!child || !this.processHandler.isRunning(child.pid)) {
          fail(timeoutError)
          return
        }

        // check out of process: a synchronous stat on a half mounted drive could block the UI
        this.processHandler.probeMount(mountPoint, 5000).then(result => {
          if (settled) return

          if (result === 'ok' && this.processHandler.isRunning(child.pid)) {
            console.log(`{${conn.uuid}}`, 'start message not received, but drive is mounted: tracking process', child.pid)

            succeed()
          } else {
            fail(timeoutError)
          }
        })
      }

      this.processHandler.create(conn, {
        getExcludedPids: () => [...processList, ...Array.from(pendingChildren).map(c => c.pid).filter(Boolean)],
        isAborted: () => this.shuttingDown,
        onSpawn: (c, mp) => {
          child = c
          mountPoint = mp
          pendingChildren.add(c)
          timer = setTimeout(onTimeout, trackTimeout)
        }
      }).then(succeed, fail)
    })
  }

  terminate (pid) {
    // unwatch first so the process exit is not reported as an unexpected connection loss
    this.unwatch(pid)

    return this.processHandler.terminate(pid).then(() => {
      processList = processList.filter(a => a !== pid)

      this.emit('terminated', pid)
    })
  }

  terminateAll () {
    this.shuttingDown = true

    this.emit('shutdown')

    // also kill processes that are still connecting, otherwise they would survive the app
    const pending = Array.from(pendingChildren).map(c => {
      pendingChildren.delete(c)

      return this.processHandler.terminate(c.pid)
    })

    return Promise.all([...processList.slice().map(pid => this.terminate(pid)), ...pending])
  }

  watch (pid) {
    if (processWatchList[pid]) {
      return
    }

    processWatchList[pid] = setInterval(() => {
      if (!this.processHandler.isRunning(pid)) {
        this.lost(pid)
      }
    }, this.WATCH_INTERVAL)
  }

  unwatch (pid) {
    clearInterval(processWatchList[pid])

    delete processWatchList[pid]
  }

  // A watched process ended without being terminated by the manager
  lost (pid) {
    if (!processWatchList[pid]) {
      return
    }

    this.unwatch(pid)

    processList = processList.filter(a => a !== pid)

    this.emit('not-found', pid)
  }

  exists (pid) {
    return this.processHandler.exists(pid)
  }

  probeMount (mountPoint, timeout) {
    return this.processHandler.probeMount(mountPoint, timeout)
  }

  isHostReachable (host, port, timeout) {
    return this.processHandler.isHostReachable(host, port, timeout)
  }

  getLastSpawnedProcess () {
    return this.processHandler.getLastSpawnedProcess()
  }
}

const settings = store.state.Settings.settings

let processManager = null

if (os.platform() === 'win32') {
  processManager = new ProcessHandlerWin(settings)
}

export default new ProcessManager(processManager)
