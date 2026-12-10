import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ManagedAccount } from '../src/common/pool-types.ts'
import { explainIneligibility } from '../src/domain/accounts/selection.ts'
import { isStoredCredentialReady } from '../src/host/credential-readiness.ts'
import { AccountPoolManager } from '../src/host/pool.ts'

const tokenPath = (account: ManagedAccount): string => join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
const fakeCredential = '{"token":{"refresh_token":"fake-test-only"}}'

for (const state of ['absent', 'empty', 'whitespace', 'unreadable'] as const) {
  test(`Windows ${state} credential is skipped dynamically without mutation`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-credential-readiness-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    let unreadable = state === 'unreadable'
    const pool = new AccountPoolManager(dir, (account) => isStoredCredentialReady(account, 'win32', (file) => {
      if (unreadable) throw Object.assign(new Error('fake denied read'), { code: 'EACCES' })
      return readFileSync(file, 'utf8')
    }))
    const primary = pool.getAccount('acc_primary')!
    const account = pool.createAccountSlot('Fake isolated account')
    const file = tokenPath(account)
    if (state !== 'absent') writeFileSync(file, state === 'empty' ? '' : state === 'whitespace' ? ' \r\n\t' : fakeCredential)
    // Even a valid backup must not be restored or changed by eligibility checks.
    writeFileSync(file + '.bak', fakeCredential)
    pool.setActiveAccount(account.id)
    for (let turn = 0; turn < 3; turn++) {
      assert.equal(pool.isAccountEligible(account, 'google'), false)
      assert.equal(pool.isAccountEligibleForModel(account, 'google', 'gemini-3.1-pro'), false)
      assert.equal(pool.explainIneligibility(account, 'google'), 'credential-unavailable')
      assert.equal(pool.selectAccount('google')?.id, primary.id)
      assert.equal(pool.getActiveAccountId(), primary.id)
      assert.equal(pool.advanceAccount(primary.id, 'google'), null)
    }
    assert.equal(pool.getPoolData().accounts.find((a) => a.id === account.id)?.credentialUnavailable, true)
    assert.equal(account.authRequired, undefined)
    assert.equal(account.credentialUnavailable, undefined, 'diagnostic is not stored in the account cache')
    assert.equal(JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')).accounts.some((a: ManagedAccount) => 'credentialUnavailable' in a), false)
    assert.equal(readFileSync(file + '.bak', 'utf8'), fakeCredential)
    if (state === 'absent') assert.equal(existsSync(file), false)
    else assert.equal(readFileSync(file, 'utf8'), state === 'empty' ? '' : state === 'whitespace' ? ' \r\n\t' : fakeCredential)

    // With the system account disabled, neither active fallback nor selection
    // may bring the missing-credential account back into circulation.
    pool.setAccountEnabled(primary.id, false)
    assert.equal(pool.getActiveAccountId(), undefined)
    assert.equal(pool.selectAccount('google'), null)
    writeFileSync(file, fakeCredential)
    unreadable = false
    assert.equal(pool.isAccountEligible(account, 'google'), true)
    assert.equal(pool.isAccountEligibleForModel(account, 'google', 'gemini-3.1-pro'), true)
    assert.equal(pool.explainIneligibility(account, 'google'), null)
    assert.equal(pool.selectAccount('google')?.id, account.id)
    assert.equal(pool.getPoolData().accounts.find((a) => a.id === account.id)?.credentialUnavailable, false)
  })
}

test('readiness exempts OS-backed homes, not isolated accounts promoted to primary', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-credential-primary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pool = new AccountPoolManager(dir, (account) => isStoredCredentialReady(account, 'win32'))
  const primary = pool.getAccount('acc_primary')!
  const noRead = (): string => { throw new Error('must not read OS credentials') }
  assert.equal(isStoredCredentialReady(primary, 'win32', noRead), true)
  assert.equal(isStoredCredentialReady({ ...primary, dir, systemHome: true }, 'win32', noRead), true)
  assert.equal(isStoredCredentialReady({ ...primary, systemHome: false }, 'win32', noRead), true)
  const isolated = pool.createAccountSlot('Fake isolated primary')
  pool.setPrimaryAccount(isolated.id)
  assert.equal(pool.isAccountEligible(isolated, 'google'), false)
  assert.equal(pool.isAccountEligible(primary, 'google'), true)
  assert.equal(isStoredCredentialReady(isolated, 'linux', noRead), true)
  assert.equal(isStoredCredentialReady(isolated, 'darwin', noRead), true)
})

test('default host readiness reads only the selected isolated credential', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-credential-file-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const account: ManagedAccount = { id: 'fake', alias: 'Fake', dir, enabled: true, createdAt: 0, quotas: {}, cooldowns: {} }
  assert.equal(isStoredCredentialReady(account, 'win32'), false)
  mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
  writeFileSync(tokenPath(account), fakeCredential)
  assert.equal(isStoredCredentialReady(account, 'win32'), true)
  assert.equal(existsSync(tokenPath(account) + '.bak'), false)
  assert.equal(readFileSync(tokenPath(account), 'utf8'), fakeCredential)
  assert.equal(explainIneligibility(account, 'google', 0, undefined, undefined, false), 'credential-unavailable')
  assert.equal(explainIneligibility(account, 'google', 0), null, 'domain has no filesystem policy')
})
