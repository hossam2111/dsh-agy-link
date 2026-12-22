// Add-account form for OpenAI Codex (ChatGPT OAuth or OpenAI API Key).
import type { CodexAuthFlowState } from '../../common/codex-types.ts'
import { win } from '../api.ts'
import { h, useState } from '../react.ts'
import { S } from '../styles.ts'
import { Button } from '../ui/Button.ts'
import { Spinner } from '../ui/Spinner.ts'
import type { ToastType } from '../ui/Toast.ts'

export interface CodexAddFormProps {
  flow: CodexAuthFlowState | null
  busy: string | null
  onBeginOAuth: (opts: { alias?: string; proxyUrl?: string }) => Promise<void>
  onCompleteOAuth: (codeOrUrl: string) => Promise<void>
  onCancel: () => Promise<void>
  onAddApiKey: (opts: { alias?: string; apiKey: string; proxyUrl?: string }) => Promise<boolean>
  showToast: (text: string, type?: ToastType) => void
}

const inputStyle = {
  width: '100%',
  padding: '6px 9px',
  borderRadius: '6px',
  border: '1px solid var(--agy-border-color, rgba(148,163,184,0.3))',
  background: 'var(--agy-bg-input, rgba(0,0,0,0.12))',
  color: 'var(--agy-text-primary)',
  fontSize: '12px',
  boxSizing: 'border-box',
}

export function CodexAddForm(props: CodexAddFormProps): unknown {
  const { flow, busy, onBeginOAuth, onCompleteOAuth, onCancel, onAddApiKey, showToast } = props
  const [mode, setMode] = useState<'oauth' | 'api-key'>('oauth')
  const [alias, setAlias] = useState('')
  const [proxyUrl, setProxyUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [pastedCode, setPastedCode] = useState('')

  const copyAuthUrl = (): void => {
    if (!flow?.authUrl) return
    void win.navigator?.clipboard?.writeText(flow.authUrl)
      .then(() => showToast('Sign-in link copied — open it in any browser profile (e.g. MostLogin)', 'success'))
      .catch(() => showToast('Could not copy link', 'warn'))
  }

  return h('div', {
    style: {
      ...S.card!,
      padding: '12px 14px',
      marginBottom: '12px',
      borderColor: 'var(--dsw-alias-state-business-primary, #3b82f6)',
    },
  },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' } },
      h('div', { style: { display: 'flex', gap: '6px' } },
        h(Button, {
          variant: mode === 'oauth' ? 'primary' : 'default',
          style: { fontSize: '11.5px', padding: '4px 10px' },
          onClick: () => setMode('oauth'),
        }, 'ChatGPT OAuth'),
        h(Button, {
          variant: mode === 'api-key' ? 'primary' : 'default',
          style: { fontSize: '11.5px', padding: '4px 10px' },
          onClick: () => setMode('api-key'),
        }, 'OpenAI API Key'),
      ),
      h(Button, {
        variant: 'ghost',
        style: { fontSize: '11px', padding: '3px 8px' },
        onClick: () => void onCancel(),
      }, 'Cancel'),
    ),

    h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' } },
      h('input', {
        type: 'text',
        placeholder: 'Account alias (optional, e.g. Work Plus)',
        value: alias,
        onChange: (e: { target: { value: string } }) => setAlias(e.target.value),
        style: inputStyle,
      }),
      h('input', {
        type: 'text',
        placeholder: 'Proxy URL (optional, e.g. http://127.0.0.1:7890)',
        value: proxyUrl,
        onChange: (e: { target: { value: string } }) => setProxyUrl(e.target.value),
        style: inputStyle,
      }),
    ),

    mode === 'oauth'
      ? renderOAuthBody({ flow, busy, alias, proxyUrl, pastedCode, setPastedCode, onBeginOAuth, onCompleteOAuth, copyAuthUrl })
      : renderApiKeyBody({ busy, alias, proxyUrl, apiKey, setApiKey, onAddApiKey }),
  )
}

function renderOAuthBody(p: {
  flow: CodexAuthFlowState | null
  busy: string | null
  alias: string
  proxyUrl: string
  pastedCode: string
  setPastedCode: (v: string) => void
  onBeginOAuth: (opts: { alias?: string; proxyUrl?: string }) => Promise<void>
  onCompleteOAuth: (codeOrUrl: string) => Promise<void>
  copyAuthUrl: () => void
}): unknown {
  if (!p.flow || p.flow.phase === 'cancelled' || p.flow.phase === 'failed') {
    return h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
      h(Button, {
        variant: 'primary',
        disabled: p.busy !== null,
        onClick: () => void p.onBeginOAuth({ alias: p.alias || undefined, proxyUrl: p.proxyUrl || undefined }),
      }, p.busy === 'auth:begin' ? Spinner() : null, 'Open browser to sign in with ChatGPT'),
      p.flow?.error ? h('span', { style: { color: 'var(--agy-danger-text, #ef4444)', fontSize: '11.5px' } }, p.flow.error) : null,
    )
  }

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
      h(Button, {
        variant: 'primary',
        onClick: () => { if (p.flow?.authUrl) win.open?.(p.flow.authUrl, '_blank') },
      }, 'Open sign-in page again'),
      h(Button, { variant: 'default', onClick: p.copyAuthUrl }, 'Copy sign-in link'),
      h('span', { style: { fontSize: '11.5px', color: 'var(--agy-text-secondary)' } },
        p.flow.callbackListening
          ? 'Waiting for browser callback (or paste the redirected localhost URL below)...'
          : 'Sign in, then paste the redirected localhost URL or code below:',
      ),
    ),
    h('div', { style: { display: 'flex', gap: '6px' } },
      h('input', {
        type: 'text',
        placeholder: 'Paste http://localhost:1455/auth/callback?code=... or bare code',
        value: p.pastedCode,
        onChange: (e: { target: { value: string } }) => p.setPastedCode(e.target.value),
        style: inputStyle,
      }),
      h(Button, {
        variant: 'primary',
        disabled: !p.pastedCode.trim() || p.busy !== null,
        onClick: () => void p.onCompleteOAuth(p.pastedCode),
      }, p.busy === 'auth:complete' ? Spinner() : null, 'Complete'),
    ),
  )
}

function renderApiKeyBody(p: {
  busy: string | null
  alias: string
  proxyUrl: string
  apiKey: string
  setApiKey: (v: string) => void
  onAddApiKey: (opts: { alias?: string; apiKey: string; proxyUrl?: string }) => Promise<boolean>
}): unknown {
  return h('div', { style: { display: 'flex', gap: '6px' } },
    h('input', {
      type: 'password',
      placeholder: 'OpenAI API Key (sk-...)',
      value: p.apiKey,
      onChange: (e: { target: { value: string } }) => p.setApiKey(e.target.value),
      style: inputStyle,
    }),
    h(Button, {
      variant: 'primary',
      disabled: !p.apiKey.trim() || p.busy !== null,
      onClick: () => void p.onAddApiKey({ alias: p.alias || undefined, apiKey: p.apiKey, proxyUrl: p.proxyUrl || undefined }).then((ok) => {
        if (ok) p.setApiKey('')
      }),
    }, p.busy === 'auth:apikey' ? Spinner() : null, 'Add Key'),
  )
}
