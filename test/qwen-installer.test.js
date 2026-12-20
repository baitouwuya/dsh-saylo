import test from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { createAudioCore, defaultModelsDir } from '../lib/audio-core.js'
import { makeFakeWorker } from './fixtures/audio-worker.js'
import {
  resolveEffectiveModelId,
  hfHubCacheDir,
  inspectHfModelCache,
  createQwenInstaller,
} from '../lib/qwen-installer.js'

test('resolveEffectiveModelId maps MLX model IDs on Linux/Windows and preserves on macOS', () => {
  assert.equal(resolveEffectiveModelId('', 'darwin'), 'mlx-community/Qwen3-ASR-1.7B-8bit')
  assert.equal(resolveEffectiveModelId('mlx-community/Qwen3-ASR-1.7B-8bit', 'darwin'), 'mlx-community/Qwen3-ASR-1.7B-8bit')
  assert.equal(resolveEffectiveModelId('mlx-community/Qwen3-ASR-1.7B-8bit', 'linux'), 'Qwen/Qwen3-ASR-1.7B')
  assert.equal(resolveEffectiveModelId('mlx-community/Qwen3-ASR-0.6B-bf16', 'win32'), 'Qwen/Qwen3-ASR-0.6B')
  assert.equal(resolveEffectiveModelId('', 'linux'), 'Qwen/Qwen3-ASR-1.7B')
  assert.equal(resolveEffectiveModelId('Qwen/Qwen3-ASR-0.6B', 'win32'), 'Qwen/Qwen3-ASR-0.6B')
})

test('hfHubCacheDir respects HF_HUB_CACHE and HF_HOME', () => {
  assert.equal(hfHubCacheDir({ HF_HUB_CACHE: '/tmp/custom-hub' }), '/tmp/custom-hub')
  assert.equal(hfHubCacheDir({ HF_HOME: '/tmp/hf-home' }), '/tmp/hf-home/hub')
})

test('inspectHfModelCache distinguishes empty, incomplete, and valid cached models', () => {
  const root = mkdtempSync(join(tmpdir(), 'saylo-hf-cache-'))
  try {
    assert.deepEqual(inspectHfModelCache('Qwen/Qwen3-ASR-1.7B', root), { downloaded: false, sizeMb: 0 })

    // Snapshot with config.json only (no weights) -> not downloaded
    const snap1 = join(root, 'models--Qwen--Qwen3-ASR-1.7B', 'snapshots', 'rev1')
    mkdirSync(snap1, { recursive: true })
    writeFileSync(join(snap1, 'config.json'), '{}')
    assert.deepEqual(inspectHfModelCache('Qwen/Qwen3-ASR-1.7B', root), { downloaded: false, sizeMb: 0 })

    // Snapshot with weight file but tiny (<10MB) -> not downloaded
    writeFileSync(join(snap1, 'model.safetensors'), Buffer.alloc(1024))
    assert.deepEqual(inspectHfModelCache('Qwen/Qwen3-ASR-1.7B', root), { downloaded: false, sizeMb: 0 })

    // An unrelated large blob must not make the tiny snapshot look complete.
    const blobs = join(root, 'models--Qwen--Qwen3-ASR-1.7B', 'blobs')
    mkdirSync(blobs, { recursive: true })
    const blob = join(blobs, 'sha256-weights')
    writeFileSync(blob, '')
    truncateSync(blob, 12 * 1024 * 1024)
    assert.equal(inspectHfModelCache('Qwen/Qwen3-ASR-1.7B', root).downloaded, false)
    rmSync(join(snap1, 'model.safetensors'))
    symlinkSync(blob, join(snap1, 'model.safetensors'))
    const ok = inspectHfModelCache('Qwen/Qwen3-ASR-1.7B', root)
    assert.equal(ok.downloaded, true)
    assert.equal(ok.sizeMb, 12)
    rmSync(blob)
    assert.equal(inspectHfModelCache('Qwen/Qwen3-ASR-1.7B', root).downloaded, false)
    rmSync(join(snap1, 'model.safetensors'))
    for (const n of ['00001', '00002']) {
      const shard = join(snap1, `model-${n}-of-00002.safetensors`)
      writeFileSync(shard, '')
      truncateSync(shard, 12 * 1024 * 1024)
      assert.equal(inspectHfModelCache('Qwen/Qwen3-ASR-1.7B', root).downloaded, n === '00002')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createQwenInstaller reports cachedModels, audioModelsCount, and safe idle cancel', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saylo-installer-'))
  try {
    const snap = join(root, 'models--Qwen--Qwen3-ASR-0.6B', 'snapshots', 'abc')
    mkdirSync(snap, { recursive: true })
    writeFileSync(join(snap, 'config.json'), '{}')
    writeFileSync(join(snap, 'model.safetensors'), '')
    truncateSync(join(snap, 'model.safetensors'), 15 * 1024 * 1024)

    const installer = createQwenInstaller({}, () => ({ qwenAsrModel: 'Qwen/Qwen3-ASR-1.7B' }), {
      platform: 'linux',
      cacheDir: root,
      sttProviders: {
        isRunning: () => false,
        voiceprintStatus: () => ({ denoiserReady: true, vadReady: true, speakerReady: false }),
      },
    })

    const st = installer.status()
    assert.equal(st.backend, 'cuda')
    assert.equal(st.modelId, 'Qwen/Qwen3-ASR-1.7B')
    assert.equal(st.modelDownloaded, false)
    assert.equal(st.cachedModels['Qwen/Qwen3-ASR-1.7B'].downloaded, false)
    assert.equal(st.cachedModels['Qwen/Qwen3-ASR-0.6B'].downloaded, true)
    assert.equal(st.cachedModels['Qwen/Qwen3-ASR-0.6B'].sizeMb, 15)
    assert.equal(st.audioModelsCount, 2)
    assert.equal(st.audioModelsReady, false)
    assert.equal(st.allReady, false)
    assert.equal(st.install.state, 'idle')

    const cancelled = await installer.cancelInstall()
    assert.equal(cancelled.install.state, 'idle')
    installer.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function tempDir(t) {
  const root = mkdtempSync(join(tmpdir(), 'saylo-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('polling reuses environment scans until refresh, expiry or model change; worker liveness stays live', t => {
  let now = 0, inspections = 0, running = false
  t.mock.method(Date, 'now', () => now)
  const cacheDir = tempDir(t)
  const installer = createQwenInstaller({}, () => ({ qwenAsrModel: 'Qwen/first' }), {
    cacheDir, sttProviders: { voiceprintStatus() { inspections++; return {} }, isRunning: () => running },
  })
  assert.equal(installer.status().modelDownloaded, false)
  const snap = join(cacheDir, 'models--Qwen--first', 'snapshots', 'new')
  mkdirSync(snap, { recursive: true })
  writeFileSync(join(snap, 'config.json'), '{}')
  writeFileSync(join(snap, 'model.bin'), '')
  truncateSync(join(snap, 'model.bin'), 12 * 1024 * 1024)
  running = true
  for (let i = 0; i < 20; i++) {
    now += 1200
    assert.equal(installer.status().modelDownloaded, false)
    assert.equal(installer.status().workerRunning, true)
  }
  assert.equal(inspections, 1)
  assert.equal(installer.refresh().modelDownloaded, true)
  rmSync(snap, { recursive: true })
  now += 30_000
  assert.equal(installer.status().modelDownloaded, false)
  installer.status('Qwen/second')
  installer.status()
  assert.equal(inspections, 5)
})

test('audio readiness caches actual worker capabilities, including false, until reload', async t => {
  assert.equal(defaultModelsDir, resolve(process.env.VOICE_ENHANCE_MODELS_DIR || join(import.meta.dirname, '..', '.models')))
  const modelsDir = tempDir(t)
  for (const name of ['gtcrn_simple.onnx', 'silero_vad.onnx', 'campplus_zh_en.onnx']) writeFileSync(join(modelsDir, name), '')
  let reply = { denoiseReady: false, vadReady: false, speakerReady: true }
  const rust = makeFakeWorker(({ cmd }) => cmd === 'voiceprint_status' ? reply : {})
  const core = createAudioCore({}, { modelsDir, binaryPath: process.execPath, spawnImpl: rust.spawnImpl, voiceprintPath: join(modelsDir, 'vp') })
  t.after(() => core.dispose())
  assert.equal(core.audioFilterReady(), true)
  assert.equal(rust.starts.length, 0)
  assert.equal(await core.prewarm(), false)
  assert.equal(core.audioFilterReady(), false)
  assert.equal(core.voiceprintStatus().voiceprintReady, false)
  assert.equal(core.voiceprintStatus().denoiserReady, false)
  assert.equal(rust.sent.length, 1)
  await core.reload()
  assert.equal(rust.starts[0].child.killed, true)
  reply = { denoiserReady: true, vadReady: true, speakerReady: true }
  assert.equal(await core.prewarm(), true)
  assert.equal(rust.starts.length, 2)
  assert.equal(core.voiceprintStatus().voiceprintReady, true)
  rmSync(join(modelsDir, 'campplus_zh_en.onnx'))
  assert.equal(core.voiceprintStatus().speakerReady, true)
  reply = {}
  await core.workerStatus()
  assert.equal(core.audioFilterReady(), true)
  assert.equal(core.voiceprintStatus().speakerReady, false)
})

function installFixture(t, { holdChild = false, prewarm = () => true } = {}) {
  const children = [], events = []
  t.mock.method(ChildProcess.prototype, 'spawn', function () {
    children.push(this)
    this.kill = () => { this.killed = true }
    if (!holdChild) queueMicrotask(() => this.emit('close', 0))
  })
  const installer = createQwenInstaller({ emit: () => events.push('done') }, () => ({ qwenAsrModel: 'Qwen/test' }), {
    platform: 'darwin', cacheDir: tempDir(t),
    sttProviders: { prewarm },
    audioCore: { reload() { events.push('reload') }, prewarm() { events.push('warm'); return true } },
  })
  t.after(() => installer.dispose())
  return { installer, children, events }
}

test('cancel retains installation ownership through process close and permits a clean restart', async t => {
  const { installer, children } = installFixture(t, { holdChild: true })
  installer.startInstall()
  const cancelled = installer.cancelInstall()
  assert.equal(children[0].killed, true)
  children[0].emit('error', new Error('terminating'))
  await tick()
  assert.equal(installer.startInstall({ model: 'Qwen/next' }).install.targetModel, 'Qwen/test')
  assert.equal(children.length, 1)
  children[0].emit('close', 1)
  assert.equal((await cancelled).install.state, 'idle')
  assert.equal(installer.startInstall({ model: 'Qwen/next' }).install.targetModel, 'Qwen/next')
  const stop = installer.cancelInstall()
  children[1].emit('close', 0)
  assert.equal((await stop).install.error, '')
})

test('cancel during prewarm never emits success or clears ownership before the task settles', async t => {
  const gate = Promise.withResolvers()
  const { installer, events } = installFixture(t, { prewarm: () => gate.promise })
  installer.startInstall()
  await tick()
  assert.deepEqual(events, ['reload', 'warm'])
  const cancelled = installer.cancelInstall()
  assert.equal(installer.status().install.state, 'running')
  gate.resolve(true)
  assert.equal((await cancelled).install.state, 'idle')
  assert.deepEqual(events, ['reload', 'warm'])
  installer.startInstall()
  await tick()
  assert.equal(installer.status().install.state, 'done')
  assert.equal(events.at(-1), 'done')
})

test('unsuccessful prewarm reports a failure instead of claiming readiness', async t => {
  const { installer, events } = installFixture(t, { prewarm: () => false })
  installer.startInstall()
  await tick()
  const { install } = installer.status()
  assert.equal(install.state, 'error')
  assert.match(install.error, /预热失败/)
  assert.deepEqual(events, ['reload', 'warm'])
})
