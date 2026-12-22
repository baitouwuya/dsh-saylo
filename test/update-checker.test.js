import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { compareSemver, createUpdateChecker } from '../lib/update-checker.js'

test('compareSemver orders major, minor, patch and prerelease versions accurately', () => {
  assert.equal(compareSemver('0.8.0', '0.7.0'), 1)
  assert.equal(compareSemver('0.7.0', '0.8.0'), -1)
  assert.equal(compareSemver('v0.7.0', '0.7.0'), 0)
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1)
  assert.equal(compareSemver('0.8.0', '0.8.0-beta.1'), 1)
  assert.equal(compareSemver('0.8.0-beta.2', '0.8.0-beta.1'), 1)
  assert.equal(compareSemver('invalid', '0.7.0'), 0)
})

test('createUpdateChecker detects newer npm version, falls back to secondary registry, and respects checkUpdates=false', async () => {
  let checkUpdates = true
  const requested = []
  const fetchImpl = async url => {
    requested.push(url)
    if (url.includes('registry.npmjs.org')) throw new Error('network timeout')
    return { ok: true, json: async () => ({ version: '0.9.1' }) }
  }

  const checker = createUpdateChecker({}, () => ({ checkUpdates }), {
    packageName: 'dsh-saylo',
    currentVersion: '0.8.0',
    fetchImpl,
  })

  assert.equal(checker.status().updateAvailable, false)
  const st = await checker.checkNow()
  assert.equal(requested.length, 2)
  assert.match(requested[0], /registry\.npmjs\.org\/dsh-saylo\/latest/)
  assert.match(requested[1], /registry\.npmmirror\.com\/dsh-saylo\/latest/)
  assert.equal(st.updateAvailable, true)
  assert.equal(st.latestVersion, '0.9.1')
  assert.equal(st.releaseUrl, 'https://github.com/baitouwuya/dsh-saylo/releases/tag/v0.9.1')

  // Disabling checkUpdates immediately hides badge & latestVersion
  checkUpdates = false
  const disabled = checker.status()
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.updateAvailable, false)
  assert.equal(disabled.latestVersion, null)

  // Automatic background check skips when disabled
  const before = requested.length
  await checker.checkNow({ force: false })
  assert.equal(requested.length, before)

  checker.dispose()
})

test('createUpdateChecker reports up-to-date when npm version equals or is older than current', async () => {
  const checker = createUpdateChecker({}, () => ({ checkUpdates: true }), {
    packageName: 'dsh-saylo',
    currentVersion: '0.8.0',
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: '0.8.0' }) }),
  })
  const st = await checker.checkNow()
  assert.equal(st.updateAvailable, false)
  assert.equal(st.latestVersion, '0.8.0')
  assert.equal(st.error, '')
  checker.dispose()
})

test('applyUpdate invokes DSH pluginManager.updateBundle for registry installs and tracks steps', async () => {
  const listeners = new Map()
  const calls = []
  let resolveUpdate
  const pm = {
    async listBundles() {
      return [{ name: 'dsh-saylo', installed: true, availability: 'profile', source: '^0.8.0', update: 'registry' }]
    },
    updateBundle(name, version, opts) {
      calls.push({ method: 'updateBundle', name, version, opts })
      return new Promise(r => { resolveUpdate = r })
    },
    async cancelInstall(id) { calls.push({ method: 'cancelInstall', id }) },
  }
  const ctx = {
    get: k => (k === 'pluginManager' ? pm : undefined),
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
  }
  const checker = createUpdateChecker(ctx, () => ({ checkUpdates: true }), {
    packageName: 'dsh-saylo',
    currentVersion: '0.8.0',
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: '0.9.0' }) }),
  })
  const checked = await checker.checkNow()
  assert.equal(checked.installKind, 'registry')
  assert.equal(checked.canDshUpdate, true)

  const started = await checker.applyUpdate()
  assert.equal(started.updating, true)
  assert.equal(started.updateState, 'running')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'updateBundle')
  assert.equal(calls[0].name, 'dsh-saylo')
  assert.equal(calls[0].version, '0.9.0')

  const reqId = calls[0].opts.requestId
  listeners.get('plugin-manager/update-state')?.({ requestId: reqId, step: 'installing' })
  assert.equal(checker.status().updateStep, 'installing')

  await checker.cancelUpdate()
  assert.deepEqual(calls.at(-1), { method: 'cancelInstall', id: reqId })

  resolveUpdate({ from: '0.8.0', to: '0.9.0', step: 'install', result: { application: 'restart-required', changed: true } })
  await new Promise(r => setImmediate(r))
  const done = checker.status()
  assert.equal(done.updating, false)
  assert.equal(done.updateState, 'restart-required')
  assert.match(done.updateMessage, /0\.9\.0/)
  checker.dispose()
})

test('applyUpdate protects local file: dev symlinks and migrates tarball installs via installBundle', async () => {
  const localPm = {
    async listBundles() {
      return [{ name: 'dsh-saylo', installed: true, availability: 'profile', source: 'file:/tmp/dsh-saylo' }]
    },
    async updateBundle() { throw new Error('must not be called') },
  }
  const localChecker = createUpdateChecker({ get: k => (k === 'pluginManager' ? localPm : undefined) }, () => ({ checkUpdates: true }), {
    packageName: 'dsh-saylo',
    currentVersion: '0.8.0',
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: '0.9.0' }) }),
  })
  const localCheck = await localChecker.checkNow()
  assert.equal(localCheck.installKind, 'local')
  assert.equal(localCheck.canDshUpdate, false)
  const localRes = await localChecker.applyUpdate('0.9.0')
  assert.equal(localRes.updateState, 'error')
  assert.match(localRes.updateError, /本地开发目录/)
  localChecker.dispose()

  const tarballCalls = []
  const tarballPm = {
    async listBundles() {
      return [{ name: 'dsh-saylo', installed: true, availability: 'profile', source: 'https://github.com/baitouwuya/dsh-saylo/releases/download/v0.8.0/dsh-saylo-0.8.0.tgz' }]
    },
    async installBundle(spec, opts) {
      tarballCalls.push({ spec, opts })
      return { application: 'applied', changed: true }
    },
  }
  const tarballChecker = createUpdateChecker({ get: k => (k === 'pluginManager' ? tarballPm : undefined) }, () => ({ checkUpdates: true }), {
    packageName: 'dsh-saylo',
    currentVersion: '0.8.0',
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: '0.9.0' }) }),
  })
  const tCheck = await tarballChecker.checkNow()
  assert.equal(tCheck.installKind, 'tarball')
  assert.equal(tCheck.canDshUpdate, true)
  await tarballChecker.applyUpdate('0.9.0')
  await new Promise(r => setImmediate(r))
  assert.equal(tarballCalls.length, 1)
  assert.equal(tarballCalls[0].spec, 'dsh-saylo@0.9.0')
  assert.equal(tarballChecker.status().updateState, 'applied')
  tarballChecker.dispose()
})

test('concurrent applyUpdate calls share the lock while listBundles is pending', async () => {
  const inspection = Promise.withResolvers(), update = Promise.withResolvers()
  let inspections = 0
  const calls = [], listeners = new Set()
  const checker = createUpdateChecker({
    pluginManager: {
      listBundles() { inspections++; return inspection.promise },
      updateBundle(name, version, { requestId }) { calls.push({ version, requestId }); return update.promise },
    },
    on(event, fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }, () => ({}))
  const first = checker.applyUpdate('1.0.0')
  const second = checker.applyUpdate('2.0.0')
  assert.equal(checker.status().updating, true)
  assert.equal(inspections, 1)
  inspection.resolve([{ name: 'dsh-saylo', installed: true, update: 'registry' }])
  await Promise.all([first, second])
  assert.deepEqual(calls.map(x => x.version), ['1.0.0'])
  assert.equal(listeners.size, 2)
  const [late] = listeners
  checker.dispose()
  assert.equal(listeners.size, 0)
  late({ requestId: calls[0].requestId, step: 'late' })
  update.resolve({ result: { application: 'applied' } })
  await update.promise
  assert.equal(checker.status().updateStep, '')
  assert.equal(checker.status().updating, false)
  assert.equal(checker.status().updateState, 'idle')
})

test('disposing during install inspection never launches an update', async () => {
  const inspection = Promise.withResolvers()
  let installs = 0
  const checker = createUpdateChecker({ pluginManager: {
    listBundles: () => inspection.promise,
    installBundle() { installs++ },
  } }, () => ({}))
  const pending = checker.applyUpdate('1.0.0')
  checker.dispose()
  inspection.resolve([])
  assert.equal((await pending).updating, false)
  assert.equal(installs, 0)
})

test('cancelled inspections cannot change the next update or leave progress listeners behind', async () => {
  const ctx = new EventEmitter(), gate = Promise.withResolvers(), change = Promise.withResolvers()
  let requestId, inspections = 0
  ctx.pluginManager = {
    listBundles: () => inspections++ ? [] : gate.promise,
    installBundle(spec, opts) { requestId = opts.requestId; return change.promise },
  }
  const checker = createUpdateChecker(ctx, () => ({}))
  const first = checker.applyUpdate('1.0.0')
  await checker.cancelUpdate()
  await checker.applyUpdate('2.0.0')
  gate.resolve([{ name: 'dsh-saylo', installed: true, source: 'file:/tmp/local' }])
  await first
  assert.equal(checker.status().installKind, 'unknown')
  ctx.emit('plugin-manager/install-progress', { requestId, phase: 'installing' })
  assert.equal(checker.status().updateStep, 'installing')
  change.resolve({ application: 'applied' })
  await change.promise
  assert.deepEqual(ctx.eventNames(), [])
  assert.equal(checker.status().updateState, 'applied')
  checker.dispose()
})

test('tarball migration removes old bundle first and still installs registry version even after HMR dispose', async () => {
  const calls = []
  let checker
  const pm = {
    async listBundles() {
      return [{
        name: 'dsh-saylo',
        installed: true,
        enabled: true,
        availability: 'profile',
        source: 'https://github.com/baitouwuya/dsh-saylo/archive/refs/tags/v0.11.0.tar.gz',
      }]
    },
    async removeBundle(name) {
      calls.push({ method: 'removeBundle', name })
      // Simulate Cordis HMR disposing the old plugin instance while removing it.
      checker.dispose()
      return { application: 'applied', changed: true }
    },
    async installBundle(spec, opts) {
      calls.push({ method: 'installBundle', spec, opts })
      return { application: 'applied', changed: true }
    },
  }
  checker = createUpdateChecker({ get: k => (k === 'pluginManager' ? pm : undefined) }, () => ({ checkUpdates: true }), {
    packageName: 'dsh-saylo',
    currentVersion: '0.11.0',
  })
  await checker.applyUpdate('0.11.5')
  await new Promise(r => setImmediate(r))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], { method: 'removeBundle', name: 'dsh-saylo' })
  assert.equal(calls[1].method, 'installBundle')
  assert.equal(calls[1].spec, 'dsh-saylo@0.11.5')
  assert.equal(calls[1].opts.enabled, true)
})

test('tarball migration rolls back to previous tarball source when registry install fails', async () => {
  const prevUrl = 'https://github.com/baitouwuya/dsh-saylo/archive/refs/tags/v0.11.0.tar.gz'
  const calls = []
  const pm = {
    async listBundles() {
      return [{ name: 'dsh-saylo', installed: true, enabled: true, availability: 'profile', source: prevUrl }]
    },
    async removeBundle(name) {
      calls.push({ method: 'removeBundle', name })
      return { application: 'applied', changed: true }
    },
    async installBundle(spec, opts) {
      calls.push({ method: 'installBundle', spec, opts })
      if (spec === 'dsh-saylo@0.11.5') {
        return { application: 'failed', error: { diagnostic: 'network timeout' } }
      }
      return { application: 'applied', changed: true }
    },
  }
  const checker = createUpdateChecker({ get: k => (k === 'pluginManager' ? pm : undefined) }, () => ({ checkUpdates: true }), {
    packageName: 'dsh-saylo',
    currentVersion: '0.11.0',
  })
  await checker.applyUpdate('0.11.5')
  await new Promise(r => setImmediate(r))
  assert.deepEqual(calls.map(c => `${c.method}:${c.name ?? c.spec}`), [
    'removeBundle:dsh-saylo',
    'installBundle:dsh-saylo@0.11.5',
    `installBundle:${prevUrl}`,
  ])
  assert.equal(checker.status().updateState, 'error')
  assert.match(checker.status().updateError, /network timeout/)
  assert.match(checker.status().updateError, /已自动回滚至原版本/)
  checker.dispose()
})
