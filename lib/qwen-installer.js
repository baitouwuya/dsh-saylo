import { spawn, execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const pkgRoot = join(import.meta.dirname, '..')
const venvPythonRel = process.platform === 'win32' ? join('Scripts', 'python.exe') : join('bin', 'python')

export function userVenvDir() {
  return join(homedir(), '.dsh', 'voice-enhance', '.venv-asr')
}

export function resolveVenvPython(platform = process.platform) {
  const rel = platform === 'win32' ? join('Scripts', 'python.exe') : join('bin', 'python')
  const local = join(pkgRoot, '.venv-asr', rel)
  if (existsSync(local)) return local
  const user = join(userVenvDir(), rel)
  if (existsSync(user)) return user
  return pkgRoot.split(/[\\/]/).includes('node_modules') ? user : local
}

export function resolveEffectiveModelId(modelId, platform = process.platform) {
  const raw = String(modelId || '').trim()
  if (platform === 'darwin') return raw || 'mlx-community/Qwen3-ASR-1.7B-8bit'
  const low = raw.toLowerCase()
  if (!raw || low.startsWith('mlx-community/qwen3-asr-1.7b')) return 'Qwen/Qwen3-ASR-1.7B'
  if (low.startsWith('mlx-community/qwen3-asr-0.6b')) return 'Qwen/Qwen3-ASR-0.6B'
  return raw
}

function findSitePackages(pythonPath) {
  const venvRoot = dirname(dirname(pythonPath))
  if (process.platform === 'win32') {
    const winSp = join(venvRoot, 'Lib', 'site-packages')
    return existsSync(winSp) ? winSp : null
  }
  const libDir = join(venvRoot, 'lib')
  if (!existsSync(libDir)) return null
  try {
    for (const entry of readdirSync(libDir)) {
      if (entry.startsWith('python')) {
        const sp = join(libDir, entry, 'site-packages')
        if (existsSync(sp)) return sp
      }
    }
  } catch {}
  return null
}

function dirSizeBytes(dir, depth = 0) {
  if (depth > 3 || !existsSync(dir)) return 0
  let total = 0
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      try {
        if (entry.isDirectory()) total += dirSizeBytes(full, depth + 1)
        else total += statSync(full).size
      } catch {}
    }
  } catch {}
  return total
}

export function hfHubCacheDir(env = process.env) {
  if (env.HF_HUB_CACHE) return resolve(env.HF_HUB_CACHE)
  if (env.HF_HOME) return resolve(join(env.HF_HOME, 'hub'))
  return join(homedir(), '.cache', 'huggingface', 'hub')
}

export function inspectHfModelCache(modelId, cacheDir = hfHubCacheDir()) {
  if (!modelId || !modelId.includes('/')) return { downloaded: false, sizeMb: 0 }
  const folder = `models--${modelId.replace(/\//g, '--')}`
  const modelDir = join(cacheDir, folder)
  const snapsDir = join(modelDir, 'snapshots')
  if (!existsSync(snapsDir)) return { downloaded: false, sizeMb: 0 }
  try {
    const snaps = readdirSync(snapsDir)
    for (const snap of snaps) {
      const snapPath = join(snapsDir, snap)
      if (!existsSync(join(snapPath, 'config.json'))) continue
      const files = readdirSync(snapPath)
      const hasWeights = files.some(f => f.endsWith('.safetensors') || f.endsWith('.bin') || f.endsWith('.npz'))
      if (!hasWeights) continue
      // Prefer blobs dir for accurate deduplicated disk size; fallback to snapshot dir.
      const bytes = dirSizeBytes(join(modelDir, 'blobs')) || dirSizeBytes(snapPath)
      if (bytes > 10 * 1024 * 1024) {
        return { downloaded: true, sizeMb: Math.round(bytes / (1024 * 1024)) }
      }
    }
  } catch {}
  return { downloaded: false, sizeMb: 0 }
}

function whichExecutable(names) {
  const pathEnv = process.env.PATH || ''
  const sep = process.platform === 'win32' ? ';' : ':'
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  const extraDirs = process.platform === 'win32'
    ? [join(homedir(), '.local', 'bin'), join(homedir(), '.cargo', 'bin')]
    : [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
  const dirs = [...pathEnv.split(sep).filter(Boolean), ...extraDirs]
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, name.endsWith(ext) ? name : `${name}${ext}`)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return null
}

function findBasePython() {
  // Check DSH bundled Python 3.12 first (guaranteed 3.12 compatibility for sherpa-onnx & torch).
  const bundled = [
    '/opt/deepseek-harness-desktop/resources/runtime/primary-runtime/dependencies/python/bin/python3.12',
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/python/bin/python3.12',
    join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'),
  ]
  for (const p of bundled) {
    if (p && existsSync(p)) return p
  }
  return whichExecutable(process.platform === 'win32' ? ['python3.12', 'python'] : ['python3.12', 'python3', 'python'])
}

const KNOWN_MAC_MODELS = [
  'mlx-community/Qwen3-ASR-1.7B-8bit',
  'mlx-community/Qwen3-ASR-0.6B-bf16',
  'mlx-community/Qwen3-ASR-0.6B-8bit',
  'mlx-community/Qwen3-ASR-1.7B-4bit',
]
const KNOWN_TORCH_MODELS = [
  'Qwen/Qwen3-ASR-1.7B',
  'Qwen/Qwen3-ASR-0.6B',
]

let cachedNvidiaGpu
function hasNvidiaGpu() {
  if (process.platform === 'darwin') return false
  if (cachedNvidiaGpu !== undefined) return cachedNvidiaGpu
  try {
    execFileSync(process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi', ['-L'], {
      stdio: 'ignore', timeout: 3000, windowsHide: true,
    })
    cachedNvidiaGpu = true
  } catch {
    cachedNvidiaGpu = false
  }
  return cachedNvidiaGpu
}

export function createQwenInstaller(ctx, settings, {
  sttProviders,
  audioCore,
  modelsDir,
  platform = process.platform,
  cacheDir,
} = {}) {
  let active = null
  const state = {
    state: 'idle', // idle | running | done | error
    step: '',
    progress: 0,
    log: [],
    error: '',
    targetModel: '',
    updatedAt: null,
  }

  function pushLog(line) {
    const clean = String(line ?? '').replace(/\r/g, '').trim()
    if (!clean) return
    state.log.push(clean.slice(0, 180))
    if (state.log.length > 10) state.log.splice(0, state.log.length - 10)
    state.updatedAt = Date.now()
  }

  function setProgress(step, progress) {
    state.step = step
    state.progress = Math.max(0, Math.min(100, Math.round(progress)))
    state.updatedAt = Date.now()
  }

  function runProc(cmd, args, { env = {}, signal } = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) return rejectPromise(new Error('安装已取消'))
      const child = spawn(cmd, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONUTF8: '1', ...env },
        windowsHide: true,
      })
      const onAbort = () => { try { child.kill() } catch {} }
      signal?.addEventListener('abort', onAbort, { once: true })
      const onData = chunk => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          if (line.trim()) pushLog(line)
        }
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.on('error', err => {
        signal?.removeEventListener('abort', onAbort)
        rejectPromise(err)
      })
      child.on('close', code => {
        signal?.removeEventListener('abort', onAbort)
        if (signal?.aborted) return rejectPromise(new Error('安装已取消'))
        if (code === 0) resolvePromise()
        else rejectPromise(new Error(`Command failed (${code}): ${cmd} ${args.slice(0, 3).join(' ')}`))
      })
    })
  }

  function status(requestedModel) {
    const s = settings()
    const rawModel = requestedModel || s.qwenAsrModel
    const modelId = resolveEffectiveModelId(rawModel, platform)
    const pyPath = resolveVenvPython(platform)
    const venvReady = existsSync(pyPath)
    const sp = venvReady ? findSitePackages(pyPath) : null
    const sherpaReady = Boolean(sp && existsSync(join(sp, 'sherpa_onnx')))
    const runtimeReady = Boolean(sp && (
      platform === 'darwin'
        ? existsSync(join(sp, 'mlx_qwen3_asr'))
        : (existsSync(join(sp, 'qwen_asr')) && existsSync(join(sp, 'torch')))
    ))
    const hubDir = cacheDir || hfHubCacheDir()
    const knownList = platform === 'darwin' ? KNOWN_MAC_MODELS : KNOWN_TORCH_MODELS
    const cachedModels = {}
    for (const id of new Set([...knownList, modelId])) {
      cachedModels[id] = inspectHfModelCache(id, hubDir)
    }
    const cache = cachedModels[modelId] || inspectHfModelCache(modelId, hubDir)
    const vp = sttProviders?.voiceprintStatus?.() ?? {}
    const audioModelsCount = [vp.denoiserReady, vp.vadReady, vp.speakerReady].filter(Boolean).length
    const audioModelsReady = audioModelsCount === 3
    const backend = platform === 'darwin' ? 'mlx' : 'cuda'
    const allReady = venvReady && runtimeReady && cache.downloaded && audioModelsReady
    return {
      backend,
      modelId,
      venvReady,
      runtimeReady,
      sherpaReady,
      modelDownloaded: cache.downloaded,
      modelSizeMb: cache.sizeMb,
      cachedModels,
      audioModelsReady,
      audioModelsCount,
      workerRunning: Boolean(sttProviders?.isRunning?.()),
      allReady,
      install: { ...state, log: [...state.log] },
    }
  }

  function startInstall({ model, useMirror = false } = {}) {
    if (active) return status(model)
    const controller = new AbortController()
    active = controller
    const modelId = resolveEffectiveModelId(model || settings().qwenAsrModel, platform)
    state.state = 'running'
    state.error = ''
    state.log = []
    state.targetModel = modelId
    setProgress('正在检测本地环境…', 5)

    const targetVenv = existsSync(join(pkgRoot, '.venv-asr', venvPythonRel))
      ? join(pkgRoot, '.venv-asr')
      : (pkgRoot.split(/[\\/]/).includes('node_modules') ? userVenvDir() : join(pkgRoot, '.venv-asr'))
    const targetPy = join(targetVenv, venvPythonRel)
    const hfEnv = useMirror ? { HF_ENDPOINT: 'https://hf-mirror.com' } : {}

    ;(async () => {
      try {
        const uvBin = whichExecutable(['uv'])
        // Step 1: Ensure Python 3.12 virtualenv
        if (!existsSync(targetPy)) {
          setProgress('正在创建 Python 3.12 独立虚拟环境…', 12)
          if (uvBin) {
            await runProc(uvBin, ['venv', '--python', '3.12', targetVenv], { signal: controller.signal })
          } else {
            const basePy = findBasePython()
            if (!basePy) throw new Error('未找到 Python 3.12 或 uv，请先安装 Python 3.12 或 uv')
            await runProc(basePy, ['-m', 'venv', targetVenv], { signal: controller.signal })
          }
        }

        // Step 2: Install ASR runtime + sherpa-onnx==2.0.4
        const cur = status(modelId)
        if (!cur.runtimeReady || !cur.sherpaReady) {
          const pipInstall = async (pkgs, extraArgs = []) => {
            if (uvBin) {
              await runProc(uvBin, ['pip', 'install', '--python', targetPy, ...extraArgs, ...pkgs], { signal: controller.signal })
            } else {
              await runProc(targetPy, ['-m', 'pip', 'install', '--upgrade', ...extraArgs, ...pkgs], { signal: controller.signal })
            }
          }
          if (platform === 'darwin') {
            setProgress('正在安装 mlx-qwen3-asr 与 sherpa-onnx…', 30)
            await pipInstall(['mlx-qwen3-asr', 'sherpa-onnx==2.0.4'])
          } else {
            const gpu = hasNvidiaGpu()
            setProgress(gpu ? '检测到 NVIDIA GPU，正在安装 PyTorch CUDA…' : '正在安装 PyTorch (CPU)…', 24)
            await pipInstall(['torch', 'torchaudio'], gpu ? ['--index-url', 'https://download.pytorch.org/whl/cu124'] : [])
            setProgress('正在安装 qwen-asr 与 sherpa-onnx==2.0.4…', 46)
            await pipInstall(['qwen-asr', 'sherpa-onnx==2.0.4'])
          }
        }

        // Step 3: Ensure 3 local ONNX audio models (GTCRN + Silero VAD + CAM++)
        if (!cur.audioModelsReady) {
          setProgress('正在下载降噪与声纹 ONNX 模型…', 58)
          const setupScript = join(pkgRoot, 'scripts', 'setup-audio-models.mjs')
          await runProc(process.execPath, [setupScript], {
            env: modelsDir ? { VOICE_ENHANCE_MODELS_DIR: modelsDir } : {},
            signal: controller.signal,
          })
        }

        // Step 4: Download selected Qwen3-ASR weights via huggingface_hub
        if (!inspectHfModelCache(modelId, cacheDir || hfHubCacheDir()).downloaded) {
          setProgress(`正在下载模型 ${modelId}（首次约需 1–3 分钟）…`, 70)
          const dlCode = [
            'import sys',
            'from huggingface_hub import snapshot_download',
            'repo = sys.argv[1]',
            'print(f"Downloading {repo}...", flush=True)',
            'path = snapshot_download(repo_id=repo)',
            'print(f"Downloaded to {path}", flush=True)',
          ].join('; ')
          await runProc(targetPy, ['-c', dlCode, modelId], { env: hfEnv, signal: controller.signal })
        }

        // Step 5: Notify providers & prewarm worker immediately (no DSH restart required!)
        setProgress('正在预热加载模型到内存/显存…', 92)
        sttProviders?.notify?.()
        await Promise.allSettled([
          audioCore?.prewarm?.(settings(), controller.signal),
          sttProviders?.prewarm?.(controller.signal, modelId),
        ])

        state.state = 'done'
        setProgress(`✓ ${modelId} 已安装并就绪`, 100)
        ctx.emit?.('voice-enhance/status', { state: 'idle' })
      } catch (err) {
        state.state = 'error'
        state.error = err?.message || String(err)
        setProgress('安装未完成', state.progress)
        pushLog(`ERROR: ${state.error}`)
      } finally {
        active = null
      }
    })()

    return status(modelId)
  }

  function cancelInstall() {
    if (active) {
      active.abort()
      active = null
      state.state = 'idle'
      state.step = '已取消'
      state.progress = 0
    }
    return status()
  }

  function dispose() {
    if (active) { active.abort(); active = null }
  }

  return { status, startInstall, cancelInstall, dispose }
}
