<template>
  <Window title="SSHFS-Win Manager" closeAction="hide" @close="showRunningInBackgroundNotification">
    <div class="wrap">
      <div class="left">
        <div class="connection-list" :class="{'has-debug-panel': appSettings.showDebugPanel}">
          <div v-if="!hasConnections" class="no-data">
            <h1>No servers added yet</h1>
            <p>Try clicking at 'Add Server' in the panel aside</p>
          </div>

          <draggable :list="connections" @end="updateConnectionList" chosenClass="highlight-item" dragClass="hide-dragging-item" handle=".grip" animation="200">
            <ConnectionItem v-for="conn in connections" :key="conn.uuid" :conn="conn" :mode="listMode" @connect="connect" @disconnect="disconnect" @open="openLocal" @edit="editConnection" @delete="deleteConnection" @clone="cloneConnection"/>
          </draggable>
        </div>

        <div v-show="appSettings.showDebugPanel" class="debug-panel">
          <div class="title">DEBUG OUTPUT</div>
          <div class="debug-actions">
            <button v-tooltip="'Clear debug output'" @click="clearDebugOutput">
              <Icon icon="unavailable"/>
            </button>
            <button v-tooltip="'Copy debug output to clipboard'" @click="copyDebugOutput">
              <Icon icon="duplicate"/>
            </button>
          </div>
          <textarea v-model="debugOutput" readonly ref="debugOutput"></textarea>
        </div>
      </div>

      <div class="right">
        <button class="btn" :disabled="listMode !== 'none'" @click="addNewConnection">
          <Icon icon="plus"/>
          Add Connection
        </button>

        <div class="sep"></div>

        <button class="btn" :class="{ 'active': isEditModeEnabled }" :disabled="!hasConnections" @click="toggleEditMode">
          <Icon icon="pen"/>
          Edit mode
        </button>
        <button class="btn" :class="{ 'active': isDeleteModeEnabled }" :disabled="!hasConnections" @click="toggleDeleteMode">
          <Icon icon="trashCan"/>
          Delete mode
        </button>

        <div class="bottom-actions">
          <button v-if="isDev" class="btn" @click="clearVuex">
            <Icon icon="unavailable"/>
            Clear Vuex State
          </button>
          <button class="btn" @click="settings">
            <Icon icon="settings"/>
            Settings
          </button>
          <button class="btn" @click="about">
            <Icon icon="help"/>
            About
          </button>
        </div>
      </div>
    </div>
  </Window>
</template>

<script>
import { remote, clipboard, ipcRenderer } from 'electron'

import { v4 as uuid } from 'uuid'

import draggable from 'vuedraggable'

import ProcessManager from '@/ProcessManager'

import Window from '@/components/Window'
import Icon from '@/components/Icon'
import ConnectionItem from './ConnectionItem'

const windowManager = remote.require('electron-window-manager')

// Delays (in seconds) between automatic connection attempts. The last value repeats forever.
const RETRY_DELAYS = [5, 10, 20, 30, 60]

// Delay before retrying when the network came back or the system resumed from sleep
const NETWORK_CHANGE_RETRY_DELAY = 3000

// Mount health check: periodically list the drive's root directory to detect a hung mount
const HEALTH_CHECK_INTERVAL = 20000
const HEALTH_CHECK_TIMEOUT = 15000
// Failed checks in a row before the mount is considered dead while the server is unreachable...
const HEALTH_CHECK_MAX_FAILURES = 3
// ...and while the server still answers (the mount might only be busy, e.g. with a large upload)
const HEALTH_CHECK_MAX_FAILURES_HOST_REACHABLE = 9

// A connection only counts as recovered (backoff reset, "connected again" message) after it
// stayed up this long, so a flapping connection does not reconnect every few seconds
const STABLE_CONNECTION_TIME = 60000

export default {
  name: 'main-window',

  components: {
    draggable,

    Window,
    Icon,

    ConnectionItem
  },

  methods: {
    toggleDeleteMode () {
      this.listMode = this.listMode === 'delete' ? 'none' : 'delete'
    },

    toggleEditMode () {
      this.listMode = this.listMode === 'edit' ? 'none' : 'edit'
    },

    getConn (connUuid) {
      return this.connections.find(a => a.uuid === connUuid)
    },

    // Runtime (non persisted) state per connection: whether it should be connected,
    // pending retry, health check, etc.
    getKeeper (connUuid) {
      if (!this.keepers[connUuid]) {
        this.keepers[connUuid] = {
          wanted: false,
          autoRetry: false,
          busy: false,
          attempt: 0,
          retryTimer: null,
          healthTimer: null,
          healthFailures: 0,
          probing: false,
          password: null,
          passwordListener: null,
          lastFallbackMountPoint: null,
          stableTimer: null,
          outageNotified: false
        }
      }

      return this.keepers[connUuid]
    },

    setStatus (conn, status, message = '') {
      conn.status = status

      this.$set(conn, 'statusMessage', message)

      this.persist(conn)
    },

    setActiveMountPoint (conn, mountPoint) {
      this.$set(conn, 'activeMountPoint', mountPoint)
    },

    // Syncs the runtime fields of changed connections to the store (once per tick) and
    // refreshes the tray status. Only these fields are sent (not the whole list), so changes
    // made meanwhile in other windows (edit, delete) cannot be overwritten by a stale copy.
    persist (conn = null) {
      if (conn) {
        this.dirtyUuids.add(conn.uuid)
      }

      if (this.persistQueued) {
        return
      }

      this.persistQueued = true

      Promise.resolve().then(() => {
        this.persistQueued = false

        this.dirtyUuids.forEach(connUuid => {
          const c = this.getConn(connUuid)

          if (c) {
            this.$store.dispatch('UPDATE_CONNECTION_STATUS', {
              uuid: c.uuid,
              status: c.status,
              statusMessage: c.statusMessage || '',
              pid: c.pid,
              activeMountPoint: c.activeMountPoint || null,
              preferredMountPoint: c.preferredMountPoint || null
            })
          }
        })

        this.dirtyUuids.clear()

        this.updateTrayStatus()
      })
    },

    connect (conn, auto = false) {
      const keeper = this.getKeeper(conn.uuid)

      keeper.wanted = true
      keeper.autoRetry = auto === true || !!conn.advanced.reconnect
      keeper.attempt = 0
      keeper.outageNotified = false
      keeper.lastFallbackMountPoint = null

      this.clearRetry(keeper)

      if (conn.authType === 'password-ask') {
        // one prompt window per connection (window names must be unique)
        const prompt = windowManager.createNew(`password-prompt-window-${conn.uuid}`, '', `/index.html#password-prompt/${conn.uuid}`, null, {
          height: 190,
          width: 350,
          useContentSize: true,
          frame: false,
          maximizable: false,
          minimizable: false,
          resizable: false,
          modal: true,
          parent: windowManager.get('main-window').object
        })

        if (!prompt) {
          // a prompt for this connection is already open (and was focused); its listener stays
          return
        }

        this.setStatus(conn, 'connecting')

        const window = prompt.create()

        window.object.once('ready-to-show', () => {
          window.object.show()
        })

        this.removePasswordListener(keeper)

        // the prompt windows of all connections answer on the same channel: only handle ours
        keeper.passwordListener = data => {
          if (!data || !data.conn || data.conn.uuid !== conn.uuid) {
            return
          }

          this.removePasswordListener(keeper)

          const c = this.getConn(conn.uuid)

          switch (data.message) {
            case 'connection-password':
              keeper.password = data.conn.password

              if (c) {
                this.setStatus(c, 'disconnected')
              }

              this.attemptConnect(conn.uuid)
              break

            case 'connection-password-cancel':
              keeper.wanted = false

              if (c) {
                this.setStatus(c, 'disconnected')
              }
              break
          }
        }

        windowManager.bridge.on('main-window-message', keeper.passwordListener)
      } else {
        this.attemptConnect(conn.uuid)
      }
    },

    removePasswordListener (keeper) {
      if (keeper.passwordListener) {
        windowManager.bridge.removeListener('main-window-message', keeper.passwordListener)

        keeper.passwordListener = null
      }
    },

    attemptConnect (connUuid) {
      const keeper = this.getKeeper(connUuid)
      const conn = this.getConn(connUuid)

      this.clearRetry(keeper)

      if (!conn || !keeper.wanted || keeper.busy || conn.status === 'connected' || ProcessManager.shuttingDown) {
        return
      }

      keeper.busy = true

      this.setStatus(conn, 'connecting', keeper.attempt > 0 ? `Reconnecting (attempt ${keeper.attempt + 1})...` : '')

      const connData = conn.authType === 'password-ask'
        ? { ...conn, password: keeper.password || '' }
        : conn

      ProcessManager.create(connData).then(({ pid, mountPoint }) => {
        keeper.busy = false

        const c = this.getConn(connUuid)

        if (!c || !keeper.wanted) {
          // connection was cancelled or deleted in the meantime
          ProcessManager.terminate(pid)

          if (c) {
            this.setStatus(c, 'disconnected')
          }
          return
        }

        c.pid = pid

        this.pidOwners[pid] = connUuid

        this.setActiveMountPoint(c, mountPoint)

        if (c.mountPoint === 'auto') {
          c.preferredMountPoint = mountPoint
        }

        this.setStatus(c, 'connected')

        keeper.autoRetry = !!c.advanced.reconnect

        const fellBack = c.mountPoint !== 'auto' && c.mountPoint.toUpperCase() !== mountPoint.toUpperCase()

        // report a fallback letter once, not again on every automatic reconnect
        if (fellBack && keeper.lastFallbackMountPoint !== mountPoint.toUpperCase()) {
          this.notify(`'${c.name}': drive letter ${c.mountPoint} is in use, mounted as ${mountPoint} instead`, 'error-icon')
        }

        keeper.lastFallbackMountPoint = fellBack ? mountPoint.toUpperCase() : null

        // reset backoff and report recovery only once the connection proved to be stable
        this.clearStableTimer(keeper)

        keeper.stableTimer = setTimeout(() => {
          keeper.stableTimer = null

          const c2 = this.getConn(connUuid)

          if (c2 && c2.status === 'connected' && c2.pid === pid) {
            keeper.attempt = 0

            if (keeper.outageNotified) {
              keeper.outageNotified = false

              this.notify(`'${c2.name}' is connected again (${mountPoint})`)
            }
          }
        }, STABLE_CONNECTION_TIME)

        this.startHealthCheck(connUuid)
      }).catch(error => {
        keeper.busy = false

        const c = this.getConn(connUuid)

        if (!c) {
          return
        }

        const message = error && error.message ? error.message : String(error)

        c.pid = null

        this.setActiveMountPoint(c, null)

        if (keeper.wanted && keeper.autoRetry && !(error && error.fatal) && !ProcessManager.shuttingDown) {
          if (!keeper.outageNotified) {
            keeper.outageNotified = true

            this.notify(`Can't connect to '${c.name}': ${message}\nRetrying automatically in the background.`, 'error-icon')
          }

          this.scheduleRetry(connUuid, message)
        } else {
          keeper.wanted = false
          keeper.outageNotified = false

          this.setStatus(c, 'disconnected')

          if (!ProcessManager.shuttingDown) {
            this.notify(`Can't connect to '${c.name}': ${message}`, 'error-icon')
          }
        }
      })
    },

    scheduleRetry (connUuid, reason = '') {
      const keeper = this.getKeeper(connUuid)
      const conn = this.getConn(connUuid)

      this.clearRetry(keeper)

      if (!conn || !keeper.wanted || ProcessManager.shuttingDown) {
        return
      }

      const delay = RETRY_DELAYS[Math.min(keeper.attempt, RETRY_DELAYS.length - 1)]

      keeper.attempt++

      if (reason.length > 80) {
        reason = reason.substr(0, 77) + '...'
      }

      console.log(`{${connUuid}}`, `retrying in ${delay}s`, reason ? `(${reason})` : '')

      this.setStatus(conn, 'waiting', `Not connected, retrying in ${delay}s` + (reason ? ` - ${reason}` : ''))

      keeper.retryTimer = setTimeout(() => {
        keeper.retryTimer = null

        this.attemptConnect(connUuid)
      }, delay * 1000)
    },

    clearStableTimer (keeper) {
      if (keeper.stableTimer) {
        clearTimeout(keeper.stableTimer)

        keeper.stableTimer = null
      }
    },

    clearRetry (keeper) {
      if (keeper.retryTimer) {
        clearTimeout(keeper.retryTimer)

        keeper.retryTimer = null
      }
    },

    // Retry connections waiting for their next attempt right away (network came back, resume)
    retryWaitingConnections (reason) {
      Object.keys(this.keepers).forEach(connUuid => {
        const keeper = this.keepers[connUuid]
        const conn = this.getConn(connUuid)

        if (conn && keeper.wanted && !keeper.busy && conn.status === 'waiting') {
          console.log(`{${connUuid}}`, `${reason}: retrying now`)

          this.attemptConnect(connUuid)
        }
      })
    },

    checkConnectedNow () {
      Object.keys(this.keepers).forEach(connUuid => {
        const conn = this.getConn(connUuid)

        if (conn && conn.status === 'connected') {
          this.runHealthCheck(connUuid)
        }
      })
    },

    startHealthCheck (connUuid) {
      const keeper = this.getKeeper(connUuid)

      this.stopHealthCheck(keeper)

      keeper.healthTimer = setInterval(() => {
        this.runHealthCheck(connUuid)
      }, HEALTH_CHECK_INTERVAL)
    },

    stopHealthCheck (keeper) {
      if (keeper.healthTimer) {
        clearInterval(keeper.healthTimer)

        keeper.healthTimer = null
      }

      keeper.healthFailures = 0
    },

    runHealthCheck (connUuid) {
      const keeper = this.getKeeper(connUuid)
      const conn = this.getConn(connUuid)

      if (this.appSettings.healthCheck === false) {
        return
      }

      if (!conn || keeper.probing || conn.status !== 'connected' || !conn.activeMountPoint || !conn.pid) {
        return
      }

      keeper.probing = true

      const pid = conn.pid
      const mountPoint = conn.activeMountPoint
      const host = conn.host
      const port = conn.port

      ProcessManager.probeMount(mountPoint, HEALTH_CHECK_TIMEOUT).then(result => {
        if (result !== 'failed') {
          return { result, reachable: true }
        }

        return ProcessManager.isHostReachable(host, port).then(reachable => ({ result, reachable }))
      }).then(({ result, reachable }) => {
        keeper.probing = false

        const c = this.getConn(connUuid)

        if (!c || c.pid !== pid || c.status !== 'connected') {
          return
        }

        if (result === 'unknown') {
          // the probe could not run at all (e.g. PowerShell blocked): never judge the mount by it
          console.log(`{${connUuid}}`, 'health check could not be performed')
          return
        }

        if (result === 'ok') {
          if (keeper.healthFailures > 0) {
            console.log(`{${connUuid}}`, `drive ${mountPoint} is responding again`)
          }

          keeper.healthFailures = 0
          return
        }

        keeper.healthFailures++

        console.log(`{${connUuid}}`, `drive ${mountPoint} is not responding (${keeper.healthFailures}x, server ${reachable ? 'reachable' : 'unreachable'})`)

        const limit = reachable ? HEALTH_CHECK_MAX_FAILURES_HOST_REACHABLE : HEALTH_CHECK_MAX_FAILURES

        if (keeper.healthFailures >= limit) {
          this.remountUnresponsive(connUuid, pid, mountPoint)
        }
      }).catch(error => {
        keeper.probing = false

        console.log(`{${connUuid}}`, 'health check failed:', error && error.message)
      })
    },

    // Kills a hung mount so the drive disappears (Explorer then reports errors instead of
    // hanging or silently failing) and, if enabled, reconnects it.
    remountUnresponsive (connUuid, pid, mountPoint) {
      const keeper = this.getKeeper(connUuid)
      const conn = this.getConn(connUuid)

      if (!conn) {
        return
      }

      this.stopHealthCheck(keeper)
      this.clearStableTimer(keeper)

      const reconnect = keeper.wanted && !!conn.advanced.reconnect && !ProcessManager.shuttingDown

      if (!keeper.outageNotified || !reconnect) {
        this.notify(`'${conn.name}' (${mountPoint}) is not responding. The drive was disconnected` +
          (reconnect ? ' and will be reconnected automatically.' : '.'), 'error-icon')
      }

      keeper.outageNotified = reconnect

      if (!reconnect) {
        keeper.wanted = false
      }

      this.setStatus(conn, 'disconnecting', 'Drive not responding')

      ProcessManager.terminate(pid).then(() => {
        delete this.pidOwners[pid]

        const c = this.getConn(connUuid)

        if (!c) {
          return
        }

        c.pid = null

        this.setActiveMountPoint(c, null)

        if (keeper.wanted) {
          keeper.autoRetry = true

          this.scheduleRetry(connUuid, 'drive was not responding')
        } else {
          this.setStatus(c, 'disconnected')
        }
      })
    },

    disconnect (conn) {
      const keeper = this.getKeeper(conn.uuid)

      keeper.wanted = false
      keeper.outageNotified = false
      keeper.password = null

      this.clearRetry(keeper)
      this.clearStableTimer(keeper)
      this.stopHealthCheck(keeper)
      this.removePasswordListener(keeper)

      if (conn.status !== 'connected' || !conn.pid) {
        // only waiting for the next retry: cancel it
        this.setStatus(conn, 'disconnected')
        return
      }

      const pid = conn.pid

      this.setStatus(conn, 'disconnecting')

      ProcessManager.terminate(pid).then(() => {
        delete this.pidOwners[pid]

        const c = this.getConn(conn.uuid)

        if (c) {
          c.pid = null

          this.setActiveMountPoint(c, null)
          this.setStatus(c, 'disconnected')
        }
      })
    },

    openLocal (path) {
      remote.shell.openItem(path)
    },

    addNewConnection () {
      const window = windowManager.createNew('add-new-connection-window', '', '/index.html#add-new-connection', null, {
        height: 770,
        width: 500,
        useContentSize: true,
        frame: false,
        maximizable: false,
        minimizable: false,
        resizable: false,
        modal: true,
        parent: windowManager.get('main-window').object
      }).create()

      window.object.once('ready-to-show', () => {
        window.object.show()
      })
    },

    editConnection (conn) {
      const window = windowManager.createNew('edit-connection-window', '', `/index.html#edit-connection/${conn.uuid}`, null, {
        height: 770,
        width: 500,
        useContentSize: true,
        frame: false,
        maximizable: false,
        minimizable: false,
        resizable: false,
        modal: true,
        parent: windowManager.get('main-window').object
      }).create()

      window.object.once('ready-to-show', () => {
        window.object.show()
      })
    },

    cloneConnection (conn) {
      const connCopy = {...conn}

      const randName = Math.random().toString(30).substr(-4)

      connCopy.uuid = uuid()
      connCopy.name += ` (copy-${randName})`
      connCopy.status = 'disconnected'
      connCopy.statusMessage = ''
      connCopy.pid = null
      connCopy.activeMountPoint = null

      this.$store.dispatch('ADD_CONNECTION', connCopy)
    },

    deleteConnection (conn) {
      const keeper = this.keepers[conn.uuid]

      if (keeper) {
        keeper.wanted = false

        this.clearRetry(keeper)
        this.clearStableTimer(keeper)
        this.stopHealthCheck(keeper)
        this.removePasswordListener(keeper)

        delete this.keepers[conn.uuid]
      }

      this.$store.dispatch('DELETE_CONNECTION', conn)

      setTimeout(() => {
        if (this.connections.length === 0) {
          this.listMode = 'none'
        }

        this.updateTrayStatus()
      }, 200)
    },

    settings () {
      const window = windowManager.createNew('settings-window', '', '/index.html#settings', null, {
        height: 400,
        width: 500,
        useContentSize: true,
        frame: false,
        maximizable: false,
        minimizable: false,
        resizable: false,
        modal: true,
        parent: windowManager.get('main-window').object
      }).create()

      window.object.once('ready-to-show', () => {
        window.object.show()
      })
    },

    about () {
      const window = windowManager.createNew('about-window', '', '/index.html#about', null, {
        height: 350,
        width: 550,
        useContentSize: true,
        frame: false,
        maximizable: false,
        minimizable: false,
        resizable: false,
        modal: true,
        parent: windowManager.get('main-window').object
      }).create()

      window.object.once('ready-to-show', () => {
        window.object.show()
      })
    },

    showRunningInBackgroundNotification () {
      if (!this.runningInBackgroundNotificationShowed) {
        if (this.$store.state.Settings.settings.displayTrayMessageOnClose) {
          this.notify('Program still running in the system tray')

          this.runningInBackgroundNotificationShowed = true
        }
      }
    },

    clearVuex () {
      this.$store.dispatch('CLEAR_CONNECTIONS')
      this.$store.dispatch('RESET_SETTINGS')
    },

    notify (text, icon = 'app-icon') {
      /* eslint-disable-next-line */
      new Notification('SSHFS-Win Manager', {
        icon: __static + '/' + icon + '.png',
        body: text
      })
    },

    getConnectionByPid (pid) {
      return this.connections.find(a => a.pid === pid)
    },

    clearDebugOutput () {
      this.debugOutput = ''
    },

    copyDebugOutput () {
      clipboard.writeText(this.debugOutput)

      this.notify('Debug output copied to clipboard')
    },

    updateConnectionList () {
      this.$store.dispatch('REFRESH_CONNECTIONS', this.connections)
    },

    // Shows the state of all connections that should be connected in the tray icon/tooltip
    updateTrayStatus () {
      const relevant = this.connections.filter(c => {
        const keeper = this.keepers[c.uuid]

        return (keeper && keeper.wanted) || c.status !== 'disconnected'
      })

      let problem = false

      const lines = relevant.map(c => {
        const keeper = this.keepers[c.uuid]
        const wanted = keeper && keeper.wanted
        const label = c.activeMountPoint || (c.mountPoint === 'auto' ? c.preferredMountPoint : c.mountPoint) || ''

        if (wanted && (c.status === 'waiting' || c.status === 'disconnected' || (keeper.outageNotified && c.status !== 'connected'))) {
          problem = true
        }

        const statusLabel = {
          connected: 'connected',
          connecting: 'connecting...',
          disconnecting: 'disconnecting...',
          waiting: 'NOT CONNECTED (retrying)',
          disconnected: 'not connected'
        }[c.status] || c.status

        return `${label} ${c.name}: ${statusLabel}`
      })

      ipcRenderer.send('connection-status', {
        problem,
        tooltip: ['SSHFS-Win Manager', ...lines].join('\n')
      })
    }
  },

  computed: {
    hasConnections () {
      return this.connections.length > 0
    },

    isEditModeEnabled () {
      return this.listMode === 'edit'
    },

    isDeleteModeEnabled () {
      return this.listMode === 'delete'
    },

    isDev () {
      return process.env.NODE_ENV === 'development'
    },

    connections () {
      return this.$store.state.Data.connections
    },

    appSettings () {
      return this.$store.state.Settings.settings
    }
  },

  data () {
    return {
      listMode: 'none',
      runningInBackgroundNotificationShowed: false,
      debugOutput: ''
    }
  },

  created () {
    // runtime state, intentionally not reactive (holds timers)
    this.keepers = {}
    this.pidOwners = {}
    this.dirtyUuids = new Set()
    this.persistQueued = false
  },

  mounted () {
    const originalConsoleLog = console.log.bind(console)

    console.log = (...args) => {
      if (this.appSettings.showDebugPanel) {
        const data = args.join(' ').trim()

        if (!data.match(/\[?\d{5}\]?/gm)) {
          this.debugOutput += '\n' + data

          this.$nextTick().then(() => {
            this.$refs.debugOutput.scrollTop = this.$refs.debugOutput.scrollHeight
          })
        }
      }

      originalConsoleLog(...args)
    }

    this.connections.forEach(conn => {
      conn.status = 'disconnected'
      conn.pid = null

      this.$set(conn, 'statusMessage', '')
      this.setActiveMountPoint(conn, null)

      this.persist(conn)
    })

    ProcessManager.on('not-found', pid => {
      const connUuid = this.pidOwners[pid]

      delete this.pidOwners[pid]

      const conn = connUuid ? this.getConn(connUuid) : this.getConnectionByPid(pid)

      if (!conn) {
        return
      }

      const keeper = this.getKeeper(conn.uuid)

      this.stopHealthCheck(keeper)
      this.clearStableTimer(keeper)

      conn.pid = null

      this.setActiveMountPoint(conn, null)

      if (keeper.wanted && conn.advanced.reconnect && !ProcessManager.shuttingDown) {
        keeper.autoRetry = true

        if (!keeper.outageNotified) {
          keeper.outageNotified = true

          this.notify(`'${conn.name}' lost its connection. Reconnecting automatically...`, 'error-icon')
        }

        this.scheduleRetry(conn.uuid, 'connection lost')
      } else {
        keeper.wanted = false

        this.setStatus(conn, 'disconnected')

        this.notify(`'${conn.name}' was disconnected due to a connection error.\nCheck your internet connection`, 'error-icon')
      }
    })

    ProcessManager.on('shutdown', () => {
      Object.keys(this.keepers).forEach(connUuid => {
        const keeper = this.keepers[connUuid]

        keeper.wanted = false

        this.clearRetry(keeper)
        this.clearStableTimer(keeper)
        this.stopHealthCheck(keeper)
      })
    })

    // The network came back (e.g. computer started without internet): retry right away
    window.addEventListener('online', () => {
      setTimeout(() => {
        this.retryWaitingConnections('network available')
      }, NETWORK_CHANGE_RETRY_DELAY)
    })

    // After sleep/hibernate connections are often dead: retry and check mounts right away
    ipcRenderer.on('system-resumed', () => {
      setTimeout(() => {
        this.retryWaitingConnections('system resumed')
        this.checkConnectedNow()
      }, NETWORK_CHANGE_RETRY_DELAY)
    })

    // start last, after all handlers are registered; one failing connection must not keep
    // the others from starting
    this.connections.forEach(conn => {
      if (conn.advanced.connectOnStartup) {
        try {
          // auto = true: keep retrying until the first connection succeeds (e.g. no network at boot)
          this.connect(conn, true)
        } catch (error) {
          console.log(`{${conn.uuid}}`, 'could not start connection:', error && error.message)
        }
      }
    })
  }
}
</script>

<style lang="less" scoped>
.wrap {
  padding: 0;
  display: flex;

  .left {
    @debug-panel-height: 200px;

    flex: 1;
    height: calc(100vh - 32px);
    position: relative;

    .connection-list {
      height: 100%;
      overflow: auto;

      &.has-debug-panel {
        height: calc(100% - @debug-panel-height);
      }

      .no-data {
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        text-align: center;
        color: fade(contrast(@main-color), 20%);
      }
    }

    .debug-panel {
      position: relative;
      height: @debug-panel-height;
      border-top: 1px solid lighten(@main-color, 1%);

      .title {
        font-size: 10pt;
        color: fade(contrast(@main-color), 30%);
        padding: 10px;
      }

      .debug-actions {
        position: absolute;
        top: 7px;
        right: 10px;

        button {
          margin-left: 3px;
          width: 25px;
          height: 25px;
          border: none;
          border-radius: 100%;
          padding: 4px;
          background: fade(contrast(@main-color), 5%);
          cursor: pointer;
          outline: none;

          &:hover {
            background: @primary-color;
          }

          &:active {
            background: darken(@primary-color, 5%);
          }

          svg {
            fill: contrast(@main-color);
          }
        }
      }

      textarea {
        width: 100%;
        height: calc(100% - 38px);
        background: transparent;
        border: none;
        font-family: 'Consolas', 'Courier New', Courier, monospace;
        padding: 10px;
        color: #2FFF54;
        outline: none;
        resize: none;
      }
    }
  }

  .right {
    position: relative;
    width: 200px;
    background: lighten(@main-color, 3%);
    padding: 15px;

    .bottom-actions {
      position: absolute;
      bottom: 12px;
      left: 15px;
      right: 15px;
    }

    button {
      width: 100%;
    }

    .sep {
      width: 100%;
      border-bottom: 1px solid fade(contrast(@main-color), 5%);
      margin-bottom: 5px;
    }
  }
}

.hide-dragging-item {
  opacity: 0;
}
.highlight-item {
  border: 1px solid @primary-color;
}
</style>
