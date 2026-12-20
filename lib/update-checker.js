import { randomUUID } from 'node:crypto'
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

function classifyBundle(bundle, pm) {
  if (!pm || (typeof pm.updateBundle !== 'function' && typeof pm.installBundle !== 'function')) {
    return { installKind: 'unavailable', canDshUpdate: false }
  }
  if (!bundle || !bundle.installed) {
    return { installKind: 'unknown', canDshUpdate: typeof pm.installBundle === 'function' }
  }
  const src = typeof bundle.source === 'string' ? bundle.source.trim() : ''
  if (/^(?:file:|link:|workspace:)/i.test(src)) {
    return { installKind: 'local', canDshUpdate: false }
  }
  if (bundle.update === 'registry' || (src && !src.includes(':') && typeof pm.updateBundle === 'function')) {
    return { installKind: 'registry', canDshUpdate: typeof pm.updateBundle === 'function' }
  }
  if (typeof pm.installBundle === 'function') {
    return { installKind: 'tarball', canDshUpdate: true }
  }
  return { installKind: 'other', canDshUpdate: false }
}

function formatManagerError(change, restore) {
  const base = change?.error?.diagnostic || change?.error?.code || change?.packageResult?.output?.slice(0, 200) || 'DSH 插件更新失败'
  if (restore?.application === 'applied') return `${base}（已自动回滚至原版本）`
  return base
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
  let installKind = 'unknown'
  let canDshUpdate = false
  let updating = false
  let updateState = 'idle' // idle | running | applied | restart-required | error
  let updateStep = ''
  let updateMessage = ''
  let updateError = ''
  let activeRequestId = null
  const lifetime = new AbortController()

  function getPluginManager() {
    try { return ctx?.get?.('pluginManager') ?? ctx?.pluginManager ?? null } catch { return null }
  }

  async function inspectInstallKind() {
    const pm = getPluginManager()
    if (!pm) {
      installKind = 'unavailable'
      canDshUpdate = false
      return { pm: null, installKind, canDshUpdate }
    }
    try {
      const list = typeof pm.listBundles === 'function' ? await pm.listBundles() : []
      const bundle = Array.isArray(list) ? list.find(b => b?.name === packageName) : undefined
      const info = classifyBundle(bundle, pm)
      installKind = info.installKind
      canDshUpdate = info.canDshUpdate
    } catch {
      installKind = 'unknown'
      canDshUpdate = typeof pm.updateBundle === 'function' || typeof pm.installBundle === 'function'
    }
    return { pm, installKind, canDshUpdate }
  }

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
      installKind,
      canDshUpdate,
      updating,
      updateState,
      updateStep,
      updateMessage,
      updateError,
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
      await inspectInstallKind()
      let lastErr = ''
      for (const reg of registries) {
        if (disposed) break
        try {
          const ver = await fetchLatestFromRegistry(reg)
          latestVersion = ver
          checkedAt = Date.now()
          error = ''
          checking = false
          return status()
        } catch (err) {
          lastErr = err?.message || String(err)
        }
      }
      if (!disposed) {
        error = lastErr || 'Update check failed'
        checkedAt = Date.now()
      }
      checking = false
      return status()
    })().finally(() => {
      checking = false
      inFlight = null
    })
    return inFlight
  }

  async function applyUpdate(requestedVersion) {
    if (updating) return status()
    const targetVersion = String(requestedVersion || latestVersion || '').trim()
    const { pm, installKind: kind, canDshUpdate: allowed } = await inspectInstallKind()
    if (!pm) {
      updateState = 'error'
      updateError = '当前 DSH 环境未提供内置插件管理器，请手动执行更新命令'
      return status()
    }
    if (kind === 'local') {
      updateState = 'error'
      updateError = '当前插件通过本地开发目录链接加载，为保护本地源码已跳过自动覆盖'
      return status()
    }
    if (!allowed) {
      updateState = 'error'
      updateError = '当前安装来源不支持通过 DSH 插件管理器自动更新'
      return status()
    }
    if (!targetVersion) {
      updateState = 'error'
      updateError = '未检测到目标版本号，请先点击「立即检查」'
      return status()
    }

    const requestId = randomUUID()
    activeRequestId = requestId
    updating = true
    updateState = 'running'
    updateStep = 'checking'
    updateMessage = ''
    updateError = ''

    const unsubs = []
    if (typeof ctx?.on === 'function') {
      try {
        unsubs.push(ctx.on('plugin-manager/update-state', ev => {
          if (ev?.requestId === requestId && ev?.step) updateStep = String(ev.step)
        }))
        unsubs.push(ctx.on('plugin-manager/install-progress', ev => {
          if (ev?.requestId === requestId && ev?.phase) updateStep = String(ev.phase)
        }))
      } catch {}
    }

    // Run asynchronously so HMR stopping this plugin mid-update never aborts the HTTP trigger.
    ;(async () => {
      try {
        let change, restore
        if (kind === 'registry' && typeof pm.updateBundle === 'function') {
          const res = await pm.updateBundle(packageName, targetVersion, { requestId })
          change = res?.result
          restore = res?.restore
        } else {
          change = await pm.installBundle(`${packageName}@${targetVersion}`, { requestId, enabled: true })
        }
        if (disposed) return
        if (change?.application === 'applied') {
          updateState = 'applied'
          updateMessage = `✓ 已通过 DSH 更新至 v${targetVersion}`
        } else if (change?.application === 'restart-required') {
          updateState = 'restart-required'
          updateMessage = `✓ 已更新至 v${targetVersion}，重启 DeepSeek Harness 后生效`
        } else if (change?.application === 'cancelled') {
          updateState = 'idle'
          updateMessage = '已取消更新'
        } else {
          updateState = 'error'
          updateError = formatManagerError(change, restore)
        }
      } catch (err) {
        if (!disposed) {
          updateState = 'error'
          updateError = err?.message || String(err)
        }
      } finally {
        for (const fn of unsubs) { try { fn?.() } catch {} }
        updating = false
        activeRequestId = null
        updateStep = ''
      }
    })()

    return status()
  }

  async function cancelUpdate() {
    const pm = getPluginManager()
    if (activeRequestId && typeof pm?.cancelInstall === 'function') {
      try { await pm.cancelInstall(activeRequestId) } catch {}
    }
    return status()
  }

  function stopTimers() {
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null }
    if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null }
  }

  function syncSchedule() {
    stopTimers()
    if (disposed || process.env.NODE_TEST_CONTEXT) return
    void inspectInstallKind()
    if (!isEnabled()) return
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

  return { status, checkNow, applyUpdate, cancelUpdate, syncSchedule, dispose }
}
