# Development setup (Windows)

The project uses an old toolchain (electron-vue boilerplate, Electron 3, webpack 4,
babel 6, node-sass 5, npm lockfile v1). It only builds with **Node.js 14** (npm 6).
Newer Node versions fail (node-sass bindings, webpack 4 / OpenSSL 3).

## Prerequisites

1. Git: https://git-scm.com/download/win
2. nvm-windows (to switch Node versions): `winget install CoreyButler.NVMforWindows`
   (or https://github.com/coreybutler/nvm-windows/releases), then open a new terminal.
3. Node.js 14:

   ```
   nvm install 14.21.3
   nvm use 14.21.3
   node -v   # v14.21.3
   npm -v    # 6.14.x
   ```

4. SSHFS-Win and WinFsp (runtime dependency, needed to test connections):
   `winget install WinFsp.WinFsp` and `winget install SSHFS-Win.SSHFS-Win`

## Build & run

```
npm ci              # install exactly what package-lock.json pins (runs lint:fix afterwards)
npm run dev         # start in development mode with hot reload
npm run lint        # eslint (standard)
npm run build       # installer: build/sshfs-win-manager-setup-v<version>.exe
npm run build:dir   # unpacked app only: build/win-unpacked/
```

## Testing connection reliability

- Boot / start the app without network, connect the network later: the drive must mount
  within a few seconds after the network is available.
- Disconnect the network for ~2 minutes while mounted: the tray icon turns into a warning,
  the drive is removed and remounted once the network is back.
- Occupy the drive letter first (`subst X: C:\Temp`, remove with `subst X: /d`), with and
  without "Use another free drive letter if this one is in use".
- Sleep / resume the computer while mounted.
- Enable "Show debug panel" in the settings to follow retries and health checks.
