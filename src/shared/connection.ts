export interface ConnectionOption {
  id: string
  key: string
  value: string
}

export interface Connection {
  id: string
  name: string
  host: string
  port: string
  username: string
  authMethod: 'password' | 'request-password' | 'key' | 'key-file' | 'agent'
  password: string
  key: string
  keyFile: string
  keyPassphrase: string
  remotePath: string
  automaticMountPoint: boolean
  mountPoint: string
  connectOnStartup: boolean
  /** Reconnect automatically when the connection is lost */
  reconnect?: boolean
  /** Use another free drive letter if the configured one is in use */
  fallbackMountPoint?: boolean
  options: ConnectionOption[]
  /** Use only the options above instead of the default sshfs options (1.x "custom params") */
  replaceDefaultOptions?: boolean
  /** @deprecated the live state comes from the main process (ConnectionState) */
  status: 'connected' | 'connecting' | 'disconnected'
}

export type ConnectionStatus =
  'connected' | 'connecting' | 'disconnecting' | 'waiting' | 'disconnected'

/** Live state of a connection, owned by the main process */
export interface ConnectionState {
  id: string
  status: ConnectionStatus
  /** Human readable detail, e.g. why and when the next attempt happens */
  statusMessage: string
  /** Drive letter the connection is currently mounted on */
  activeMountPoint: string | null
  /** The connection waits for the user to enter its password */
  passwordRequired: boolean
}
