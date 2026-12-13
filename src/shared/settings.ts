export type ThemeSource = 'system' | 'light' | 'dark'

export interface Settings {
  sshfsBin: string
  startupWithOS: boolean
  processStatusCheckInterval: number
  theme: ThemeSource
  /** Periodically check mounted drives and remount the ones that stop responding */
  healthCheck?: boolean
}
