// /codex slash command: inspect & manage the OpenAI Codex multi-account pool from chat.
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { CodexPoolManager } from '../../domain/codex/store.ts'
import type { CodexAuthFlow } from '../../runtime/codex/oauth.ts'
import type { CodexQuotaService } from '../../runtime/codex/quota.ts'

export interface CodexCommandDeps {
  pool: () => CodexPoolManager
  auth: () => CodexAuthFlow
  quota: () => CodexQuotaService
}

function ok(text: string): CommandResult {
  return { kind: 'success', text }
}

function err(text: string): CommandResult {
  return { kind: 'error', text }
}

function formatPct(frac?: number): string {
  if (typeof frac !== 'number' || !Number.isFinite(frac)) return '—'
  return `${Math.round(frac * 100)}%`
}

function renderStatus(pool: CodexPoolManager): string {
  const data = pool.getPoolData()
  if (data.accounts.length === 0) {
    return 'No OpenAI Codex accounts configured yet.\nOpen Settings → OpenAI Codex (or click AGY → OpenAI Codex) to add a ChatGPT account or API key.'
  }
  const lines = [
    `OpenAI Codex Pool (${data.accounts.length} accounts, mode: ${data.mode})`,
    'Provider in /model: OpenAI Codex (Multi-Account) [openai-codex-pool]',
    '',
  ]
  for (const acc of data.accounts) {
    const active = acc.id === data.activeAccountId ? ' [ACTIVE]' : ''
    const state = !acc.enabled
      ? 'DISABLED'
      : acc.authRequired
        ? 'AUTH REQUIRED'
        : acc.cooldownUntil && acc.cooldownUntil > Date.now()
          ? 'COOLDOWN'
          : 'READY'
    const q5 = formatPct(acc.quota?.primary?.remainingFraction)
    const q7 = formatPct(acc.quota?.secondary?.remainingFraction)
    const plan = acc.planType || acc.authMode
    lines.push(`- ${acc.alias}${acc.email ? ` (${acc.email})` : ''} [${plan}] · ${state}${active} · 5h: ${q5} · Weekly: ${q7}`)
  }
  return lines.join('\n')
}

async function handle(deps: CodexCommandDeps, invocation?: CommandInvocation): Promise<CommandResult> {
  const rawArgs = invocation?.rawInput ?? ''
  const args = rawArgs.trim().split(/\s+/).filter(Boolean)
  const sub = (args[0] ?? 'status').toLowerCase()
  const pool = deps.pool()

  if (sub === 'status' || sub === 'pool') {
    pool.syncPrimaryFromSystem()
    return ok(renderStatus(pool))
  }

  if (sub === 'refresh') {
    await deps.quota().refreshAll()
    return ok(renderStatus(pool))
  }

  if (sub === 'use' && args[1]) {
    const needle = args.slice(1).join(' ').toLowerCase()
    const match = pool.getAccounts().find(
      (a) => a.id.toLowerCase() === needle || a.alias.toLowerCase() === needle || a.email?.toLowerCase() === needle,
    )
    if (!match) return err(`Codex account not found: ${args.slice(1).join(' ')}`)
    if (!pool.setActiveAccount(match.id)) return err('Account unavailable. Check quota, cooldown and sign-in.')
    return ok(`Active OpenAI Codex account set to: ${match.alias}${match.email ? ` (${match.email})` : ''}`)
  }

  if (sub === 'mode' && (args[1] === 'sticky' || args[1] === 'round-robin')) {
    pool.setMode(args[1])
    return ok(`OpenAI Codex pool mode set to: ${args[1]}`)
  }

  if (sub === 'add') {
    const alias = args.slice(1).join(' ').trim() || undefined
    const st = await deps.auth().begin({ alias })
    return ok(`Open this URL in your browser to sign in with ChatGPT:\n${st.authUrl}\n\n(Or open Settings → OpenAI Codex to manage accounts visually.)`)
  }

  return ok('Usage: /codex [status | add [alias] | refresh | use <alias|email|id> | mode <sticky|round-robin>]')
}

export function codexCommandDefinition(deps: CodexCommandDeps): CommandDefinition {
  return {
    name: 'codex',
    description: 'Manage the OpenAI Codex / ChatGPT multi-account pool',
    input: { hint: '[status | add [alias] | refresh | use <alias|email> | mode <sticky|round-robin>]' },
    handler: (invocation) => handle(deps, invocation),
  }
}
