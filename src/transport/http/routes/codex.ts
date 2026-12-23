// HTTP routes for the OpenAI Codex / ChatGPT multi-account pool (/plugins/agy-link/codex/*).
import type { HostServices } from '../../../host/services.ts'
import { loadCodexModels } from '../../../provider/codex/catalog.ts'
import { methodOf, readBody, runRoute, sendJson, type RawRes, type RouteRegistrar } from '../respond.ts'

function buildStatus(services: HostServices) {
  return {
    pool: services.codexPool.getPoolData(),
    models: loadCodexModels(),
    primaryDetected: services.codexPool.isPrimaryDetected(),
    refreshing: services.codexQuota.getRefreshingIds(),
  }
}

function handleStatus(services: HostServices, _req: unknown, res: unknown): void {
  services.codexPool.syncPrimaryFromSystem()
  sendJson(res as RawRes, 200, buildStatus(services))
}

function handleAuthBegin(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') return sendJson(res as RawRes, 405, { error: 'POST only' })
    const body = await readBody(req)
    const alias = typeof body.alias === 'string' ? body.alias : undefined
    const proxyUrl = typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined
    const accountId = typeof body.accountId === 'string' ? body.accountId : undefined
    const state = await services.codexAuth.begin({ alias, proxyUrl, accountId })
    sendJson(res as RawRes, 200, { ok: true, state })
  })
}

function handleAuthStatus(services: HostServices, req: unknown, res: unknown): void {
  const urlStr = String((req as { url?: string }).url ?? '')
  const u = new URL(urlStr, 'http://localhost')
  const flowId = u.searchParams.get('flowId') ?? undefined
  const state = services.codexAuth.getState(flowId)
  sendJson(res as RawRes, 200, { state, status: buildStatus(services) })
}

function handleAuthComplete(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') return sendJson(res as RawRes, 405, { error: 'POST only' })
    const body = await readBody(req)
    const code = typeof body.code === 'string' ? body.code : ''
    const flowId = typeof body.flowId === 'string' ? body.flowId : undefined
    if (!code.trim()) return sendJson(res as RawRes, 400, { ok: false, error: 'Missing callback URL or code' })
    const state = await services.codexAuth.complete(code, flowId)
    sendJson(res as RawRes, state.phase === 'done' ? 200 : 400, {
      ok: state.phase === 'done',
      state,
      status: buildStatus(services),
    })
  })
}

function handleAuthCancel(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') return sendJson(res as RawRes, 405, { error: 'POST only' })
    const body = await readBody(req)
    const flowId = typeof body.flowId === 'string' ? body.flowId : undefined
    await services.codexAuth.cancel(flowId)
    sendJson(res as RawRes, 200, { ok: true })
  })
}

function handleAddApiKey(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') return sendJson(res as RawRes, 405, { error: 'POST only' })
    const body = await readBody(req)
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey : ''
    const alias = typeof body.alias === 'string' ? body.alias : undefined
    const proxyUrl = typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined
    if (!apiKey.trim()) return sendJson(res as RawRes, 400, { ok: false, error: 'API key is required' })
    const account = services.codexAuth.addApiKeyAccount({ alias, apiKey, proxyUrl })
    sendJson(res as RawRes, 200, { ok: true, account, status: buildStatus(services) })
  })
}

function handleAccountMutation(
  services: HostServices,
  req: unknown,
  res: unknown,
  action: 'remove' | 'enable' | 'active' | 'priority' | 'proxy' | 'clear-cooldown',
): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') return sendJson(res as RawRes, 405, { error: 'POST only' })
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id : ''
    if (!id) return sendJson(res as RawRes, 400, { ok: false, error: 'Missing account id' })

    let ok = false
    if (action === 'remove') ok = services.codexPool.removeAccount(id)
    else if (action === 'enable') ok = services.codexPool.setEnabled(id, Boolean(body.enabled))
    else if (action === 'active') {
      ok = services.codexPool.setActiveAccount(id)
      if (!ok) return sendJson(res as RawRes, 400, { ok, error: 'Account unavailable. Check quota, cooldown and sign-in.', status: buildStatus(services) })
    }
    else if (action === 'priority') ok = services.codexPool.moveAccount(id, Number(body.delta) || 0)
    else if (action === 'proxy') ok = services.codexPool.setProxy(id, typeof body.proxyUrl === 'string' ? body.proxyUrl : '')
    else if (action === 'clear-cooldown') ok = services.codexPool.clearCooldown(id)

    sendJson(res as RawRes, ok ? 200 : 400, { ok, status: buildStatus(services) })
  })
}

function handleQuotaRefresh(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') return sendJson(res as RawRes, 405, { error: 'POST only' })
    const body = await readBody(req)
    const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined
    if (id) await services.codexQuota.refreshAccount(id)
    else await services.codexQuota.refreshAll()
    sendJson(res as RawRes, 200, { ok: true, status: buildStatus(services) })
  })
}

function handlePoolMode(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') return sendJson(res as RawRes, 405, { error: 'POST only' })
    const body = await readBody(req)
    const mode = body.mode === 'round-robin' ? 'round-robin' : 'sticky'
    services.codexPool.setMode(mode)
    sendJson(res as RawRes, 200, { ok: true, status: buildStatus(services) })
  })
}

export function register(reg: RouteRegistrar, services: HostServices): void {
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/status', handler: (req, res) => handleStatus(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/auth/begin', handler: (req, res) => handleAuthBegin(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/auth/status', handler: (req, res) => handleAuthStatus(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/auth/complete', handler: (req, res) => handleAuthComplete(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/auth/cancel', handler: (req, res) => handleAuthCancel(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/account/api-key', handler: (req, res) => handleAddApiKey(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/account/remove', handler: (req, res) => handleAccountMutation(services, req, res, 'remove') })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/account/enable', handler: (req, res) => handleAccountMutation(services, req, res, 'enable') })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/account/active', handler: (req, res) => handleAccountMutation(services, req, res, 'active') })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/account/priority', handler: (req, res) => handleAccountMutation(services, req, res, 'priority') })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/account/proxy', handler: (req, res) => handleAccountMutation(services, req, res, 'proxy') })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/account/clear-cooldown', handler: (req, res) => handleAccountMutation(services, req, res, 'clear-cooldown') })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/quota/refresh', handler: (req, res) => handleQuotaRefresh(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/codex/pool/mode', handler: (req, res) => handlePoolMode(services, req, res) })
}
