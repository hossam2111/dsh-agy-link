// Focused unit coverage for domain helpers that had no direct test before the
// Phase 5a move. The bucket/identity helpers keep their existing coverage in
// test/quota.test.ts and test/pool.test.ts (they are re-exported unchanged);
// only the atomic JSON writer lacked a direct, isolated test.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from '../src/domain/accounts/paths.ts'

test('writeJsonAtomic publishes a complete JSON snapshot with no temp residue', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-write-json-atomic-'))
  try {
    const file = join(dir, 'pool.json')
    writeJsonAtomic(file, '{"accounts":[]}')
    assert.equal(readFileSync(file, 'utf8'), '{"accounts":[]}')
    assert.equal(readdirSync(dir).filter((n) => n.endsWith('.tmp')).length, 0, 'no temp file may survive')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeJsonAtomic refuses to publish an unparsable snapshot over a good file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-write-json-atomic-'))
  try {
    const file = join(dir, 'pool.json')
    writeFileSync(file, '{"keep":true}')
    assert.throws(() => writeJsonAtomic(file, 'not-json'))
    // The JSON round-trip guard fires before the rename, so the real file is intact.
    assert.equal(readFileSync(file, 'utf8'), '{"keep":true}')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


// ---- Risk Control & Proto3 Zero-Quota Regression Tests ----
import { buildFamilyQuotas, buildModelsCatalog } from '../src/domain/quota/parse.ts'
import { summaryHasArgonGroup } from '../src/domain/quota/buckets.ts'
import { AGY_ENDPOINTS } from '../src/host/oauth.ts'

test('risk-control: AGY_ENDPOINTS never includes enterprise cloudcode-pa.googleapis.com', () => {
  assert.equal(AGY_ENDPOINTS[0], 'https://daily-cloudcode-pa.googleapis.com')
  assert.equal(
    AGY_ENDPOINTS.includes('https://cloudcode-pa.googleapis.com'),
    false,
    'enterprise cloudcode-pa returns 429/403 and divergent 100% quotas on consumer OAuth',
  )
})

test('proto3 zero-quota omission: omitted remainingFraction with resetTime normalizes to 0 (exhausted)', () => {
  const now = Date.parse('2026-11-18T02:00:00Z')
  const futureReset = '2026-11-18T06:00:00Z'
  const weeklyReset = '2026-11-24T00:00:00Z'

  const catalog = buildModelsCatalog(
    {
      models: {
        'gemini-4-hydrogen': {
          displayName: 'Gemini 4 Hydrogen',
          // Proto3 omits 0.0 remainingFraction on exhausted models!
          quotaInfo: { resetTime: futureReset },
        },
      },
    },
    {
      buckets: [
        { modelId: 'claude-sonnet-5-5', resetTime: futureReset },
      ],
    },
  )

  const { familyQuotas } = buildFamilyQuotas({
    summary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            // Proto3 omits 0.0 remainingFraction!
            { bucketId: 'gemini-5h', window: '5h', resetTime: futureReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4, resetTime: weeklyReset },
          ],
        },
      ],
    },
    modelsCatalog: catalog,
    prevQuotas: {},
    now,
  })

  assert.equal(familyQuotas.google?.remainingFraction, 0, 'omitted 5h remainingFraction with resetTime must be 0')
  assert.equal(familyQuotas.google?.models?.[0]?.remainingFraction, 0, 'exhausted model entry must not be dropped or treated as 100%')
  assert.equal(familyQuotas.anthropic?.remainingFraction, 0, 'omitted userQuota bucket remainingFraction with resetTime must be 0')
})

// ---- A shared pool that *mentions* Argon must not become a dedicated Argon pool ----

test('group description listing "Gemini 4 Argon" does not make the shared Gemini pool an Argon pool', () => {
  // agy 1.5.12 changed the plain `Gemini Models` group description to enumerate
  // its members: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon,
  // Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash". Matching "argon" in
  // the description therefore filed the SHARED pool under `argon` and left
  // `google` without its weekly numbers (observed live 2026-11-19).
  const now = Date.parse('2026-11-19T02:00:00Z')
  const fiveHourReset = '2026-11-19T06:06:42Z'
  const weeklyReset = '2026-11-25T02:36:02Z'

  const { familyQuotas } = buildFamilyQuotas({
    summary: {
      groups: [
        {
          displayName: 'Gemini Models',
          description:
            'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.83, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.72, resetTime: weeklyReset },
          ],
        },
      ],
    },
    modelsCatalog: {},
    prevQuotas: {},
    now,
  })

  assert.equal(familyQuotas.argon, undefined, 'the shared Gemini pool must not be filed as a dedicated Argon pool')
  assert.equal(familyQuotas.google?.weeklyFraction, 0.72, 'the Gemini weekly bucket must survive on google')
  assert.equal(familyQuotas.google?.remainingFraction, 0.83)
  assert.equal(familyQuotas.google?.weeklyResetTime, weeklyReset)
})

test('a genuinely dedicated Argon group is still detected by its name or bucket id', () => {
  // Name evidence ("Gemini 4 Argon").
  assert.equal(
    summaryHasArgonGroup([
      { displayName: 'Gemini 4 Argon', buckets: [{ bucketId: 'argon-weekly' }] },
    ]),
    true,
    'a group named after Argon is a dedicated pool',
  )
  // Bucket-id evidence, even when the display name is generic.
  assert.equal(
    summaryHasArgonGroup([
      { displayName: 'Extra models', buckets: [{ bucketId: 'argon-weekly' }] },
    ]),
    true,
    'an argon bucket id is a dedicated pool',
  )
  // Description-only mention is NOT evidence (agy >= 1.5.12 enumeration).
  assert.equal(
    summaryHasArgonGroup([
      {
        displayName: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Argon, Gemini 4 Carbon',
        buckets: [{ bucketId: 'gemini-weekly' }],
      },
    ]),
    false,
    'a description that merely lists Argon must not mark a dedicated pool',
  )
})

test('shared 3p-5h exhaustion clamps stub 1.0 per-model entries in buildFamilyQuotas', () => {
  const now = Date.parse('2026-12-12T23:58:00Z')
  const reset5h = '2026-12-13T03:55:29Z'
  const resetWeekly = '2026-12-19T22:55:29Z'
  const { familyQuotas } = buildFamilyQuotas({
    summary: {
      groups: [
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: resetWeekly },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 0, resetTime: reset5h },
          ],
        },
      ],
    },
    modelsCatalog: {
      'claude-opus-5-5-high': {
        displayName: 'Claude Opus 5.5 (High)',
        quotaInfo: { remainingFraction: 1, resetTime: '2026-12-13T04:58:00Z' },
      },
    },
    prevQuotas: {},
    now,
  })
  assert.equal(familyQuotas.anthropic?.remainingFraction, 0)
  assert.equal(familyQuotas.anthropic?.models?.[0]?.remainingFraction, 0)
  assert.equal(familyQuotas.anthropic?.models?.[0]?.resetTime, reset5h)
})

test('per-model quota benching and clear-cooldown priority prefer healthy accounts', async () => {
  const { isQuotaBenched, orderByExpiry } = await import('../src/domain/accounts/selection.ts')
  const now = Date.parse('2026-12-12T23:58:00Z')
  const futureReset = '2026-12-13T03:55:29Z'

  const partial = {
    id: 'acc_partial',
    alias: 'partial',
    dir: '',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {
      anthropic: {
        remainingFraction: 0.8,
        resetTime: futureReset,
        models: [
          { modelId: 'claude-opus-5-5-high', remainingFraction: 0, resetTime: futureReset },
          { modelId: 'claude-sonnet-5-5-high', remainingFraction: 0.8, resetTime: futureReset },
        ],
      },
    },
  }
  assert.equal(isQuotaBenched(partial, 'anthropic', now, 'claude-opus-5-5'), true, 'drained opus model is benched')
  assert.equal(isQuotaBenched(partial, 'anthropic', now, 'claude-sonnet-5-5'), false, 'healthy sonnet sibling remains eligible')

  const drainedCleared = {
    id: 'acc_drained',
    alias: 'drained',
    dir: '',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotaGateClearedAt: { anthropic: now },
    quotas: {
      anthropic: {
        remainingFraction: 0,
        resetTime: '2026-12-13T03:00:00Z',
        weeklyFraction: 0.5,
        weeklyResetTime: '2026-12-19T00:00:00Z',
        updatedAt: now - 1000,
      },
    },
  }
  const healthy = {
    id: 'acc_healthy',
    alias: 'healthy',
    dir: '',
    enabled: true,
    createdAt: 2,
    cooldowns: {},
    quotas: {
      anthropic: {
        remainingFraction: 1,
        resetTime: '2026-12-13T04:58:00Z',
        weeklyFraction: 1,
        weeklyResetTime: '2026-12-19T23:00:00Z',
        updatedAt: now,
      },
    },
  }
  const ordered = orderByExpiry([drainedCleared, healthy], [drainedCleared, healthy], 'anthropic', undefined, now)
  assert.equal(ordered[0]?.id, 'acc_healthy', 'healthy account must beat drained account even after /agy clear-cooldown')
})

test('recordFailure immediately drops existing family quota to 0% on quota-exhausted 429s', async () => {
  const { AccountPoolManager } = await import('../src/host/pool.ts')
  const dir = mkdtempSync(join(tmpdir(), 'agy-429-zero-'))
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.getAccounts()[0]!
    pool.updateAccountQuotas(acc.id, {
      anthropic: {
        remainingFraction: 0.75,
        weeklyFraction: 0.9,
        models: [{ modelId: 'claude-opus-5-5-high', remainingFraction: 0.75 }],
      },
    })
    pool.recordFailure(acc.id, 'anthropic', 'RESOURCE_EXHAUSTED (code 429): 5-hour third-party usage limit reached. Resets in 3h10m0s.')
    const updated = pool.getAccount(acc.id)!
    assert.equal(updated.quotas.anthropic?.remainingFraction, 0, 'family remainingFraction must immediately drop to 0 on 429 exhaustion')
    assert.equal(updated.quotas.anthropic?.models?.[0]?.remainingFraction, 0, 'model row must also clamp to 0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
