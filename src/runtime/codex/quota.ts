// Quota fetching & response-header parsing for OpenAI Codex / ChatGPT accounts.
import type { CodexAccount, CodexQuotaInfo, CodexQuotaWindow } from '../../common/codex-types.ts'
import type { CodexPoolManager } from '../../domain/codex/store.ts'
import { codexFetch } from './net.ts'
import { resolveCodexCredential } from './oauth.ts'

const WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const CODEX_UA = 'codex_cli_rs/0.156.0'

interface WhamWindowPayload {
  used_percent?: number
  limit_window_seconds?: number
  reset_after_seconds?: number
  reset_at?: number
}

interface WhamUsagePayload {
  email?: string
  plan_type?: string
  rate_limit?: {
    allowed?: boolean
    limit_reached?: boolean
    primary_window?: WhamWindowPayload | null
    secondary_window?: WhamWindowPayload | null
  }
}

function toWindow(raw?: WhamWindowPayload | null, defaultMinutes = 300): CodexQuotaWindow | undefined {
  if (!raw || typeof raw.used_percent !== 'number') return undefined
  const usedPercent = Math.max(0, Math.min(100, raw.used_percent))
  const windowMinutes = typeof raw.limit_window_seconds === 'number' && raw.limit_window_seconds > 0
    ? Math.round(raw.limit_window_seconds / 60)
    : defaultMinutes
  return {
    usedPercent,
    remainingFraction: Math.max(0, Math.min(1, (100 - usedPercent) / 100)),
    windowMinutes,
    resetAfterSeconds: typeof raw.reset_after_seconds === 'number' ? raw.reset_after_seconds : undefined,
    resetAt: typeof raw.reset_at === 'number' ? new Date(raw.reset_at * 1000).toISOString() : undefined,
  }
}

export function parseCodexQuotaHeaders(headers: Headers): CodexQuotaInfo | null {
  const pUsed = headers.get('x-codex-primary-used-percent')
  const sUsed = headers.get('x-codex-secondary-used-percent')
  if (pUsed === null && sUsed === null) return null

  const parseWin = (prefix: string, defMin: number): CodexQuotaWindow | undefined => {
    const usedRaw = headers.get(`x-codex-${prefix}-used-percent`)
    if (usedRaw === null) return undefined
    const usedPercent = Number(usedRaw)
    if (!Number.isFinite(usedPercent)) return undefined
    const winMin = Number(headers.get(`x-codex-${prefix}-window-minutes`)) || defMin
    const resetAtSec = Number(headers.get(`x-codex-${prefix}-reset-at`))
    const resetAfter = Number(headers.get(`x-codex-${prefix}-reset-after-seconds`))
    return {
      usedPercent: Math.max(0, Math.min(100, usedPercent)),
      remainingFraction: Math.max(0, Math.min(1, (100 - usedPercent) / 100)),
      windowMinutes: winMin,
      resetAt: Number.isFinite(resetAtSec) && resetAtSec > 0 ? new Date(resetAtSec * 1000).toISOString() : undefined,
      resetAfterSeconds: Number.isFinite(resetAfter) ? resetAfter : undefined,
    }
  }

  const primary = parseWin('primary', 300)
  const secondary = parseWin('secondary', 10080)
  return {
    primary,
    secondary,
    planType: headers.get('x-codex-plan-type') || undefined,
    limitReached: (primary !== undefined && primary.remainingFraction <= 0) || (secondary !== undefined && secondary.remainingFraction <= 0),
    updatedAt: Date.now(),
  }
}

export class CodexQuotaService {
  private readonly inFlight = new Map<string, Promise<CodexQuotaInfo | null>>()

  constructor(
    private readonly pool: CodexPoolManager,
    private readonly getDefaultProxy: () => string | undefined,
  ) {}

  getRefreshingIds(): string[] {
    return [...this.inFlight.keys()]
  }

  async refreshAccount(accountId: string): Promise<CodexQuotaInfo | null> {
    const existing = this.inFlight.get(accountId)
    if (existing) return existing
    const p = this.doRefreshAccount(accountId).finally(() => {
      this.inFlight.delete(accountId)
    })
    this.inFlight.set(accountId, p)
    return p
  }

  private async doRefreshAccount(accountId: string): Promise<CodexQuotaInfo | null> {
    const acc = this.pool.getAccount(accountId)
    if (!acc) return null
    if (acc.authMode === 'api-key') {
      const info: CodexQuotaInfo = { planType: 'api', updatedAt: Date.now() }
      this.pool.updateQuota(acc.id, info, { planType: 'api' })
      return info
    }
    return this.fetchWhamUsage(acc, false)
  }

  private async fetchWhamUsage(acc: CodexAccount, retried: boolean): Promise<CodexQuotaInfo | null> {
    const proxyUrl = acc.proxyUrl || this.getDefaultProxy()
    try {
      const cred = await resolveCodexCredential(acc, this.pool, {
        proxyFallback: proxyUrl,
        forceRefresh: retried,
      })
      const headers: Record<string, string> = {
        Authorization: `Bearer ${cred.accessToken}`,
        Accept: 'application/json',
        'User-Agent': CODEX_UA,
      }
      if (cred.chatgptAccountId) headers['ChatGPT-Account-Id'] = cred.chatgptAccountId

      const res = await codexFetch(WHAM_USAGE_URL, { headers }, { proxyUrl, accountScope: acc.id, timeoutMs: 15_000 })
      if (res.status === 401 && !retried) {
        return this.fetchWhamUsage(acc, true)
      }
      if (res.status === 401 || res.status === 403) {
        this.pool.markAuthRequired(acc.id, `Auth rejected (HTTP ${res.status})`)
        return null
      }
      if (!res.ok) {
        const prev = acc.quota
        const info: CodexQuotaInfo = {
          ...(prev ?? {}),
          updatedAt: Date.now(),
          unavailableReason: `HTTP ${res.status}`,
        }
        this.pool.updateQuota(acc.id, info)
        return info
      }
      const data = (await res.json()) as WhamUsagePayload
      const info: CodexQuotaInfo = {
        primary: toWindow(data.rate_limit?.primary_window, 300),
        secondary: toWindow(data.rate_limit?.secondary_window, 10080),
        planType: data.plan_type,
        limitReached: data.rate_limit?.limit_reached === true || data.rate_limit?.allowed === false,
        updatedAt: Date.now(),
      }
      this.pool.updateQuota(acc.id, info, { email: data.email, planType: data.plan_type })
      return info
    } catch (err) {
      const info: CodexQuotaInfo = {
        ...(acc.quota ?? {}),
        updatedAt: Date.now(),
        unavailableReason: err instanceof Error ? err.message : String(err),
      }
      this.pool.updateQuota(acc.id, info)
      return info
    }
  }

  async refreshAll(): Promise<void> {
    const accounts = this.pool.getAccounts().filter((a) => a.enabled)
    await Promise.allSettled(accounts.map((a) => this.refreshAccount(a.id)))
  }
}
