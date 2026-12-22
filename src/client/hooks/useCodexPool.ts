// State & HTTP actions for the OpenAI Codex / ChatGPT multi-account pool UI.
import type { CodexAuthFlowState, CodexPoolMode, CodexStatusPayload } from '../../common/codex-types.ts'
import { getJson, postJson, win } from '../api.ts'
import { useEffect, useRef, useState } from '../react.ts'
import type { ToastType } from '../ui/Toast.ts'

const CODEX_BASE = '/plugins/agy-link/codex'

export interface CodexStatusResponse extends CodexStatusPayload {
  refreshing?: string[]
}

async function pollFlowOnce(
  flowId: string,
  setStatus: (s: CodexStatusResponse) => void,
  setFlow: (f: CodexAuthFlowState) => void,
  setAdding: (v: boolean) => void,
  stopPolling: () => void,
  showToast: (text: string, type?: ToastType) => void,
): Promise<void> {
  const res = await getJson<{ state: CodexAuthFlowState | null; status?: CodexStatusResponse }>(
    `${CODEX_BASE}/auth/status?flowId=${encodeURIComponent(flowId)}`,
  )
  if (!res) return
  if (res.status) setStatus(res.status)
  if (res.state) setFlow(res.state)
  if (res.state?.phase === 'done') {
    stopPolling()
    setAdding(false)
    showToast(`Connected ChatGPT account${res.state.email ? `: ${res.state.email}` : ''}`, 'success')
  } else if (res.state?.phase === 'failed') {
    stopPolling()
    showToast(res.state.error || 'Sign-in failed', 'error')
  }
}

type MutateFn = (actionKey: string, path: string, body: Record<string, unknown>, okMsg?: string) => Promise<void>

function buildPoolMutations(mutate: MutateFn) {
  return {
    removeAccount: (id: string) => mutate(`remove:${id}`, 'account/remove', { id }, 'Account removed'),
    toggleEnabled: (id: string, enabled: boolean) => mutate(`enable:${id}`, 'account/enable', { id, enabled }),
    setActive: (id: string) => mutate(`active:${id}`, 'account/active', { id }, 'Active account updated'),
    moveAccount: (id: string, delta: number) => mutate(`move:${id}`, 'account/priority', { id, delta }),
    saveProxy: (id: string, proxyUrl: string) => mutate(`proxy:${id}`, 'account/proxy', { id, proxyUrl }, 'Proxy saved'),
    clearCooldown: (id: string) => mutate(`cd:${id}`, 'account/clear-cooldown', { id }, 'Cooldown cleared'),
    refreshQuota: (id?: string) => mutate(id ? `refresh:${id}` : 'refresh:all', 'quota/refresh', id ? { id } : {}),
    setMode: (mode: CodexPoolMode) => mutate('mode', 'pool/mode', { mode }),
  }
}

export function useCodexPool(showToast: (text: string, type?: ToastType) => void) {
  const [status, setStatus] = useState<CodexStatusResponse | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [flow, setFlow] = useState<CodexAuthFlowState | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const refresh = async (): Promise<void> => {
    const data = await getJson<CodexStatusResponse>(`${CODEX_BASE}/status`)
    if (data) setStatus(data)
  }

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 15_000)
    return () => clearInterval(timer)
  }, [])

  const stopPolling = (): void => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }

  useEffect(() => () => stopPolling(), [])

  const startFlowPoll = (flowId: string): void => {
    stopPolling()
    pollRef.current = setInterval(() => {
      void pollFlowOnce(flowId, setStatus, setFlow, setAdding, stopPolling, showToast)
    }, 1500)
  }

  const beginOAuth = async (opts: { alias?: string; proxyUrl?: string; accountId?: string }): Promise<void> => {
    setBusy('auth:begin')
    try {
      const res = await postJson(`${CODEX_BASE}/auth/begin`, opts)
      if (!res?.ok || !res.state) {
        showToast(res?.error || 'Could not start OpenAI sign-in', 'error')
        return
      }
      setFlow(res.state as CodexAuthFlowState)
      setAdding(true)
      startFlowPoll(res.state.flowId)
      if (res.state.authUrl) win.open?.(res.state.authUrl, '_blank')
    } finally {
      setBusy(null)
    }
  }

  const completeOAuth = async (codeOrUrl: string): Promise<void> => {
    if (!codeOrUrl.trim()) return
    setBusy('auth:complete')
    try {
      const res = await postJson(`${CODEX_BASE}/auth/complete`, { code: codeOrUrl, flowId: flow?.flowId })
      if (res?.status) setStatus(res.status)
      if (res?.ok) {
        stopPolling()
        setFlow(null)
        setAdding(false)
        showToast('ChatGPT account added successfully', 'success')
      } else {
        showToast(res?.state?.error || res?.error || 'Failed to complete sign-in', 'error')
      }
    } finally {
      setBusy(null)
    }
  }

  const cancelOAuth = async (): Promise<void> => {
    stopPolling()
    if (flow?.flowId) await postJson(`${CODEX_BASE}/auth/cancel`, { flowId: flow.flowId })
    setFlow(null)
    setAdding(false)
  }

  const addApiKey = async (opts: { alias?: string; apiKey: string; proxyUrl?: string }): Promise<boolean> => {
    setBusy('auth:apikey')
    try {
      const res = await postJson(`${CODEX_BASE}/account/api-key`, opts)
      if (res?.status) setStatus(res.status)
      if (res?.ok) {
        setAdding(false)
        showToast('OpenAI API key account added', 'success')
        return true
      }
      showToast(res?.error || 'Could not add API key', 'error')
      return false
    } finally {
      setBusy(null)
    }
  }

  const mutate = async (actionKey: string, path: string, body: Record<string, unknown>, okMsg?: string): Promise<void> => {
    setBusy(actionKey)
    try {
      const res = await postJson(`${CODEX_BASE}/${path}`, body)
      if (res?.status) setStatus(res.status)
      if (res?.ok) {
        if (okMsg) showToast(okMsg, 'success')
      } else {
        showToast(res?.error || 'Action failed', 'error')
      }
    } finally {
      setBusy(null)
    }
  }

  return {
    status, busy, adding, setAdding, flow, refresh,
    beginOAuth, completeOAuth, cancelOAuth, addApiKey,
    ...buildPoolMutations(mutate),
  }
}
