// Isolated auth.json persistence & JWT claim helpers for OpenAI Codex accounts.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../../common/atomic-write.ts'
import type { CodexAuthMode } from '../../common/codex-types.ts'

export interface CodexTokens {
  id_token?: string
  access_token?: string
  refresh_token?: string
  account_id?: string
}

export interface CodexAuthFile {
  auth_mode?: string
  OPENAI_API_KEY?: string | null
  tokens?: CodexTokens
  last_refresh?: string
}

export interface CodexJwtClaims {
  email?: string
  exp?: number
  chatgptAccountId?: string
  planType?: string
}

export function defaultCodexPoolDir(): string {
  return join(homedir(), '.dsh', 'codex-accounts')
}

export function systemCodexDir(): string {
  const envHome = process.env.CODEX_HOME?.trim()
  return envHome ? envHome : join(homedir(), '.codex')
}

export function authFilePath(dir: string): string {
  return join(dir, 'auth.json')
}

export function readCodexAuth(dir: string): CodexAuthFile | null {
  try {
    const p = authFilePath(dir)
    if (!existsSync(p)) return null
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as CodexAuthFile
    if (!parsed || typeof parsed !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

export function writeCodexAuth(dir: string, data: CodexAuthFile): void {
  mkdirSync(dir, { recursive: true })
  writeFileAtomicSync(authFilePath(dir), JSON.stringify(data, null, 2) + '\n', 0o600)
}

export function decodeJwtClaims(jwt?: string): CodexJwtClaims {
  if (!jwt || typeof jwt !== 'string') return {}
  const parts = jwt.split('.')
  if (parts.length < 2) return {}
  try {
    const json = Buffer.from(parts[1]!, 'base64url').toString('utf8')
    const payload = JSON.parse(json) as Record<string, unknown>
    const authNs = payload['https://api.openai.com/auth'] as Record<string, unknown> | undefined
    return {
      email: typeof payload.email === 'string' ? payload.email : undefined,
      exp: typeof payload.exp === 'number' ? payload.exp : undefined,
      chatgptAccountId: typeof authNs?.chatgpt_account_id === 'string' ? authNs.chatgpt_account_id : undefined,
      planType: typeof authNs?.chatgpt_plan_type === 'string' ? authNs.chatgpt_plan_type : undefined,
    }
  } catch {
    return {}
  }
}

export function detectAuthMode(auth: CodexAuthFile | null): CodexAuthMode | null {
  if (!auth) return null
  if (auth.tokens?.access_token) return 'chatgpt'
  if (typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim() !== '') return 'api-key'
  return null
}

export function isAccessTokenExpiring(auth: CodexAuthFile | null, bufferSec = 120): boolean {
  const token = auth?.tokens?.access_token
  if (!token) return true
  const claims = decodeJwtClaims(token)
  if (typeof claims.exp !== 'number') return false
  return Date.now() / 1000 >= claims.exp - bufferSec
}
