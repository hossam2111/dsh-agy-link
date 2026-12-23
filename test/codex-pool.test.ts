import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexPoolManager } from '../src/domain/codex/store.ts'
import { writeCodexAuth } from '../src/domain/codex/auth-files.ts'
import { buildOpenAiAuthUrl, extractAuthCode } from '../src/runtime/codex/oauth.ts'
import { parseCodexQuotaHeaders } from '../src/runtime/codex/quota.ts'
import { buildResponsesPayload } from '../src/provider/codex/messages.ts'
import { parseCodexSseStream } from '../src/provider/codex/sse.ts'

function makeFakeJwt(payload: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${hdr}.${body}.sig`
}

describe('OpenAI Codex Multi-Account Pool', () => {
  it('bootstraps primary account and rotates on cooldown / round-robin', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'codex-pool-test-'))
    try {
      const poolDir = join(tmp, 'pool')
      const sysDir = join(tmp, 'sys')
      writeCodexAuth(sysDir, {
        auth_mode: 'chatgpt',
        tokens: {
          access_token: 'tok_1',
          refresh_token: 'ref_1',
          id_token: makeFakeJwt({ email: 'primary@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }),
          account_id: 'org_1',
        },
      })

      const pool = new CodexPoolManager(poolDir, sysDir)
      assert.equal(pool.getAccounts().length, 1)
      assert.equal(pool.getAccounts()[0]!.email, 'primary@example.com')

      const dir2 = pool.createAccountDir('acc2')
      writeCodexAuth(dir2, { auth_mode: 'api_key', OPENAI_API_KEY: 'sk-test-123' })
      const acc2 = pool.upsertAccount({ id: 'acc2', alias: 'Backup API', authMode: 'api-key', dir: dir2 })
      assert.equal(pool.getAccounts().length, 2)

      // Sticky picks primary repeatedly
      assert.equal(pool.selectAccount()?.id, 'codex_primary')
      assert.equal(pool.selectAccount()?.id, 'codex_primary')

      // Manual selection survives reloads and switches back in sticky mode.
      for (const id of [acc2.id, 'codex_primary']) {
        assert.ok(pool.setActiveAccount(id))
        assert.equal(new CodexPoolManager(poolDir, sysDir).selectAccount()?.id, id)
      }

      // Cooldown forces failover to acc2
      pool.markCooldown('codex_primary', 60_000, '429')
      assert.equal(pool.selectAccount()?.id, acc2.id)

      assert.equal(pool.setActiveAccount('codex_primary'), false)
      assert.equal(pool.getPoolData().activeAccountId, acc2.id)

      // Clear cooldown & switch to round-robin
      pool.clearCooldown('codex_primary')
      pool.setMode('round-robin')
      const first = pool.selectAccount()?.id
      const second = pool.selectAccount()?.id
      assert.notEqual(first, second)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('parses OAuth callback URLs and builds PKCE authorize URL', () => {
    const url = buildOpenAiAuthUrl('chal_123', 'state_xyz')
    assert.ok(url.includes('client_id=app_EMoamEEZ73f0CkXaXp7hrann'))
    assert.ok(url.includes('code_challenge=chal_123'))
    assert.ok(url.includes('state=state_xyz'))

    assert.deepEqual(
      extractAuthCode('http://localhost:1455/auth/callback?code=abc123&state=state_xyz'),
      { code: 'abc123', state: 'state_xyz' },
    )
    assert.deepEqual(extractAuthCode('bare_code_999'), { code: 'bare_code_999' })
    assert.equal(extractAuthCode('   '), null)
  })

  it('parses x-codex-* quota headers', () => {
    const h = new Headers({
      'x-codex-primary-used-percent': '25',
      'x-codex-primary-window-minutes': '300',
      'x-codex-secondary-used-percent': '10',
      'x-codex-secondary-window-minutes': '10080',
      'x-codex-plan-type': 'team',
    })
    const q = parseCodexQuotaHeaders(h)
    assert.ok(q)
    assert.equal(q.planType, 'team')
    assert.equal(q.primary?.remainingFraction, 0.75)
    assert.equal(q.secondary?.remainingFraction, 0.9)
    assert.equal(q.limitReached, false)
  })

  it('maps Responses API payload and SSE stream chunks (reasoning, text, tool-call, usage)', async () => {
    const payload = buildResponsesPayload({
      provider: 'openai-codex-pool',
      model: 'gpt-5.6-luna',
      system: 'Be concise',
      reasoningEffort: 'medium' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] } as never],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
    }, 'chatgpt')
    assert.equal(payload.model, 'gpt-5.6-luna')
    assert.equal(payload.instructions, 'Be concise')
    assert.equal(payload.stream, true)
    assert.equal(payload.max_output_tokens, undefined)

    const sseLines = [
      'data: {"type":"response.reasoning_summary_text.delta","delta":"Thinking..."}',
      'data: {"type":"response.reasoning_summary_text.done"}',
      'data: {"type":"response.output_text.delta","delta":"Hello!"}',
      'data: {"type":"response.output_text.done"}',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":20},"output_tokens":10,"total_tokens":110}}}',
      '',
    ].join('\n')
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(sseLines))
        ctrl.close()
      },
    })
    const chunks = []
    for await (const c of parseCodexSseStream(stream)) chunks.push(c)

    assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === 'Thinking...'))
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'Hello!'))
    const usage = chunks.find((c) => c.type === 'usage')
    assert.ok(usage && usage.type === 'usage')
    assert.equal(usage.usage.inputTokens, 80)
    assert.equal(usage.usage.cacheReadTokens, 20)
    assert.equal(usage.usage.outputTokens, 10)
    const fin = chunks.find((c) => c.type === 'finish')
    assert.ok(fin && fin.type === 'finish' && fin.reason.kind === 'stop')
  })

  it('maps DSH 0.1.7+ role:tool results, filters agy_tool mirror history, and reconciles unpaired calls', () => {
    const payload = buildResponsesPayload({
      provider: 'openai-codex-pool',
      model: 'gpt-6.3-astra',
      tools: [
        { name: 'agy_tool', description: 'Internal mirror', parameters: { type: 'object' } },
        { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } },
      ],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Check files' }] },
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'agytc-5464c629-10bc-448e-ae57-4680a78b1912-4', name: 'agy_tool', arguments: '{"tool":"read_file"}' },
          ],
        },
        // DSH 0.1.7+ format for agy_tool mirror output -> becomes readable note, NOT function_call_output
        {
          role: 'tool',
          toolCallId: 'agytc-5464c629-10bc-448e-ae57-4680a78b1912-4',
          source: { kind: 'tool', callId: 'agytc-5464c629-10bc-448e-ae57-4680a78b1912-4' },
          content: [{ type: 'text', text: '418 lines, 139193 bytes' }],
        },
        // Real DSH 0.1.7+ tool call + role:tool output
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'real-call-0', name: 'read_file', arguments: '{"path":"a.ts"}' },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'real-call-0',
          source: { kind: 'tool', callId: 'real-call-0' },
          content: [{ type: 'text', text: 'export const ok = true' }],
        },
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'legacy-call-1', name: 'read_file', arguments: '{}' },
            { type: 'tool-call', id: 'aborted-call-2', name: 'run_command', arguments: '{}' },
          ],
        },
        // Legacy 0.1.x format: role: 'user' with tool-result block
        {
          role: 'user',
          source: { kind: 'tool', callId: 'legacy-call-1' },
          content: [{ type: 'tool-result', toolCallId: 'legacy-call-1', content: [{ type: 'text', text: 'ok' }] }],
        },
        // Orphaned output without a matching call should be dropped
        {
          role: 'tool',
          toolCallId: 'orphan-call-99',
          content: [{ type: 'text', text: 'stale' }],
        },
      ] as never,
    }, 'chatgpt')

    // agy_tool must be stripped from payload.tools
    const tools = payload.tools as Array<Record<string, unknown>>
    assert.deepEqual(tools.map((t) => t.name), ['read_file'])

    const input = payload.input as Array<Record<string, unknown>>
    const calls = input.filter((x) => x.type === 'function_call')
    const outputs = input.filter((x) => x.type === 'function_call_output')

    // agy_tool history call was converted to plain text note, never emitted as function_call
    assert.ok(JSON.stringify(input).includes('[Antigravity tool: read_file]'))
    assert.ok(JSON.stringify(input).includes('418 lines, 139193 bytes'))
    assert.deepEqual(
      calls.map((c) => c.call_id),
      ['real-call-0', 'legacy-call-1', 'aborted-call-2'],
    )
    assert.deepEqual(outputs, [
      {
        type: 'function_call_output',
        call_id: 'real-call-0',
        output: 'export const ok = true',
      },
      {
        type: 'function_call_output',
        call_id: 'aborted-call-2',
        output: 'Tool call interrupted before output was recorded.',
      },
      {
        type: 'function_call_output',
        call_id: 'legacy-call-1',
        output: 'ok',
      },
    ])
  })

  it('deduplicates accounts with the same email and supports dismissing primary without deleting ~/.codex', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'codex-pool-dedupe-'))
    try {
      const poolDir = join(tmp, 'pool')
      const sysDir = join(tmp, 'sys')
      writeCodexAuth(sysDir, {
        auth_mode: 'chatgpt',
        tokens: {
          access_token: 'tok_1',
          refresh_token: 'ref_1',
          id_token: makeFakeJwt({ email: 'user@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'team' } }),
          account_id: 'org_same',
        },
      })

      const pool = new CodexPoolManager(poolDir, sysDir)
      assert.equal(pool.getAccounts().length, 1)

      // Adding the same email via isolated OAuth updates the existing entry instead of creating a duplicate
      const isoDir = pool.createAccountDir('codex_iso')
      writeCodexAuth(isoDir, { auth_mode: 'chatgpt', tokens: { access_token: 'tok_2', refresh_token: 'ref_2' } })
      pool.upsertAccount({
        email: 'USER@example.com',
        chatgptAccountId: 'org_same',
        authMode: 'chatgpt',
        dir: isoDir,
      })
      assert.equal(pool.getAccounts().length, 1)
      assert.equal(pool.getAccounts()[0]!.systemHome, false)

      // Re-syncing from ~/.codex must not recreate a duplicate primary
      pool.syncPrimaryFromSystem()
      assert.equal(pool.getAccounts().length, 1)

      // Removing primary dismisses it permanently across reloads without touching sysDir
      const pool2 = new CodexPoolManager(join(tmp, 'pool2'), sysDir)
      assert.equal(pool2.getAccounts().length, 1)
      assert.equal(pool2.removeAccount('codex_primary'), true)
      assert.equal(pool2.getAccounts().length, 0)
      const reloaded = new CodexPoolManager(join(tmp, 'pool2'), sysDir)
      assert.equal(reloaded.getAccounts().length, 0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

it('bounds Codex call IDs without merging shared prefixes or losing outputs', () => {
  const ids = ['x'.repeat(90)+'a', 'x'.repeat(90)+'b', 'y'.repeat(64)]
  const messages = ids.flatMap(id => [
    { role: 'assistant', content: [{ type: 'tool-call', id, name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'done' }] },
  ])
  const input = buildResponsesPayload({ model: 'test', messages } as never, 'chatgpt').input as {call_id: string}[]
  const mapped = input.map(item => item.call_id)
  assert.equal(mapped.length, 6)
  assert.ok(mapped.every(id => id.length <= 64))
  assert.equal(new Set(mapped).size, 3)
  assert.deepEqual(mapped, [mapped[0], mapped[0], mapped[2], mapped[2], ids[2], ids[2]])
})

it('lists Codex only once while resolving existing sessions on both routes', async () => {
  const { CodexAdapter } = await import('../src/provider/codex/adapter.ts')
  const adapter = new CodexAdapter({ pool: {} as never, getDefaultProxy: () => undefined })
  const models = await adapter.listModels('openai-codex-pool')
  assert.ok(models.length)
  assert.equal((await adapter.listModels('openai-codex')).length, 0)
  for (const route of ['openai-codex', 'openai-codex-pool']) {
    assert.equal(adapter.providerInfo(route).id, route)
    assert.equal((await adapter.resolveModel(route, models[0]!.id)).provider, route)
  }
})
