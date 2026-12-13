import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Resolves a file of the `public` folder: in a build it is copied next to index.html
 * (dist/), in development it is still in public/.
 */
export function assetPath(name: string): string {
  const candidates = [
    // dist/electron/electron/main -> dist/
    join(__dirname, '../../..', name),
    // dist/electron/electron/main -> public/
    join(__dirname, '../../../../public', name)
  ]

  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}
