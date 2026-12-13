const state = {
  settings: {
    sshfsBinary: 'C:\\Program Files\\SSHFS-Win\\bin\\sshfs.exe',
    startupWithOS: true,
    displayTrayMessageOnClose: true,
    processTrackTimeout: 15,
    showDebugPanel: false,
    healthCheck: true
  }
}

const mutations = {
  UPDATE_SETTINGS (state, payload) {
    state.settings = payload
  },

  RESET_SETTINGS (state) {
    state.settings = {
      sshfsBinary: 'C:\\Program Files\\SSHFS-Win\\bin\\sshfs.exe',
      startupWithOS: true,
      displayTrayMessageOnClose: true,
      processTrackTimeout: 15,
      showDebugPanel: false,
      healthCheck: true
    }
  },

  MIGRATE_SETTINGS (state) {
    if (state.settings.healthCheck === undefined) {
      state.settings = { ...state.settings, healthCheck: true }
    }
  }
}

const actions = {
  UPDATE_SETTINGS ({ commit }, payload) {
    commit('UPDATE_SETTINGS', payload)
  },

  RESET_SETTINGS ({ commit }) {
    commit('RESET_SETTINGS')
  },

  APPLY_SETTINGS_MIGRATIONS ({ commit }) {
    commit('MIGRATE_SETTINGS')
  }
}

export default {
  state,
  mutations,
  actions
}
