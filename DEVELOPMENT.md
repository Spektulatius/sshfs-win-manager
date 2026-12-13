# Development setup (Windows) – SSHFS-Win Manager 2.x

Stack: Electron 33, Vue 3, Vite, TypeScript, Pinia. Requires **Node.js 20 or newer** (22 LTS recommended).

## Prerequisites

1. Git: https://git-scm.com/download/win
2. nvm-windows: `winget install CoreyButler.NVMforWindows`, then in a new terminal:

   ```
   nvm install 22
   nvm use 22      # needs admin rights (switches the global node symlink)
   ```

3. WinFsp and SSHFS-Win (runtime): `winget install WinFsp.WinFsp` and `winget install SSHFS-Win.SSHFS-Win`

## Commands

```
npm ci
npm run app:dev      # Vite dev server + Electron with hot reload
npm run vite:build   # type-check (vue-tsc) and build the renderer
npx eslint src       # lint
npm run app:build    # installer: build/sshfs-win-manager-setup-v<version>.exe
npx electron-builder --dir   # unpacked app only (after vite:build and tsc, in this order)
```

`electron-builder` may fail on Windows with "Cannot create symbolic link" while extracting
`winCodeSign` (macOS symlinks in the archive, needs Developer Mode). Either enable Windows Developer
Mode, or extract the archive once manually to
`%LOCALAPPDATA%\electron-builder\Cache\winCodeSign\winCodeSign-2.6.0` (errors about darwin symlinks
can be ignored).

## Architecture

- `src/electron/main/` – main process: owns everything that touches the system
  - `connection-manager.ts` – desired state per connection, retries with backoff, reconnect on
    connection loss, network/resume triggers, mount health checks, tray status, notifications
  - `process-manager.ts` – tracks sshfs processes (timeouts, exit detection, kill on quit)
  - `sshfs-process.ts` – sshfs command line, drive letter detection, orphan cleanup, probes
  - `config-store.ts` – persisted stores in `%APPDATA%\sshfs-win-manager-2\data` (connections are
    encrypted with DPAPI via `safeStorage`)
  - `migration-v1.ts` – imports connections/settings of SSHFS-Win Manager 1.x on first start
- `src/electron/preload/` – the only bridge between UI and main process (`window.electronAPI`)
- `src/` – Vue UI; live connection states come from the main process (`store/runtime.ts`)

## Testing without touching real data

Set `SSHFS_WIN_MANAGER_APPDATA` to an empty folder: all data (including the 1.x data that would be
imported) is then read from and written to that folder instead of `%APPDATA%`.

```
$env:SSHFS_WIN_MANAGER_APPDATA = "$env:TEMP\sshfswm-test"
& ".\build\win-unpacked\SSHFS-Win Manager.exe"
```

Test cases for connection reliability: start without network and connect it later; disconnect the
network for ~2 minutes while mounted; occupy the drive letter first (`subst X: C:\Temp`); sleep and
resume; quit while a connection is still connecting (no sshfs.exe may survive).
