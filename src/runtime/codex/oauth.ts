// OpenAI Codex / ChatGPT OAuth PKCE flow + automatic token refresh + API key onboarding.
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { CodexAccount, CodexAuthFlowState } from '../../common/codex-types.ts'
import {
  decodeJwtClaims,
  detectAuthMode,
  isAccessTokenExpiring,
  readCodexAuth,
  writeCodexAuth,
  type CodexAuthFile,
} from '../../domain/codex/auth-files.ts'
import type { CodexPoolManager } from '../../domain/codex/store.ts'
import { codexFetch } from './net.ts'

export const OPENAI_OAUTH_ISSUER = 'https://auth.openai.com'
export const OPENAI_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const OPENAI_OAUTH_PORT = 1455
export const OPENAI_OAUTH_REDIRECT_URI = `http://localhost:${OPENAI_OAUTH_PORT}/auth/callback`

interface PendingFlow {
  flowId: string
  verifier: string
  state: string
  alias?: string
  proxyUrl?: string
  targetAccountId?: string
  server: Server | null
  status: CodexAuthFlowState
  timer: ReturnType<typeof setTimeout>
}

interface TokenEndpointResponse {
  access_token?: string
  refresh_token?: string
  id_token?: string
  error?: string
  error_description?: string
}

function generatePkce(): { verifier: string; challenge: string; state: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomBytes(16).toString('base64url')
  return { verifier, challenge, state }
}

export function buildOpenAiAuthUrl(challenge: string, state: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: OPENAI_OAUTH_CLIENT_ID,
    redirect_uri: OPENAI_OAUTH_REDIRECT_URI,
    scope: 'openid profile email offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    state,
  })
  return `${OPENAI_OAUTH_ISSUER}/oauth/authorize?${params.toString()}`
}

export function extractAuthCode(rawInput: string): { code: string; state?: string } | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null
  if (trimmed.includes('://') || trimmed.includes('code=')) {
    try {
      const normalized = trimmed.startsWith('http') ? trimmed : `http://localhost/?${trimmed.replace(/^\?/, '')}`
      const u = new URL(normalized)
      const code = u.searchParams.get('code')?.trim()
      const state = u.searchParams.get('state')?.trim() || undefined
      if (code) return { code, state }
    } catch {
      // fall through to bare code
    }
  }
  return { code: trimmed }
}

async function exchangeAuthCode(
  code: string,
  verifier: string,
  proxyUrl?: string,
  accountScope?: string,
): Promise<TokenEndpointResponse> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: OPENAI_OAUTH_REDIRECT_URI,
    client_id: OPENAI_OAUTH_CLIENT_ID,
    code_verifier: verifier,
  })
  const res = await codexFetch(
    `${OPENAI_OAUTH_ISSUER}/oauth/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
    },
    { proxyUrl, accountScope, timeoutMs: 20_000 },
  )
  const json = (await res.json().catch(() => ({}))) as TokenEndpointResponse
  if (!res.ok || !json.access_token) {
    throw new Error(json.error_description || json.error || `Token exchange failed (HTTP ${res.status})`)
  }
  return json
}

export async function refreshCodexTokens(
  account: CodexAccount,
  pool: CodexPoolManager,
  proxyFallback?: string,
): Promise<CodexAuthFile> {
  const current = readCodexAuth(account.dir)
  const refreshToken = current?.tokens?.refresh_token
  if (!refreshToken) {
    pool.markAuthRequired(account.id, 'Missing refresh_token — please sign in again')
    throw new Error('Missing refresh_token')
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: OPENAI_OAUTH_CLIENT_ID,
  })
  const proxyUrl = account.proxyUrl || proxyFallback
  const res = await codexFetch(
    `${OPENAI_OAUTH_ISSUER}/oauth/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
    },
    { proxyUrl, accountScope: account.id, timeoutMs: 20_000 },
  )
  const json = (await res.json().catch(() => ({}))) as TokenEndpointResponse
  if (!res.ok || !json.access_token) {
    const msg = json.error_description || json.error || `Token refresh failed (HTTP ${res.status})`
    if (res.status === 400 || res.status === 401) {
      pool.markAuthRequired(account.id, msg)
    }
    throw new Error(msg)
  }
  const nextAuth: CodexAuthFile = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: json.id_token ?? current?.tokens?.id_token,
      access_token: json.access_token,
      refresh_token: json.refresh_token ?? refreshToken,
      account_id: current?.tokens?.account_id ?? decodeJwtClaims(json.id_token).chatgptAccountId,
    },
    last_refresh: new Date().toISOString(),
  }
  writeCodexAuth(account.dir, nextAuth)
  return nextAuth
}

export interface ResolvedCodexCredential {
  authMode: 'chatgpt' | 'api-key'
  accessToken: string
  chatgptAccountId?: string
}

export async function resolveCodexCredential(
  account: CodexAccount,
  pool: CodexPoolManager,
  opts: { proxyFallback?: string; forceRefresh?: boolean } = {},
): Promise<ResolvedCodexCredential> {
  let auth = readCodexAuth(account.dir)
  const mode = detectAuthMode(auth)
  if (!mode || !auth) {
    pool.markAuthRequired(account.id, 'No auth.json found — please sign in')
    throw new Error(`No credentials found for Codex account ${account.alias}`)
  }
  if (mode === 'api-key') {
    return { authMode: 'api-key', accessToken: auth.OPENAI_API_KEY!.trim() }
  }
  if (opts.forceRefresh || isAccessTokenExpiring(auth)) {
    auth = await refreshCodexTokens(account, pool, opts.proxyFallback)
  }
  const claims = decodeJwtClaims(auth.tokens?.id_token)
  return {
    authMode: 'chatgpt',
    accessToken: auth.tokens!.access_token!,
    chatgptAccountId: auth.tokens?.account_id ?? account.chatgptAccountId ?? claims.chatgptAccountId,
  }
}

export class CodexAuthFlow {
  private active: PendingFlow | null = null
  private readonly completed = new Map<string, CodexAuthFlowState>()

  constructor(
    private readonly pool: CodexPoolManager,
    private readonly getDefaultProxy: () => string | undefined,
    private readonly onAccountAdded?: (accountId: string) => void,
  ) {}

  async begin(opts: { alias?: string; proxyUrl?: string; accountId?: string } = {}): Promise<CodexAuthFlowState> {
    await this.cancel()
    const { verifier, challenge, state } = generatePkce()
    const flowId = `codex_flow_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    const authUrl = buildOpenAiAuthUrl(challenge, state)
    const status: CodexAuthFlowState = { flowId, phase: 'waiting', authUrl, callbackListening: false }

    const timer = setTimeout(() => {
      if (this.active?.flowId === flowId) void this.cancel(flowId)
    }, 10 * 60_000)
    timer.unref?.()

    const flow: PendingFlow = {
      flowId,
      verifier,
      state,
      alias: opts.alias,
      proxyUrl: opts.proxyUrl?.trim() || undefined,
      targetAccountId: opts.accountId,
      server: null,
      status,
      timer,
    }
    this.active = flow
    await this.tryStartCallbackServer(flow)
    return { ...flow.status }
  }

  private tryStartCallbackServer(flow: PendingFlow): Promise<void> {
    return new Promise((resolve) => {
      const server = createServer((req, res) => {
        const url = new URL(req.url || '/', `http://localhost:${OPENAI_OAUTH_PORT}`)
        if (url.pathname !== '/auth/callback') {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        const err = url.searchParams.get('error')
        if (err || !code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h3>Sign-in failed. You can close this tab.</h3>')
          return
        }
        if (state && state !== flow.state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h3>State mismatch. Please retry from ZadLoop.</h3>')
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<h2>ChatGPT account connected!</h2><p>You can close this tab and return to ZadLoop.</p>')
        void this.finishWithCode(flow, code)
      })
      server.once('error', () => {
        flow.server = null
        flow.status.callbackListening = false
        resolve()
      })
      server.listen(OPENAI_OAUTH_PORT, '127.0.0.1', () => {
        flow.server = server
        flow.status.callbackListening = true
        resolve()
      })
    })
  }

  private closeFlow(flow: PendingFlow): void {
    clearTimeout(flow.timer)
    if (flow.server) {
      try { flow.server.close() } catch { /* ignore */ }
      flow.server = null
    }
  }

  private async finishWithCode(flow: PendingFlow, code: string): Promise<CodexAuthFlowState> {
    if (flow.status.phase === 'done' || flow.status.phase === 'exchanging') {
      return { ...flow.status }
    }
    flow.status.phase = 'exchanging'
    try {
      const proxyUrl = flow.proxyUrl || this.getDefaultProxy()
      const tokens = await exchangeAuthCode(code, flow.verifier, proxyUrl, flow.targetAccountId)
      const claims = decodeJwtClaims(tokens.id_token)
      const existing = flow.targetAccountId ? this.pool.getAccount(flow.targetAccountId) : undefined
      const accountId = existing?.id ?? `codex_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const dir = existing?.dir ?? this.pool.createAccountDir(accountId)

      writeCodexAuth(dir, {
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens: {
          id_token: tokens.id_token,
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
          account_id: claims.chatgptAccountId,
        },
        last_refresh: new Date().toISOString(),
      })

      const saved = this.pool.upsertAccount({
        id: accountId,
        alias: flow.alias,
        email: claims.email,
        chatgptAccountId: claims.chatgptAccountId,
        planType: claims.planType,
        authMode: 'chatgpt',
        dir,
        proxyUrl: flow.proxyUrl,
      })

      flow.status = {
        flowId: flow.flowId,
        phase: 'done',
        accountId: saved.id,
        email: saved.email,
      }
      this.completed.set(flow.flowId, flow.status)
      this.closeFlow(flow)
      if (this.active?.flowId === flow.flowId) this.active = null
      this.onAccountAdded?.(saved.id)
      return { ...flow.status }
    } catch (err) {
      flow.status = {
        flowId: flow.flowId,
        phase: 'failed',
        authUrl: flow.status.authUrl,
        error: err instanceof Error ? err.message : String(err),
      }
      this.completed.set(flow.flowId, flow.status)
      this.closeFlow(flow)
      if (this.active?.flowId === flow.flowId) this.active = null
      return { ...flow.status }
    }
  }

  async complete(rawInput: string, flowId?: string): Promise<CodexAuthFlowState> {
    const flow = this.active
    if (!flow || (flowId && flow.flowId !== flowId)) {
      const done = flowId ? this.completed.get(flowId) : undefined
      if (done) return { ...done }
      return { flowId: flowId ?? '', phase: 'failed', error: 'No active sign-in flow' }
    }
    const extracted = extractAuthCode(rawInput)
    if (!extracted) {
      return { ...flow.status, error: 'Invalid callback URL or authorization code' }
    }
    return this.finishWithCode(flow, extracted.code)
  }

  getState(flowId?: string): CodexAuthFlowState | null {
    if (this.active && (!flowId || this.active.flowId === flowId)) {
      return { ...this.active.status }
    }
    if (flowId && this.completed.has(flowId)) {
      return { ...this.completed.get(flowId)! }
    }
    return null
  }

  async cancel(flowId?: string): Promise<void> {
    if (!this.active) return
    if (flowId && this.active.flowId !== flowId) return
    const flow = this.active
    this.active = null
    flow.status.phase = 'cancelled'
    this.closeFlow(flow)
  }

  addApiKeyAccount(opts: { alias?: string; apiKey: string; proxyUrl?: string }): CodexAccount {
    const trimmedKey = opts.apiKey.trim()
    if (!trimmedKey) throw new Error('API key is required')
    const id = `codex_key_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    const dir = this.pool.createAccountDir(id)
    writeCodexAuth(dir, {
      auth_mode: 'api_key',
      OPENAI_API_KEY: trimmedKey,
      last_refresh: new Date().toISOString(),
    })
    return this.pool.upsertAccount({
      id,
      alias: opts.alias?.trim() || `OpenAI API Key (${trimmedKey.slice(0, 7)}...)`,
      planType: 'api',
      authMode: 'api-key',
      dir,
      proxyUrl: opts.proxyUrl,
    })
  }

  dispose(): void {
    void this.cancel()
  }
}
