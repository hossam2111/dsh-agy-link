import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { defaultConfig } from '../src/common/types.ts'
import { AgyAdapter } from '../src/host/adapter.ts'
import { ModelCatalog } from '../src/host/models.ts'
import { RunRegistry } from '../src/host/recording.ts'
import { SessionStore } from '../src/host/sessions.ts'

test('browser catalog contract works with the legacy SDK base: list, resolve, then modelRenames', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-catalog-compat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cfg = defaultConfig()
  const catalog = new ModelCatalog(async () => { throw new Error('offline fixture') }, cfg.fallbackModels, 300_000)
  const adapter = new AgyAdapter({
    getConfig: () => cfg, catalog, store: new SessionStore(join(dir, 'sessions.json')),
    runs: new RunRegistry(), bin: () => null, acquire: async () => () => {},
  })
  const models = await adapter.listModels('antigravity')
  assert.ok(models.length > 0)
  const resolved = await Promise.all(models.map(m => adapter.resolveModel('antigravity', m.id)))
  assert.equal(resolved.length, models.length)
  // The current host calls this unconditionally after list/resolve. The older
  // SDK base has no implementation, so status-only tests missed a TypeError.
  assert.equal(Object.hasOwn(AgyAdapter.prototype, 'modelRenames'), true)
  assert.deepEqual([...adapter.modelRenames('antigravity')], [])
  assert.equal(adapter.modelRenames('antigravity').get(models[0]!.id), undefined)
})
