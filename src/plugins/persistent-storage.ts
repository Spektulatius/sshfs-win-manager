import { PiniaPluginContext } from 'pinia'

declare module 'pinia' {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  export interface DefineStoreOptionsBase<S, Store> {
    usePersistentStorage?: boolean
    useSafePersistentStorage?: boolean
  }
}

export const persistentStorage = ({ store, options }: PiniaPluginContext) => {
  const safe = options.useSafePersistentStorage === true

  if (!safe && options.usePersistentStorage !== true) return

  const load = safe ? window.electronAPI.loadSafeData : window.electronAPI.loadData
  const save = safe ? window.electronAPI.storeSafeData : window.electronAPI.storeData

  load(store.$id)
    .then((data) => {
      if (data !== '') {
        store.$patch(JSON.parse(data))
      }

      // save changes only once the stored data was loaded: otherwise the first change would
      // overwrite the file with the defaults
      store.$subscribe((mutation, state) => {
        void save(store.$id, safe ? JSON.stringify(state) : JSON.stringify(state, null, 2))
      })
    })
    .catch((error) => {
      // keep the stored file untouched (it may only be unreadable right now)
      console.error(`could not load '${store.$id}', changes will not be saved:`, error)
    })
}
