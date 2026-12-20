import test from 'node:test'
import assert from 'node:assert/strict'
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
