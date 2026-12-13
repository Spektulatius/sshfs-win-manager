import { defineStore } from 'pinia'
import { ref } from 'vue'

import { ConnectionState } from '../shared/connection'

/**
 * Live connection states reported by the main process (which owns the sshfs processes).
 * Not persisted.
 */
export const useRuntimeStore = defineStore('runtime', () => {
  const states = ref<Record<string, ConnectionState>>({})

  function apply(list: ConnectionState[]): void {
    states.value = Object.fromEntries(list.map((state) => [state.id, state]))
  }

  function get(connectionId: string): ConnectionState {
    return (
      states.value[connectionId] ?? {
        id: connectionId,
        status: 'disconnected',
        statusMessage: '',
        activeMountPoint: null,
        passwordRequired: false
      }
    )
  }

  function init(): void {
    window.electronAPI.onConnectionStates(apply)

    void window.electronAPI.getConnectionStates().then(apply)
  }

  return {
    states,
    get,
    init
  }
})
