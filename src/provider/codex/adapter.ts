// CodexAdapter: native DSH LlmAdapter backed by the OpenAI Codex multi-account pool.
// Supports ChatGPT OAuth accounts (chatgpt.com/backend-api/codex/responses) and
// OpenAI API key accounts (api.openai.com/v1/responses) with automatic failover.
import {
  LlmAdapter,
  LlmError,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { CODEX_PROVIDER_ID, CODEX_PROVIDER_NAME, type CodexAccount } from '../../common/codex-types.ts'
import type { CodexPoolManager } from '../../domain/codex/store.ts'
import { codexFetch } from '../../runtime/codex/net.ts'
import { resolveCodexCredential } from '../../runtime/codex/oauth.ts'
import { parseCodexQuotaHeaders } from '../../runtime/codex/quota.ts'
import { findCodexModel, loadCodexModels } from './catalog.ts'
import { buildResponsesPayload } from './messages.ts'
import { parseCodexSseStream } from './sse.ts'

const CHATGPT_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses'
const OPENAI_API_RESPONSES_URL = 'https://api.openai.com/v1/responses'
const CODEX_UA = 'codex_cli_rs/0.156.0'

export interface CodexAdapterDeps {
  pool: CodexPoolManager
  getDefaultProxy: () => string | undefined
  log?: (msg: string) => void
}

function parseRetryAfterMs(headers: Headers): number {
  const ra = headers.get('retry-after')
  if (ra) {
    const sec = Number(ra)
    if (Number.isFinite(sec) && sec > 0) return sec * 1000
  }
  const resetAfter = Number(headers.get('x-codex-primary-reset-after-seconds'))
  if (Number.isFinite(resetAfter) && resetAfter > 0) {
    return Math.min(resetAfter * 1000, 30 * 60_000)
  }
  return 5 * 60_000
}

export class CodexAdapter extends LlmAdapter {
  constructor(private readonly deps: CodexAdapterDeps) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: CODEX_PROVIDER_NAME }
  }

  override async listModels(provider: string): Promise<LlmModelInfo[]> {
    // Keep old sessions resolvable without listing a second catalog.
    if (provider !== CODEX_PROVIDER_ID) return []
    return loadCodexModels().map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      description: m.description,
      inputModalities: ['text', 'image'] as const,
    }))
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const entry = findCodexModel(model)
    const fallbackEfforts = ['low', 'medium', 'high', 'xhigh']
    const efforts = entry?.efforts ?? fallbackEfforts
    return {
      provider,
      id: model,
      name: entry?.name ?? model,
      description: entry?.description,
      inputModalities: ['text', 'image'] as const,
      context: { contextWindow: entry?.contextWindow ?? 272_000 },
      reasoning: {
        efforts: efforts.map((e) => ({ id: e as never, name: e.toUpperCase() })),
        defaultEffort: (entry?.defaultEffort ?? 'medium') as never,
      },
    }
  }

  private async sendAttempt(
    account: CodexAccount,
    options: GenerateOptions,
    forceRefresh: boolean,
  ): Promise<Response> {
    const proxyUrl = account.proxyUrl || this.deps.getDefaultProxy()
    const cred = await resolveCodexCredential(account, this.deps.pool, {
      proxyFallback: proxyUrl,
      forceRefresh,
    })
    const url = cred.authMode === 'chatgpt' ? CHATGPT_RESPONSES_URL : OPENAI_API_RESPONSES_URL
    const headers: Record<string, string> = {
      Authorization: `Bearer ${cred.accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'User-Agent': CODEX_UA,
    }
    if (cred.authMode === 'chatgpt') {
      headers.originator = 'codex_cli_rs'
      if (cred.chatgptAccountId) headers['ChatGPT-Account-Id'] = cred.chatgptAccountId
    }
    const payload = buildResponsesPayload(options, cred.authMode)
    return codexFetch(
      url,
      { method: 'POST', headers, body: JSON.stringify(payload), signal: options.signal },
      { proxyUrl, accountScope: account.id, timeoutMs: 0 },
    )
  }

  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const tried = new Set<string>()
    const maxAttempts = Math.max(1, this.deps.pool.getAccounts().length)
    let lastError: Error | null = null

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (options.signal?.aborted) throw new LlmError('Aborted', 'aborted')
      const account = this.deps.pool.selectAccount(tried)
      if (!account) break
      tried.add(account.id)

      let res: Response
      try {
        res = await this.sendAttempt(account, options, false)
        if (res.status === 401 && account.authMode === 'chatgpt') {
          res = await this.sendAttempt(account, options, true)
        }
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
        this.deps.log?.(`codex attempt failed on ${account.alias}: ${lastError.message}`)
        continue
      }

      const headerQuota = parseCodexQuotaHeaders(res.headers)
      if (headerQuota) {
        this.deps.pool.updateQuota(account.id, headerQuota, { planType: headerQuota.planType })
      }

      if (res.status === 429) {
        const retryMs = parseRetryAfterMs(res.headers)
        const errText = (await res.text().catch(() => '')).slice(0, 200)
        this.deps.pool.markCooldown(account.id, retryMs, `Rate limited (429): ${errText || 'quota reached'}`)
        this.deps.log?.(`codex 429 on ${account.alias}, failing over to next account`)
        lastError = new LlmError(`Rate limited on ${account.alias}`, 'rate_limit', { status: 429 })
        continue
      }

      if (res.status === 401 || res.status === 403) {
        const errText = (await res.text().catch(() => '')).slice(0, 200)
        this.deps.pool.markAuthRequired(account.id, `HTTP ${res.status}: ${errText || 'unauthorized'}`)
        this.deps.log?.(`codex auth error (${res.status}) on ${account.alias}, failing over`)
        lastError = new LlmError(`Auth failed on ${account.alias} (HTTP ${res.status})`, 'auth_failed', { status: res.status })
        continue
      }

      if (!res.ok || !res.body) {
        const errText = (await res.text().catch(() => '')).slice(0, 300)
        throw new LlmError(`OpenAI Codex error (HTTP ${res.status}): ${errText}`, 'provider_error', { status: res.status })
      }

      yield* parseCodexSseStream(res.body, options.signal)
      return
    }

    if (lastError) throw lastError
    throw new LlmError(
      'No eligible OpenAI Codex accounts available. Add or enable an account in Settings → OpenAI Codex.',
      'no_accounts',
    )
  }
}
