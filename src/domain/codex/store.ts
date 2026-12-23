// CodexPoolManager: multi-account pool, priority ordering, cooldowns, and
// sticky/round-robin scheduling for OpenAI Codex (ChatGPT OAuth + API Key).
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../../common/atomic-write.ts'
import {
  CODEX_PRIMARY_ACCOUNT_ID,
  type CodexAccount,
  type CodexAuthMode,
  type CodexPoolData,
  type CodexPoolMode,
  type CodexQuotaInfo,
} from '../../common/codex-types.ts'
import {
  decodeJwtClaims,
  defaultCodexPoolDir,
  detectAuthMode,
  readCodexAuth,
  systemCodexDir,
} from './auth-files.ts'

export class CodexPoolManager {
  private data: CodexPoolData
  private readonly baseDir: string
  private readonly sysDir: string

  constructor(baseDir = defaultCodexPoolDir(), sysDir = systemCodexDir()) {
    this.baseDir = baseDir
    this.sysDir = sysDir
    this.data = this.load()
    this.dedupeAccounts()
    this.syncPrimaryFromSystem()
    this.persist()
  }

  private poolPath(): string {
    return join(this.baseDir, 'pool.json')
  }

  private isSameIdentity(
    a: { email?: string; chatgptAccountId?: string },
    b: { email?: string; chatgptAccountId?: string },
  ): boolean {
    if (!a.email || !b.email) return false
    if (a.email.toLowerCase() !== b.email.toLowerCase()) return false
    if (a.chatgptAccountId && b.chatgptAccountId && a.chatgptAccountId !== b.chatgptAccountId) return false
    return true
  }

  private dedupeAccounts(): void {
    const kept: CodexAccount[] = []
    for (const acc of this.data.accounts) {
      const dupIdx = kept.findIndex((k) => this.isSameIdentity(k, acc))
      if (dupIdx === -1) {
        kept.push(acc)
        continue
      }
      const existing = kept[dupIdx]!
      if (existing.systemHome && !acc.systemHome) {
        if (this.data.activeAccountId === existing.id) this.data.activeAccountId = acc.id
        if (this.data.lastActiveAccountId === existing.id) this.data.lastActiveAccountId = acc.id
        kept[dupIdx] = acc
      } else {
        if (this.data.activeAccountId === acc.id) this.data.activeAccountId = existing.id
        if (this.data.lastActiveAccountId === acc.id) this.data.lastActiveAccountId = existing.id
      }
    }
    if (kept.length !== this.data.accounts.length) {
      this.data.accounts = kept
      this.normalizePriorities()
    }
  }

  private load(): CodexPoolData {
    const empty: CodexPoolData = {
      version: 1,
      mode: 'sticky',
      primaryAccountId: CODEX_PRIMARY_ACCOUNT_ID,
      accounts: [],
    }
    for (const suffix of ['', '.last-good']) {
      try {
        const p = this.poolPath() + suffix
        if (!existsSync(p)) continue
        const parsed = JSON.parse(readFileSync(p, 'utf8')) as Partial<CodexPoolData>
        if (parsed && Array.isArray(parsed.accounts)) {
          return {
            version: 1,
            mode: parsed.mode === 'round-robin' ? 'round-robin' : 'sticky',
            primaryAccountId: parsed.primaryAccountId || CODEX_PRIMARY_ACCOUNT_ID,
            ...(parsed.primaryDismissed === true ? { primaryDismissed: true } : {}),
            activeAccountId: parsed.activeAccountId,
            lastActiveAccountId: parsed.lastActiveAccountId,
            accounts: parsed.accounts,
          }
        }
      } catch {
        // try fallback
      }
    }
    return empty
  }

  private persist(): void {
    mkdirSync(this.baseDir, { recursive: true })
    const raw = JSON.stringify(this.data, null, 2) + '\n'
    writeFileAtomicSync(this.poolPath(), raw)
    try {
      writeFileAtomicSync(this.poolPath() + '.last-good', raw)
    } catch {
      // best effort
    }
  }

  /** Detect ~/.codex/auth.json and keep codex_primary in sync. */
  syncPrimaryFromSystem(): boolean {
    const auth = readCodexAuth(this.sysDir)
    const mode = detectAuthMode(auth)
    const existing = this.data.accounts.find((a) => a.id === CODEX_PRIMARY_ACCOUNT_ID)
    if (!mode || !auth) {
      return existing !== undefined
    }
    const claims = decodeJwtClaims(auth.tokens?.id_token)
    const chatgptAccountId = auth.tokens?.account_id ?? claims.chatgptAccountId
    if (!existing) {
      if (this.data.primaryDismissed) return false
      if (this.data.accounts.some((a) => this.isSameIdentity(a, { email: claims.email, chatgptAccountId }))) {
        return true
      }
      const primary: CodexAccount = {
        id: CODEX_PRIMARY_ACCOUNT_ID,
        alias: 'Primary account (Codex CLI)',
        defaultAlias: true,
        email: claims.email,
        chatgptAccountId,
        planType: claims.planType,
        authMode: mode,
        systemHome: true,
        dir: this.sysDir,
        enabled: true,
        priority: 0,
        createdAt: Date.now(),
      }
      this.data.accounts.unshift(primary)
      this.normalizePriorities()
      if (!this.data.activeAccountId) this.data.activeAccountId = primary.id
    } else {
      existing.dir = this.sysDir
      existing.authMode = mode
      if (claims.email) existing.email = claims.email
      if (chatgptAccountId) existing.chatgptAccountId = chatgptAccountId
      if (claims.planType && !existing.planType) existing.planType = claims.planType
      if (existing.authRequired) {
        existing.authRequired = false
        existing.authError = undefined
      }
    }
    return true
  }

  private normalizePriorities(): void {
    this.data.accounts.sort((a, b) => a.priority - b.priority)
    this.data.accounts.forEach((a, idx) => {
      a.priority = idx
    })
  }

  isPrimaryDetected(): boolean {
    return detectAuthMode(readCodexAuth(this.sysDir)) !== null
  }

  getAccounts(): CodexAccount[] {
    return this.data.accounts.map((a) => ({ ...a }))
  }

  getAccount(id: string): CodexAccount | undefined {
    const found = this.data.accounts.find((a) => a.id === id)
    return found ? { ...found } : undefined
  }

  getPoolData(): CodexPoolData {
    const active = this.resolveCurrentActiveId()
    return {
      ...this.data,
      activeAccountId: active,
      accounts: this.getAccounts(),
    }
  }

  private isWindowExhausted(win: { remainingFraction: number; resetAt?: string } | undefined, now: number): boolean {
    if (!win || win.remainingFraction > 0) return false
    if (!win.resetAt) return true
    const resetMs = Date.parse(win.resetAt)
    return !Number.isFinite(resetMs) || resetMs > now
  }

  isEligible(acc: CodexAccount, now = Date.now()): boolean {
    if (!acc.enabled) return false
    if (acc.authRequired) return false
    if (acc.cooldownUntil && acc.cooldownUntil > now) return false
    const pEx = this.isWindowExhausted(acc.quota?.primary, now)
    const sEx = this.isWindowExhausted(acc.quota?.secondary, now)
    if (pEx || sEx) return false
    if (acc.quota?.limitReached && !acc.quota.primary?.resetAt && !acc.quota.secondary?.resetAt) return false
    return true
  }

  private resolveCurrentActiveId(now = Date.now()): string | undefined {
    if (this.data.activeAccountId) {
      const cur = this.data.accounts.find((a) => a.id === this.data.activeAccountId)
      if (cur && this.isEligible(cur, now)) return cur.id
    }
    const next = this.data.accounts.find((a) => this.isEligible(a, now))
    return next?.id ?? this.data.activeAccountId ?? this.data.accounts[0]?.id
  }

  /** Select the next eligible account according to pool mode. */
  selectAccount(excludeIds: ReadonlySet<string> = new Set(), now = Date.now()): CodexAccount | null {
    const eligible = this.data.accounts.filter((a) => !excludeIds.has(a.id) && this.isEligible(a, now))
    if (eligible.length === 0) return null

    let chosen: CodexAccount
    if (this.data.mode === 'round-robin') {
      chosen = [...eligible].sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0))[0]!
    } else {
      const sticky = eligible.find((a) => a.id === this.data.activeAccountId)
      chosen = sticky ?? eligible[0]!
    }
    chosen.lastUsedAt = now
    this.data.activeAccountId = chosen.id
    this.data.lastActiveAccountId = chosen.id
    this.persist()
    return { ...chosen }
  }

  createAccountDir(accountId: string): string {
    const dir = join(this.baseDir, accountId)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  upsertAccount(input: {
    id?: string
    alias?: string
    email?: string
    chatgptAccountId?: string
    planType?: string
    authMode: CodexAuthMode
    dir: string
    proxyUrl?: string
  }): CodexAccount {
    const now = Date.now()
    const existing = input.id
      ? this.data.accounts.find((a) => a.id === input.id)
      : input.email
        ? this.data.accounts.find((a) => this.isSameIdentity(a, input))
        : undefined

    if (existing) {
      if (input.alias?.trim()) {
        existing.alias = input.alias.trim()
        existing.defaultAlias = false
      }
      if (input.email) existing.email = input.email
      if (input.chatgptAccountId) existing.chatgptAccountId = input.chatgptAccountId
      if (input.planType) existing.planType = input.planType
      if (input.proxyUrl !== undefined) existing.proxyUrl = input.proxyUrl.trim() || undefined
      existing.authMode = input.authMode
      existing.dir = input.dir
      if (existing.systemHome && input.dir && input.dir !== this.sysDir) {
        existing.systemHome = false
      }
      existing.authRequired = false
      existing.authError = undefined
      existing.cooldownUntil = undefined
      existing.cooldownReason = undefined
      existing.enabled = true
      this.persist()
      return { ...existing }
    }

    const id = input.id ?? `codex_${now}_${Math.random().toString(36).slice(2, 7)}`
    const trimmedAlias = input.alias?.trim()
    const account: CodexAccount = {
      id,
      alias: trimmedAlias || input.email || `Codex #${this.data.accounts.length + 1}`,
      defaultAlias: !trimmedAlias,
      email: input.email,
      chatgptAccountId: input.chatgptAccountId,
      planType: input.planType,
      authMode: input.authMode,
      dir: input.dir,
      enabled: true,
      priority: this.data.accounts.length,
      proxyUrl: input.proxyUrl?.trim() || undefined,
      createdAt: now,
    }
    this.data.accounts.push(account)
    this.normalizePriorities()
    if (!this.data.activeAccountId) this.data.activeAccountId = account.id
    this.persist()
    return { ...account }
  }

  removeAccount(id: string): boolean {
    const idx = this.data.accounts.findIndex((a) => a.id === id)
    if (idx === -1) return false
    const acc = this.data.accounts[idx]!
    if (acc.systemHome || acc.id === CODEX_PRIMARY_ACCOUNT_ID) {
      this.data.primaryDismissed = true
    }
    this.data.accounts.splice(idx, 1)
    this.normalizePriorities()
    if (this.data.activeAccountId === id) {
      this.data.activeAccountId = this.data.accounts[0]?.id
    }
    this.persist()
    try {
      if (acc.dir && acc.dir.startsWith(this.baseDir)) {
        rmSync(acc.dir, { recursive: true, force: true })
      }
    } catch {
      // ignore cleanup error
    }
    return true
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const acc = this.data.accounts.find((a) => a.id === id)
    if (!acc) return false
    acc.enabled = enabled
    this.persist()
    return true
  }

  setActiveAccount(id: string): boolean {
    const acc = this.data.accounts.find((a) => a.id === id)
    if (!acc || !this.isEligible(acc)) return false
    this.data.activeAccountId = acc.id
    this.data.lastActiveAccountId = acc.id
    this.persist()
    return true
  }

  moveAccount(id: string, delta: number): boolean {
    const idx = this.data.accounts.findIndex((a) => a.id === id)
    const nextIdx = idx + delta
    if (idx === -1 || nextIdx < 0 || nextIdx >= this.data.accounts.length) return false
    const [moved] = this.data.accounts.splice(idx, 1)
    this.data.accounts.splice(nextIdx, 0, moved!)
    this.normalizePriorities()
    this.persist()
    return true
  }

  setProxy(id: string, proxyUrl: string): boolean {
    const acc = this.data.accounts.find((a) => a.id === id)
    if (!acc) return false
    acc.proxyUrl = proxyUrl.trim() || undefined
    this.persist()
    return true
  }

  setMode(mode: CodexPoolMode): void {
    this.data.mode = mode === 'round-robin' ? 'round-robin' : 'sticky'
    this.persist()
  }

  markCooldown(id: string, durationMs: number, reason: string): void {
    const acc = this.data.accounts.find((a) => a.id === id)
    if (!acc) return
    acc.cooldownUntil = Date.now() + Math.max(10_000, durationMs)
    acc.cooldownReason = reason
    this.persist()
  }

  clearCooldown(id: string): boolean {
    const acc = this.data.accounts.find((a) => a.id === id)
    if (!acc) return false
    acc.cooldownUntil = undefined
    acc.cooldownReason = undefined
    if (acc.quota) acc.quota.limitReached = false
    this.persist()
    return true
  }

  markAuthRequired(id: string, error: string): void {
    const acc = this.data.accounts.find((a) => a.id === id)
    if (!acc) return
    acc.authRequired = true
    acc.authError = error
    this.persist()
  }

  updateQuota(id: string, quota: CodexQuotaInfo, meta?: { email?: string; planType?: string }): void {
    const acc = this.data.accounts.find((a) => a.id === id)
    if (!acc) return
    acc.quota = quota
    if (meta?.email) acc.email = meta.email
    if (meta?.planType) acc.planType = meta.planType
    if (acc.authRequired && !quota.unavailableReason) {
      acc.authRequired = false
      acc.authError = undefined
    }
    this.persist()
  }
}
