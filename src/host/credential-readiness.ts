import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ManagedAccount } from '../common/pool-types.ts'

/** Read-only host capability: never recover backups, refresh tokens or touch the OS slot. */
export function isStoredCredentialReady(
  account: ManagedAccount,
  platform: NodeJS.Platform = process.platform,
  readCredential: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): boolean {
  // Match credential-slot's primary semantics. An isolated account promoted to
  // primaryAccountId still needs its own file; the system account can use the OS.
  if (platform !== 'win32' || account.systemHome || !account.dir) return true
  try {
    return readCredential(join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')).trim().length > 0
  } catch {
    return false
  }
}
