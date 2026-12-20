import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

    // Complete blobs >10MB -> downloaded with rounded MB
    const blobs = join(root, 'models--Qwen--Qwen3-ASR-1.7B', 'blobs')
    mkdirSync(blobs, { recursive: true })
    writeFileSync(join(blobs, 'sha256-weights'), Buffer.alloc(12 * 1024 * 1024))
    const ok = inspectHfModelCache('Qwen/Qwen3-ASR-1.7B', root)
    assert.equal(ok.downloaded, true)
    assert.equal(ok.sizeMb, 12)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createQwenInstaller reports cachedModels, audioModelsCount, and safe idle cancel', () => {
  const root = mkdtempSync(join(tmpdir(), 'saylo-installer-'))
  try {
    const snap = join(root, 'models--Qwen--Qwen3-ASR-0.6B', 'snapshots', 'abc')
    const blobs = join(root, 'models--Qwen--Qwen3-ASR-0.6B', 'blobs')
    mkdirSync(snap, { recursive: true })
    mkdirSync(blobs, { recursive: true })
    writeFileSync(join(snap, 'config.json'), '{}')
    writeFileSync(join(snap, 'model.safetensors'), Buffer.alloc(16))
    writeFileSync(join(blobs, 'blob0'), Buffer.alloc(15 * 1024 * 1024))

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

    const cancelled = installer.cancelInstall()
    assert.equal(cancelled.install.state, 'idle')
    installer.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
