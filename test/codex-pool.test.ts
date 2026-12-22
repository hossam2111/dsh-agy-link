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

      // Cooldown forces failover to acc2
      pool.markCooldown('codex_primary', 60_000, '429')
      assert.equal(pool.selectAccount()?.id, acc2.id)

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
})
