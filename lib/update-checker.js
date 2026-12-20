import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const pkgJson = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'))

const DEFAULT_REGISTRIES = [
  'https://registry.npmjs.org',
  'https://registry.npmmirror.com',
]

export function compareSemver(a, b) {
  const parse = raw => {
    const m = String(raw || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
    if (!m) return null
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      pre: m[4] ? m[4].split('.') : [],
    }
  }
  const pa = parse(a), pb = parse(b)
  if (!pa || !pb) return 0
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1
  }
  if (!pa.pre.length && !pb.pre.length) return 0
  if (!pa.pre.length) return 1
  if (!pb.pre.length) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i], y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x) ? Number(x) : null
    const ny = /^\d+$/.test(y) ? Number(y) : null
    if (nx !== null && ny !== null) return nx > ny ? 1 : -1
    if (nx !== null) return -1
    if (ny !== null) return 1
    return x > y ? 1 : -1
  }
  return 0
}

export function createUpdateChecker(ctx, settings, {
  packageName = pkgJson.name || 'dsh-saylo',
  currentVersion = pkgJson.version || '0.0.0',
  registries = DEFAULT_REGISTRIES,
  fetchImpl = globalThis.fetch,
  intervalMs = 6 * 60 * 60 * 1000,
  initialDelayMs = 8000,
  timeoutMs = 6000,
} = {}) {
  let latestVersion = null
  let checkedAt = null
  let checking = false
  let error = ''
  let inFlight = null
  let initialTimer = null
  let periodicTimer = null
  let disposed = false
  const lifetime = new AbortController()

  function isEnabled() {
    try { return settings()?.checkUpdates !== false } catch { return true }
  }

  function status() {
    const enabled = isEnabled()
    const updateAvailable = Boolean(enabled && latestVersion && compareSemver(latestVersion, currentVersion) > 0)
    return {
      enabled,
      currentVersion,
      latestVersion: enabled ? latestVersion : null,
      updateAvailable,
      checking,
      checkedAt,
      error: enabled ? error : '',
      releaseUrl: latestVersion ? `https://github.com/baitouwuya/dsh-saylo/releases/tag/v${latestVersion}` : '',
      npmUrl: `https://www.npmjs.com/package/${packageName}`,
      installCommand: `npm install ${packageName}@latest`,
    }
  }

  async function fetchLatestFromRegistry(baseUrl) {
    const url = `${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(packageName)}/latest`
    const timerSignal = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([lifetime.signal, timerSignal])
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    const ver = typeof data?.version === 'string' ? data.version.trim() : ''
    if (!ver) throw new Error('Invalid registry response')
    return ver
  }

  async function checkNow({ force = true } = {}) {
    if (disposed || typeof fetchImpl !== 'function') return status()
    if (!force && !isEnabled()) return status()
    if (inFlight) return inFlight
    checking = true
    error = ''
    inFlight = (async () => {
      let lastErr = ''
      for (const reg of registries) {
        if (disposed) break
        try {
          const ver = await fetchLatestFromRegistry(reg)
          latestVersion = ver
          checkedAt = Date.now()
          error = ''
          return status()
        } catch (err) {
          lastErr = err?.message || String(err)
        }
      }
      if (!disposed) {
        error = lastErr || 'Update check failed'
        checkedAt = Date.now()
      }
      return status()
    })().finally(() => {
      checking = false
      inFlight = null
    })
    return inFlight
  }

  function stopTimers() {
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null }
    if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null }
  }

  function syncSchedule() {
    stopTimers()
    if (disposed || process.env.NODE_TEST_CONTEXT || !isEnabled()) return
    if (!checkedAt) {
      initialTimer = setTimeout(() => {
        initialTimer = null
        void checkNow({ force: false })
      }, initialDelayMs)
      initialTimer.unref?.()
    }
    if (intervalMs > 0) {
      periodicTimer = setInterval(() => {
        void checkNow({ force: false })
      }, intervalMs)
      periodicTimer.unref?.()
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    stopTimers()
    lifetime.abort()
  }

  return { status, checkNow, syncSchedule, dispose }
}
