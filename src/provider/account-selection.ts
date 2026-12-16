// Session account selection: sticky affinity, cross-family fallback, and the
// "why is nothing available" diagnostic. Extracted from AgyAdapter.streamAttempt;
// the adapter still owns the post-selection side effects
// (markAccountActive / agyOnAccount).
import { LlmError } from '@deepseek-ai/dsh-llm'
import { Err, type PluginConfig } from '../common/types.ts'
import { baseModelSlug, modelFamilyOf, type ManagedAccount, type ModelFamily } from '../common/pool-types.ts'
import type { AccountPoolManager } from '../host/pool.ts'
import type { FallbackOrigin, SessionStore } from '../host/sessions.ts'
import {
  PREFERRED_CLAUDE,
  PREFERRED_CLAUDE_OPUS,
  PREFERRED_GEMINI_ARGON,
  PREFERRED_GEMINI_FLASH,
  PREFERRED_OPENAI,
} from '../common/model-lineup.ts'

export interface AccountSelectionDeps {
  pool?: AccountPoolManager
  store: SessionStore
  syncSessionModel?: (sessionId: string, model: string, effort?: string) => void
  /**
   * Re-poll quotas (and the model catalog) for the whole pool. Used only as a
   * self-heal: when EVERY enabled account is denied purely because the model is
   * missing from its snapshot, that snapshot is far more likely truncated than
   * the pool is genuinely incapable (issue #125).
   */
  refreshQuota?: () => Promise<void>
}

/** Upper bound on the self-heal refresh so a slow network cannot stall a turn. */
const MODEL_HEAL_TIMEOUT_MS = 20_000

export interface AccountSelectionInput {
  deps: AccountSelectionDeps
  cfg: PluginConfig
  model: string
  isAux: boolean
  sessionKey: string
  reasoningEffort?: string
}

export interface AccountSelectionResult {
  account: ManagedAccount | undefined
  family: ModelFamily
  activeModel: string
  restoredEffort?: string
  switchedModel?: boolean
  recovered?: boolean
}

export interface IdleRecoveryInput {
  deps: Pick<AccountSelectionDeps, 'pool' | 'store' | 'syncSessionModel'> & {
    readSessionModel?: (sessionId: string) => Promise<string | undefined> | string | undefined
  }
  cfg: PluginConfig
}

/** Session affinity: reuse the account this session last ran on, if eligible and not superseded by a manual switch. */
function stickyAccount(
  deps: AccountSelectionDeps,
  family: ModelFamily,
  sessionKey: string,
  model?: string,
): ManagedAccount | undefined {
  const pool = deps.pool
  if (pool === undefined || sessionKey === '') return undefined
  const manualPinAt = pool.getPoolData().manualPinAt ?? 0
  const prefix = `${sessionKey}:`
  let mostRecent: ManagedAccount | undefined
  let latestUpdated = -1
  for (const [k, b] of Object.entries(deps.store.all())) {
    if (!k.startsWith(prefix) || b.updatedAt <= latestUpdated) continue
    // If the user explicitly switched/reordered accounts in the UI or CLI after
    // this binding was written, honor the user's explicit choice immediately.
    if (manualPinAt > 0 && b.updatedAt < manualPinAt) continue
    const boundAcc = pool.getAccount(k.slice(prefix.length))
    if (boundAcc !== undefined) {
      mostRecent = boundAcc
      latestUpdated = b.updatedAt
    } else {
      deps.store.delete(k)
    }
  }
  return mostRecent !== undefined
    && (typeof pool.isAccountEligibleForModel === 'function'
      ? pool.isAccountEligibleForModel(mostRecent, family, model)
      : pool.isAccountEligible(mostRecent, family))
    ? mostRecent
    : undefined
}

function googleCandidateLadder(cfg: PluginConfig): string[] {
  const tierOrder = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', PREFERRED_GEMINI_FLASH]
  const list: string[] = []
  // Keep stronger Gemini 4 tiers (Neon -> Carbon -> Hydrogen -> Flash) first;
  // prepend cfg.defaultModel only when it names a distinct/newer Google model.
  if (
    cfg.defaultModel
    && modelFamilyOf(cfg.defaultModel) === 'google'
    && !tierOrder.some((id) => baseModelSlug(id) === baseModelSlug(cfg.defaultModel))
  ) {
    list.push(cfg.defaultModel)
  }
  for (const id of tierOrder) {
    if (!list.some((existing) => baseModelSlug(existing) === baseModelSlug(id))) list.push(id)
  }
  return list
}

function sameFamilySiblings(family: ModelFamily, activeModel: string, cfg: PluginConfig): string[] {
  if (!activeModel) return []
  const requestedBase = baseModelSlug(activeModel)
  const ladderByFamily: Partial<Record<ModelFamily, readonly string[]>> = {
    anthropic: [PREFERRED_CLAUDE, PREFERRED_CLAUDE_OPUS],
    argon: [PREFERRED_GEMINI_ARGON, 'gemini-pro-orchestrator-g1-pro'],
    google: googleCandidateLadder(cfg),
  }
  return (ladderByFamily[family] ?? []).filter((m) => baseModelSlug(m) !== requestedBase)
}

function crossFamilyOrder(family: ModelFamily): readonly ModelFamily[] {
  if (family === 'argon') return ['google', 'anthropic', 'openai']
  if (family === 'google') return ['argon', 'anthropic', 'openai']
  return ['google', 'argon', 'anthropic', 'openai']
}

function crossFamilyCandidatesMap(cfg: PluginConfig): Partial<Record<ModelFamily, readonly string[]>> {
  return {
    google: googleCandidateLadder(cfg),
    argon: [PREFERRED_GEMINI_ARGON],
    anthropic: [PREFERRED_CLAUDE, PREFERRED_CLAUDE_OPUS],
    openai: [PREFERRED_OPENAI],
  }
}

function buildFallbackCandidates(family: ModelFamily, activeModel: string, cfg: PluginConfig): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const pushUnique = (id: string) => {
    const slug = baseModelSlug(id)
    if (!slug || seen.has(slug)) return
    seen.add(slug)
    out.push(id)
  }
  for (const sibling of sameFamilySiblings(family, activeModel, cfg)) pushUnique(sibling)
  const byFamily = crossFamilyCandidatesMap(cfg)
  for (const fbFam of crossFamilyOrder(family)) {
    for (const cand of byFamily[fbFam] ?? []) pushUnique(cand)
  }
  return out
}

/**
 * Fallback within the SAME family before crossing families. Needed when a
 * single model slug (e.g. `claude-opus-5-5`) is blocked or unknown on every
 * account's snapshot while another slug in the same family (`claude-sonnet-5-5`)
 * IS available. Without this, we jumped straight to Gemini/GPT on Opus errors.
 */
function sameFamilyFallback(
  pool: AccountPoolManager,
  family: ModelFamily,
  activeModel: string,
  cfg: PluginConfig,
): { account: ManagedAccount; family: ModelFamily; activeModel: string } | null {
  for (const sibling of sameFamilySiblings(family, activeModel, cfg)) {
    const acc = pool.selectAccount(family, sibling)
    if (acc !== null && acc !== undefined) {
      return { account: acc, family, activeModel: sibling }
    }
  }
  return null
}

/** Cross-family failover when the requested family has no account left. */
function crossFamilyFallback(
  deps: AccountSelectionDeps,
  family: ModelFamily,
  cfg: PluginConfig,
  activeModel = '',
): { account: ManagedAccount; family: ModelFamily; activeModel: string } | null {
  const pool = deps.pool
  if (pool === undefined) return null
  // First try sibling models in the same family if only one model slug was blocked/drained.
  const sameFam = sameFamilyFallback(pool, family, activeModel, cfg)
  if (sameFam !== null) return sameFam

  // Quota pools are per FAMILY; fail over across families and pick the
  // strongest supported model on an account that still has healthy quota.
  const familyCandidates = crossFamilyCandidatesMap(cfg)
  for (const fbFam of crossFamilyOrder(family)) {
    if (fbFam === family) continue
    const candidates = familyCandidates[fbFam] ?? []
    for (const candidateModel of candidates) {
      const fbAcc = pool.selectAccount(fbFam, candidateModel)
      if (fbAcc !== null && fbAcc !== undefined) {
        return { account: fbAcc, family: fbFam, activeModel: candidateModel }
      }
    }
    const fallbackAcc = pool.selectAccount(fbFam)
    if (fallbackAcc !== null && fallbackAcc !== undefined) {
      return { account: fallbackAcc, family: fbFam, activeModel: candidates[0] ?? '' }
    }
  }
  return null
}

function buildBetterCandidates(origin: FallbackOrigin, cfg: PluginConfig): string[] {
  const desiredSlug = baseModelSlug(origin.desiredModel)
  const fallbackSlug = baseModelSlug(origin.fallbackModel)
  if (desiredSlug === '' || fallbackSlug === '' || desiredSlug === fallbackSlug) return []
  const ladder = [origin.desiredModel, ...buildFallbackCandidates(modelFamilyOf(origin.desiredModel), origin.desiredModel, cfg)]
  const stopIdx = ladder.findIndex((m) => baseModelSlug(m) === fallbackSlug)
  if (stopIdx === 0) return []
  return stopIdx > 0 ? ladder.slice(0, stopIdx) : [origin.desiredModel]
}

function probeRecoveryForOrigin(
  deps: Pick<AccountSelectionDeps, 'pool' | 'store' | 'syncSessionModel'>,
  cfg: PluginConfig,
  sessionKey: string,
  origin: FallbackOrigin,
): { account: ManagedAccount; family: ModelFamily; activeModel: string; restoredEffort?: string } | null {
  const pool = deps.pool
  if (pool === undefined) return null
  for (const cand of buildBetterCandidates(origin, cfg)) {
    const candFamily = modelFamilyOf(cand)
    const recovered = pool.selectAccount(candFamily, cand) ?? undefined
    if (recovered === undefined) continue
    if (baseModelSlug(cand) === baseModelSlug(origin.desiredModel)) {
      deps.store.clearFallbackOrigin?.(sessionKey)
      deps.syncSessionModel?.(sessionKey, cand, origin.desiredEffort)
      return {
        account: recovered,
        family: candFamily,
        activeModel: cand,
        ...(origin.desiredEffort === undefined ? {} : { restoredEffort: origin.desiredEffort }),
      }
    }
    deps.store.setFallbackOrigin?.(sessionKey, {
      desiredModel: origin.desiredModel,
      ...(origin.desiredEffort === undefined ? {} : { desiredEffort: origin.desiredEffort }),
      fallbackModel: cand,
      updatedAt: Date.now(),
    })
    deps.syncSessionModel?.(sessionKey, cand)
    return { account: recovered, family: candFamily, activeModel: cand }
  }
  return null
}

function probeFallbackRecovery(
  deps: AccountSelectionDeps,
  cfg: PluginConfig,
  sessionKey: string,
  currentModel: string,
): { account: ManagedAccount; family: ModelFamily; activeModel: string; restoredEffort?: string } | null {
  const origin = deps.store.getFallbackOrigin?.(sessionKey)
  if (origin === undefined) return null
  if (!cfg.autoFallbackModel || baseModelSlug(currentModel) !== baseModelSlug(origin.fallbackModel)) {
    // Either auto-fallback was disabled or the user picked another model in the UI.
    deps.store.clearFallbackOrigin?.(sessionKey)
    return null
  }
  return probeRecoveryForOrigin(deps, cfg, sessionKey, origin)
}

/** Probe tracked fallback sessions after a quota refresh and restore idle UI selections when eligible. */
export async function recoverIdleFallbackSessions(input: IdleRecoveryInput): Promise<number> {
  const { deps, cfg } = input
  if (!cfg.autoFallbackModel || deps.pool === undefined) return 0
  const origins = deps.store.allFallbackOrigins?.()
  if (!origins) return 0
  let recoveredCount = 0
  for (const [sessionKey, origin] of Object.entries(origins)) {
    if (!sessionKey || !origin) continue
    if (deps.readSessionModel) {
      const currentModel = await deps.readSessionModel(sessionKey)
      if (currentModel === undefined) continue
      if (baseModelSlug(currentModel) !== baseModelSlug(origin.fallbackModel)) {
        deps.store.clearFallbackOrigin?.(sessionKey)
        continue
      }
    }
    if (probeRecoveryForOrigin(deps, cfg, sessionKey, origin) !== null) {
      recoveredCount++
    }
  }
  return recoveredCount
}

/** Wait out a reset that is only seconds away, then re-pick. */
async function waitForShortReset(pool: AccountPoolManager, family: ModelFamily, model?: string): Promise<ManagedAccount | undefined> {
  const countdown = pool.getEarliestAvailableCountdown?.(family) ?? pool.getEarliestResetCountdown(family)
  if (countdown === null || countdown <= 0 || countdown > 20_000) return undefined
  await new Promise((r) => setTimeout(r, countdown + 250))
  return pool.selectAccount(family, model) ?? undefined
}

/**
 * One self-heal attempt for issue #125: if EVERY enabled account was denied
 * solely because the requested model is absent from its per-model snapshot,
 * refresh quotas and retry selection once. A truncated snapshot is the common
 * cause (the pool demonstrably served the model minutes earlier); a genuinely
 * unsupported model simply fails the retry and reports as before.
 */
async function healStaleModelSnapshot(
  deps: AccountSelectionDeps,
  pool: AccountPoolManager,
  family: ModelFamily,
  model: string,
): Promise<ManagedAccount | undefined> {
  const refresh = deps.refreshQuota
  if (refresh === undefined || model === '') return undefined
  const enabled = pool.getAccounts().filter((a) => a.enabled)
  if (enabled.length === 0) return undefined
  const reasons = enabled.map((a) => pool.explainIneligibility?.(a, family, Date.now(), model) ?? null)
  // Only the model-mismatch reason qualifies: quota/auth/cooldown have their own
  // remedies and must not trigger a network round-trip here.
  if (!reasons.every((r) => r === 'model-unsupported')) return undefined
  try {
    await Promise.race([
      refresh(),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, MODEL_HEAL_TIMEOUT_MS)
        t.unref?.()
      }),
    ])
  } catch {
    return undefined
  }
  return pool.selectAccount(family, model) ?? undefined
}

/** Build the "all accounts unavailable" error with the real reasons. */
function unavailableError(pool: AccountPoolManager, family: ModelFamily, model?: string): LlmError {
  const allAccounts = pool.getAccounts()
  const accounts = allAccounts.filter((a) => a.enabled)
  const disabled = allAccounts.length - accounts.length
  const reasons = accounts.map((a) =>
    typeof pool.explainIneligibility === 'function'
      ? pool.explainIneligibility(a, family, Date.now(), model)
      : (pool.isAccountEligible(a, family) ? null : 'cooldown'),
  )
  const cooling = reasons.filter((r) => r === 'cooldown').length
  const quotaBlocked = reasons.filter((r) => r === 'quota').length
  const unsupported = reasons.filter((r) => r === 'unsupported').length
  const modelUnsupported = reasons.filter((r) => r === 'model-unsupported').length
  const credentialUnavailable = reasons.filter((r) => r === 'credential-unavailable').length
  const signedOut = accounts.filter((a) => a.authRequired === true).length
  const countdown = pool.getEarliestAvailableCountdown?.(family) ?? pool.getEarliestResetCountdown(family)
  let why: string
  if (accounts.length === 0 && allAccounts.length > 0) {
    why = 'all accounts are disabled (enable an account in the console or run /agy enable-account)'
  } else if (signedOut > 0 && signedOut === accounts.length) {
    why = 'every account needs a re-login (run /agy auth)'
  } else {
    const details: string[] = []
    if (cooling > 0) details.push(`${cooling} in cooldown`)
    if (quotaBlocked > 0) details.push(`${quotaBlocked} quota-exhausted`)
    if (unsupported > 0) details.push(`${unsupported} lack ${family} access`)
    if (modelUnsupported > 0) details.push(`${modelUnsupported} lack model "${model ?? ''}" in their catalog`)
    if (signedOut > 0) details.push(`${signedOut} signed out`)
    if (credentialUnavailable > 0) details.push(`${credentialUnavailable} missing readable nonempty stored credentials`)
    if (disabled > 0) details.push(`${disabled} disabled`)
    why = `no account can serve ${family} right now${details.length > 0 ? ` (${details.join(', ')})` : ''}`
  }
  const waitStr = countdown !== null && countdown > 0 ? ` (earliest reset in ${Math.ceil(countdown / 1000)}s)` : ''
  const hint = credentialUnavailable > 0
    ? 'Restore the affected account credential file or re-login that account in the console. Clearing cooldown cannot repair missing credentials.'
    : modelUnsupported > 0 && unsupported === 0 && quotaBlocked === 0 && cooling === 0
    ? `Requested model "${model ?? ''}" is not in any enabled account's catalog — refresh the model list (POST /plugins/agy-link/pool/refresh-quota) or pick a listed model. It is NOT a missing ${family} plan.`
    : unsupported > 0 && quotaBlocked === 0 && cooling === 0
      ? `No enabled account has access to ${family} (requires a plan with ${family} enabled).`
    : quotaBlocked > 0 && cooling === 0
      ? 'Add an account, wait for the quota reset, or run /agy clear-cooldown to override the current quota snapshot.'
      : 'Add an account, wait for reset, or run /agy clear-cooldown.'
  return new LlmError(`All Antigravity accounts are unavailable: ${why}${waitStr}. ${hint}`, Err.AGY_ERROR)
}

export async function selectSessionAccount(input: AccountSelectionInput): Promise<AccountSelectionResult> {
  const { deps, cfg, model, isAux, sessionKey, reasoningEffort } = input
  let activeModel = model === '' ? cfg.defaultModel : model
  let family = modelFamilyOf(activeModel)
  if (model === '' && activeModel !== '' && !isAux && sessionKey !== '') {
    deps.syncSessionModel?.(sessionKey, activeModel, reasoningEffort)
  }

  const pool = deps.pool
  let account: ManagedAccount | undefined
  let restoredEffort: string | undefined
  let switchedModel = false
  let recoveredFromFallback = false

  // When a prior turn fell back to a lower model, probe the original model (and any
  // strictly higher ladder steps) across ALL accounts before sticking to the fallback.
  if (pool !== undefined && !isAux && sessionKey !== '' && activeModel !== '') {
    const recovered = probeFallbackRecovery(deps, cfg, sessionKey, activeModel)
    if (recovered !== null) {
      account = recovered.account
      family = recovered.family
      activeModel = recovered.activeModel
      restoredEffort = recovered.restoredEffort
      switchedModel = true
      recoveredFromFallback = true
    }
  }

  // Windows has one global credential slot; align sessions to the pool's
  // active candidate so they share it lock-free (parallelSameAccount).
  if (account === undefined && pool !== undefined && !isAux && sessionKey !== '' && process.platform === 'win32' && cfg.parallelSameAccount) {
    account = pool.selectAccount(family, activeModel) ?? undefined
  }
  if (account === undefined && pool !== undefined && !isAux && sessionKey !== '') {
    account = stickyAccount(deps, family, sessionKey, activeModel)
  }
  if (account === undefined && pool !== undefined) {
    account = pool.selectAccount(family, activeModel) ?? undefined
  }
  if (account !== undefined && pool !== undefined && pool.getPoolData().lastActiveAccountId !== account.id) {
    // Record in-use account without stamping manualPinAt or overwriting global
    // family pins from an older session's sticky affinity.
    if (typeof pool.markAccountActive === 'function') {
      pool.markAccountActive(account.id)
    } else {
      pool.setActiveAccount(account.id, family)
    }
  }

  if (account === undefined && pool !== undefined && pool.getAccounts().length > 0) {
    if (cfg.autoFallbackModel) {
      const modelBeforeFallback = activeModel
      const fb = crossFamilyFallback(deps, family, cfg, activeModel)
      if (fb !== null) {
        account = fb.account
        family = fb.family
        if (fb.activeModel !== '') activeModel = fb.activeModel
        switchedModel = modelBeforeFallback !== '' && baseModelSlug(activeModel) !== baseModelSlug(modelBeforeFallback)
        if (!isAux && sessionKey !== '') {
          if (switchedModel) {
            const existingOrigin = deps.store.getFallbackOrigin?.(sessionKey)
            const keepExisting =
              existingOrigin !== undefined
              && baseModelSlug(existingOrigin.fallbackModel) === baseModelSlug(modelBeforeFallback)
            const desiredModel = keepExisting ? existingOrigin.desiredModel : modelBeforeFallback
            const desiredEffort = keepExisting ? existingOrigin.desiredEffort : reasoningEffort
            deps.store.setFallbackOrigin?.(sessionKey, {
              desiredModel,
              ...(desiredEffort === undefined ? {} : { desiredEffort }),
              fallbackModel: activeModel,
              updatedAt: Date.now(),
            })
          }
          deps.syncSessionModel?.(sessionKey, activeModel)
        }
      }
    }
    if (account === undefined) account = await waitForShortReset(pool, family, activeModel)
    if (account === undefined) account = await healStaleModelSnapshot(deps, pool, family, activeModel)
    if (account === undefined) throw unavailableError(pool, family, activeModel)
  }

  return {
    account,
    family,
    activeModel,
    ...(restoredEffort === undefined ? {} : { restoredEffort }),
    ...(switchedModel ? { switchedModel: true } : {}),
    ...(recoveredFromFallback ? { recovered: true } : {}),
  }
}
