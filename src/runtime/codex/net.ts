// Proxy-aware & account-isolated fetch for OpenAI / ChatGPT Codex endpoints.
import { EnvHttpProxyAgent, ProxyAgent, fetch as undiciFetch } from 'undici'

const defaultEnvAgent = new EnvHttpProxyAgent()
const perProxyAgents = new Map<string, ProxyAgent>()
const perScopeEnvAgents = new Map<string, EnvHttpProxyAgent>()
const MAX_CACHED_AGENTS = 32

function agentForCodexScope(proxyUrl?: string, accountScope?: string): EnvHttpProxyAgent | ProxyAgent {
  const effective = (proxyUrl ?? '').trim()
  if (effective) {
    const key = `${accountScope?.trim() || 'global'}@@${effective}`
    let agent = perProxyAgents.get(key)
    if (!agent) {
      if (perProxyAgents.size >= MAX_CACHED_AGENTS) {
        const oldest = perProxyAgents.keys().next().value
        if (oldest !== undefined) {
          const old = perProxyAgents.get(oldest)
          perProxyAgents.delete(oldest)
          void old?.close().catch(() => undefined)
        }
      }
      agent = new ProxyAgent(effective)
      perProxyAgents.set(key, agent)
    }
    return agent
  }
  if (accountScope && accountScope.trim() !== '') {
    const scopeKey = accountScope.trim()
    let envScoped = perScopeEnvAgents.get(scopeKey)
    if (!envScoped) {
      if (perScopeEnvAgents.size >= MAX_CACHED_AGENTS) {
        const oldest = perScopeEnvAgents.keys().next().value
        if (oldest !== undefined) {
          const old = perScopeEnvAgents.get(oldest)
          perScopeEnvAgents.delete(oldest)
          void old?.close().catch(() => undefined)
        }
      }
      envScoped = new EnvHttpProxyAgent()
      perScopeEnvAgents.set(scopeKey, envScoped)
    }
    return envScoped
  }
  return defaultEnvAgent
}

export async function closeCodexAgents(): Promise<void> {
  const agents: Array<{ close(): Promise<void> }> = [
    ...perProxyAgents.values(),
    ...perScopeEnvAgents.values(),
  ]
  perProxyAgents.clear()
  perScopeEnvAgents.clear()
  await Promise.allSettled(agents.map((a) => a.close()))
}

export function codexFetch(
  url: string,
  init: RequestInit = {},
  opts: { proxyUrl?: string; accountScope?: string; timeoutMs?: number } = {},
): Promise<Response> {
  const callerSignal = (init as { signal?: AbortSignal | null }).signal ?? undefined
  const timeoutMs = opts.timeoutMs ?? 15_000
  let signal: AbortSignal | undefined = callerSignal
  if (timeoutMs > 0) {
    const timeoutSig = AbortSignal.timeout(timeoutMs)
    signal = callerSignal ? AbortSignal.any([timeoutSig, callerSignal]) : timeoutSig
  }
  return undiciFetch(url, {
    ...(init as object),
    signal,
    dispatcher: agentForCodexScope(opts.proxyUrl, opts.accountScope),
  }) as unknown as Promise<Response>
}
