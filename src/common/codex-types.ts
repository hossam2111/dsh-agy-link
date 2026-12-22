// Shared types and constants for the OpenAI Codex / ChatGPT multi-account pool.
// Leaf module: only imports node builtins or common/*.

export const CODEX_PROVIDER_ID = 'openai-codex-pool'
export const CODEX_PROVIDER_NAME = 'OpenAI Codex (Multi-Account)'
export const CODEX_PRIMARY_ACCOUNT_ID = 'codex_primary'

export type CodexAuthMode = 'chatgpt' | 'api-key'
export type CodexPoolMode = 'sticky' | 'round-robin'

export interface CodexQuotaWindow {
  /** Percentage of window used (0..100). */
  usedPercent: number
  /** Remaining fraction (0..1), matching Gemini's quota bar semantics. */
  remainingFraction: number
  /** Window duration in minutes (e.g. 300 for 5h, 10080 for 7d). */
  windowMinutes: number
  /** ISO-8601 reset timestamp if known. */
  resetAt?: string
  /** Seconds until reset at fetch time. */
  resetAfterSeconds?: number
}

export interface CodexQuotaInfo {
  primary?: CodexQuotaWindow
  secondary?: CodexQuotaWindow
  planType?: string
  limitReached?: boolean
  updatedAt: number
  unavailableReason?: string
}

export interface CodexAccount {
  id: string
  alias: string
  defaultAlias?: boolean
  email?: string
  chatgptAccountId?: string
  planType?: string
  authMode: CodexAuthMode
  /** True for the auto-detected ~/.codex primary account. */
  systemHome?: boolean
  /** Directory containing auth.json for this account. */
  dir: string
  enabled: boolean
  priority: number
  proxyUrl?: string
  quota?: CodexQuotaInfo
  cooldownUntil?: number
  cooldownReason?: string
  authRequired?: boolean
  authError?: string
  lastUsedAt?: number
  createdAt: number
}

export interface CodexPoolData {
  version: 1
  mode: CodexPoolMode
  primaryAccountId: string
  /** Set when the user explicitly removed the auto-detected ~/.codex primary account. */
  primaryDismissed?: boolean
  activeAccountId?: string
  lastActiveAccountId?: string
  accounts: CodexAccount[]
}

export interface CodexModelEntry {
  id: string
  name: string
  description?: string
  contextWindow: number
  defaultMaxTokens?: number
  efforts: readonly string[]
  defaultEffort?: string
}

export interface CodexAuthFlowState {
  flowId: string
  phase: 'waiting' | 'exchanging' | 'done' | 'failed' | 'cancelled'
  authUrl?: string
  callbackListening?: boolean
  accountId?: string
  email?: string
  error?: string
}

export interface CodexStatusPayload {
  pool: CodexPoolData
  models: CodexModelEntry[]
  primaryDetected: boolean
}
