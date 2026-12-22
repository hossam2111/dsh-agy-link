// OpenAI Codex / ChatGPT Multi-Account Pool settings console.
import type { CodexAccount, CodexQuotaWindow } from '../../common/codex-types.ts'
import { useCodexPool } from '../hooks/useCodexPool.ts'
import { h, useEffect, useRef, useState } from '../react.ts'
import { S } from '../styles.ts'
import { Button } from '../ui/Button.ts'
import { Row } from '../ui/Row.ts'
import { segGroup } from '../ui/SegGroup.ts'
import { Spinner } from '../ui/Spinner.ts'
import { Toast, type ToastNotice, type ToastType } from '../ui/Toast.ts'
import { CodexAddForm } from './CodexAddForm.ts'

function formatResetCountdown(resetAt?: string): string {
  if (!resetAt) return ''
  const diffMs = Date.parse(resetAt) - Date.now()
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'now'
  const mins = Math.round(diffMs / 60_000)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  const rem = mins % 60
  if (hrs < 24) return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`
  const days = Math.floor(hrs / 24)
  return `${days}d ${hrs % 24}h`
}

function renderQuotaRow(label: string, win?: CodexQuotaWindow): unknown {
  if (!win) return null
  const pct = Math.max(0, Math.min(100, Math.round(win.remainingFraction * 100)))
  const barColor = pct <= 15 ? '#ef4444' : pct <= 40 ? '#f59e0b' : '#10b981'
  const reset = formatResetCountdown(win.resetAt)
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '5px', fontSize: '11.5px' } },
    h('span', { style: { width: '58px', color: 'var(--agy-text-secondary)', flexShrink: 0 } }, label),
    h('div', {
      style: {
        flex: 1,
        height: '6px',
        borderRadius: '999px',
        background: 'rgba(148,163,184,0.2)',
        overflow: 'hidden',
      },
    },
      h('div', { style: { width: `${pct}%`, height: '100%', background: barColor, transition: 'width 0.3s ease' } }),
    ),
    h('span', { style: { width: '36px', textAlign: 'right', fontWeight: 600, color: barColor } }, `${pct}%`),
    reset ? h('span', { style: { width: '56px', textAlign: 'right', fontSize: '10.5px', color: 'var(--agy-text-secondary)' } }, `↻ ${reset}`) : null,
  )
}

function renderCardHeader(
  acc: CodexAccount,
  idx: number,
  total: number,
  isInUse: boolean,
  dotColor: string,
  busy: string | null,
  editingProxyId: string | null,
  actions: {
    setEditingProxyId: (id: string | null) => void
    setProxyDraft: (v: string) => void
    move: (id: string, delta: number) => void
    setActive: (id: string) => void
    refresh: (id: string) => void
    reauth: (acc: CodexAccount) => void
    toggleEnabled: (acc: CodexAccount) => void
    remove: (id: string) => void
  },
): unknown {
  const planBadge = acc.planType || (acc.authMode === 'api-key' ? 'API Key' : 'ChatGPT')
  return h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
      h('span', { style: { width: '8px', height: '8px', borderRadius: '50%', background: dotColor, flexShrink: 0 } }),
      h('div', { style: { minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 700, fontSize: '12.5px', color: 'var(--agy-text-primary)' } }, acc.alias),
          h('span', {
            style: {
              fontSize: '10px',
              padding: '1px 6px',
              borderRadius: '999px',
              background: 'rgba(59,130,246,0.14)',
              color: 'var(--dsw-alias-state-business-primary, #60a5fa)',
              textTransform: 'uppercase',
            },
          }, planBadge),
          isInUse ? h('span', {
            style: {
              fontSize: '10px',
              padding: '1px 6px',
              borderRadius: '999px',
              background: 'rgba(16,185,129,0.16)',
              color: '#10b981',
              fontWeight: 600,
            },
          }, 'In use') : null,
        ),
        acc.email ? h('div', { style: { fontSize: '11px', color: 'var(--agy-text-secondary)' } }, acc.email) : null,
      ),
    ),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
      h(Button, { variant: 'ghost', disabled: idx === 0 || busy !== null, onClick: () => actions.move(acc.id, -1), title: 'Move up' }, '↑'),
      h(Button, { variant: 'ghost', disabled: idx === total - 1 || busy !== null, onClick: () => actions.move(acc.id, 1), title: 'Move down' }, '↓'),
      !isInUse && acc.enabled ? h(Button, { variant: 'default', disabled: busy !== null, onClick: () => actions.setActive(acc.id) }, 'Use') : null,
      h(Button, { variant: 'default', disabled: busy !== null, onClick: () => actions.refresh(acc.id) },
        busy === `refresh:${acc.id}` ? Spinner() : 'Refresh'),
      acc.authMode === 'chatgpt' ? h(Button, { variant: 'default', disabled: busy !== null, onClick: () => actions.reauth(acc) }, 'Re-login') : null,
      h(Button, {
        variant: 'ghost',
        onClick: () => {
          if (editingProxyId === acc.id) {
            actions.setEditingProxyId(null)
          } else {
            actions.setEditingProxyId(acc.id)
            actions.setProxyDraft(acc.proxyUrl || '')
          }
        },
      }, 'Proxy'),
      h(Button, { variant: 'default', disabled: busy !== null, onClick: () => actions.toggleEnabled(acc) }, acc.enabled ? 'Disable' : 'Enable'),
      !acc.systemHome ? h(Button, { variant: 'danger', disabled: busy !== null, onClick: () => actions.remove(acc.id) }, 'Remove') : null,
    ),
  )
}

function renderAccountCard(
  acc: CodexAccount,
  idx: number,
  total: number,
  activeId: string | undefined,
  busy: string | null,
  editingProxyId: string | null,
  proxyDraft: string,
  actions: {
    setEditingProxyId: (id: string | null) => void
    setProxyDraft: (v: string) => void
    move: (id: string, delta: number) => void
    setActive: (id: string) => void
    refresh: (id: string) => void
    reauth: (acc: CodexAccount) => void
    toggleEnabled: (acc: CodexAccount) => void
    remove: (id: string) => void
    saveProxy: (id: string, val: string) => void
    clearCooldown: (id: string) => void
  },
): unknown {
  const hasCooldown = Boolean(acc.cooldownUntil && acc.cooldownUntil > Date.now())
  const isInUse = Boolean(acc.enabled && !acc.authRequired && activeId === acc.id)
  const dotColor = !acc.enabled ? '#64748b' : acc.authRequired ? '#ef4444' : hasCooldown ? '#f59e0b' : '#10b981'

  return h('div', {
    key: acc.id,
    className: 'agy-card-hover',
    style: {
      ...S.card!,
      padding: '10px 14px',
      marginBottom: '8px',
      opacity: acc.enabled ? 1 : 0.72,
      ...(isInUse ? { borderColor: 'var(--dsw-alias-state-business-primary, #3b82f6)' } : {}),
    },
  },
    renderCardHeader(acc, idx, total, isInUse, dotColor, busy, editingProxyId, actions),

    acc.authRequired ? h('div', { style: { marginTop: '6px', fontSize: '11.5px', color: '#ef4444' } },
      `Auth required: ${acc.authError || 'Please re-login'}`,
    ) : null,

    hasCooldown ? h('div', { style: { marginTop: '6px', fontSize: '11.5px', color: '#f59e0b', display: 'flex', alignItems: 'center', gap: '8px' } },
      h('span', null, `Cooldown (${formatResetCountdown(new Date(acc.cooldownUntil!).toISOString())}): ${acc.cooldownReason || 'Rate limited'}`),
      h(Button, { variant: 'ghost', onClick: () => actions.clearCooldown(acc.id) }, 'Clear'),
    ) : null,

    editingProxyId === acc.id ? h('div', { style: { display: 'flex', gap: '6px', marginTop: '8px' } },
      h('input', {
        type: 'text',
        placeholder: 'http://127.0.0.1:7890 (empty = system default)',
        value: proxyDraft,
        onChange: (e: { target: { value: string } }) => actions.setProxyDraft(e.target.value),
        style: {
          flex: 1,
          padding: '5px 8px',
          borderRadius: '6px',
          border: '1px solid var(--agy-border-color, rgba(148,163,184,0.3))',
          background: 'var(--agy-bg-input, rgba(0,0,0,0.12))',
          color: 'var(--agy-text-primary)',
          fontSize: '11.5px',
        },
      }),
      h(Button, {
        variant: 'primary',
        onClick: () => {
          actions.saveProxy(acc.id, proxyDraft)
          actions.setEditingProxyId(null)
        },
      }, 'Save'),
    ) : null,

    h('div', { style: { marginTop: '6px' } },
      acc.authMode === 'api-key'
        ? h('div', { style: { fontSize: '11px', color: 'var(--agy-text-secondary)' } }, 'Pay-as-you-go OpenAI API Key (no 5h/weekly quota cap)')
        : h('div', null,
            renderQuotaRow('5h Limit', acc.quota?.primary),
            renderQuotaRow('Weekly', acc.quota?.secondary),
            !acc.quota?.primary && !acc.quota?.secondary
              ? h('div', { style: { fontSize: '11px', color: 'var(--agy-text-secondary)' } },
                  acc.quota?.unavailableReason ? `Quota unavailable: ${acc.quota.unavailableReason}` : 'Click Refresh to fetch 5h & Weekly quota',
                )
              : null,
          ),
    ),
  )
}

export function CodexSection(): unknown {
  const [toast, setToast] = useState<ToastNotice | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [editingProxyId, setEditingProxyId] = useState<string | null>(null)
  const [proxyDraft, setProxyDraft] = useState('')

  useEffect(() => () => {
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current)
  }, [])

  const showToast = (text: string, type: ToastType = 'info'): void => {
    setToast({ text, type, id: Date.now() })
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToast(null), 6000)
  }

  const codex = useCodexPool(showToast)
  const pool = codex.status?.pool
  const accounts = pool?.accounts ?? []

  if (codex.status === null) {
    return h('div', { style: { ...S.container!, minHeight: '120px', display: 'flex', alignItems: 'center', justifyContent: 'center' } },
      h('span', { style: S.muted }, Spinner(), ' Loading OpenAI Codex pool...'),
    )
  }

  return h('div', { className: 'agy-console', style: S.container },
    h('div', { style: { ...S.card!, padding: '12px 14px', marginBottom: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
      h('div', null,
        h('div', { style: { fontWeight: 700, fontSize: '13.5px', color: 'var(--agy-text-primary)' } }, `OpenAI Codex / ChatGPT Pool (${accounts.length})`),
        h('div', { style: { fontSize: '11.5px', color: 'var(--agy-text-secondary)', marginTop: '2px' } },
          'Select "OpenAI Codex (Multi-Account)" in /model to enable automatic rotation & failover.',
        ),
      ),
      h('div', { style: { display: 'flex', gap: '6px' } },
        h(Button, {
          variant: 'primary',
          disabled: codex.busy !== null,
          onClick: () => codex.setAdding(true),
        }, '+ Add OpenAI / ChatGPT Account'),
        h(Button, {
          variant: 'default',
          disabled: codex.busy !== null,
          onClick: () => void codex.refreshQuota(),
        }, codex.busy === 'refresh:all' ? Spinner() : null, 'Refresh All'),
      ),
    ),

    h(Toast, { toast, onClose: () => setToast(null), t: (k: string) => k }),

    codex.adding ? h(CodexAddForm, {
      flow: codex.flow,
      busy: codex.busy,
      onBeginOAuth: codex.beginOAuth,
      onCompleteOAuth: codex.completeOAuth,
      onCancel: codex.cancelOAuth,
      onAddApiKey: codex.addApiKey,
      showToast,
    }) : null,

    accounts.length === 0
      ? h('div', { style: { ...S.card!, padding: '16px', textAlign: 'center', color: 'var(--agy-text-secondary)', fontSize: '12px' } },
          'No OpenAI / ChatGPT accounts yet. Click "+ Add OpenAI / ChatGPT Account" to connect via ChatGPT OAuth or an OpenAI API Key.',
        )
      : accounts.map((acc, idx) => renderAccountCard(acc, idx, accounts.length, pool?.activeAccountId, codex.busy, editingProxyId, proxyDraft, {
          setEditingProxyId,
          setProxyDraft,
          move: (id, d) => void codex.moveAccount(id, d),
          setActive: (id) => void codex.setActive(id),
          refresh: (id) => void codex.refreshQuota(id),
          reauth: (a) => void codex.beginOAuth({ accountId: a.id, alias: a.alias, proxyUrl: a.proxyUrl }),
          toggleEnabled: (a) => void codex.toggleEnabled(a.id, !a.enabled),
          remove: (id) => void codex.removeAccount(id),
          saveProxy: (id, v) => void codex.saveProxy(id, v),
          clearCooldown: (id) => void codex.clearCooldown(id),
        })),

    h('div', { style: { ...S.card!, padding: '10px 14px', marginTop: '10px' } },
      h(Row, {
        label: 'Pool Scheduling Mode',
        desc: 'Sticky drains one account before rotating; Round-robin spreads requests across all accounts.',
      },
        segGroup([
          h(Button, {
            key: 'sticky',
            variant: (pool?.mode ?? 'sticky') === 'sticky' ? 'primary' : 'default',
            style: { fontSize: '11.5px', padding: '4px 10px' },
            onClick: () => void codex.setMode('sticky'),
          }, 'Sticky (Drain)'),
          h(Button, {
            key: 'round-robin',
            variant: pool?.mode === 'round-robin' ? 'primary' : 'default',
            style: { fontSize: '11.5px', padding: '4px 10px' },
            onClick: () => void codex.setMode('round-robin'),
          }, 'Round-Robin'),
        ]),
      ),
    ),
  )
}
