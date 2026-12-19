import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_PYTHON = join(__dirname, '..', '.venv-asr', 'bin', 'python')
const DEFAULT_WORKER = join(__dirname, '..', 'native', 'qwen3-asr-worker.py')
const DEFAULT_MODELS_DIR = join(__dirname, '..', '.models')
const DEFAULT_VOICEPRINT_PATH = join(homedir(), '.dsh', 'voice-enhance', 'voiceprint.json')

export const QWEN_PROVIDER_ID = 'qwen3-asr-local'
export const CUSTOM_PROVIDER_ID = 'custom-openai-stt'

export function buildMultipartForm(wavBytes, fields = {}) {
  const boundary = `dsh-voice-stt-${randomUUID()}`
  const parts = []
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
  ))
  parts.push(Buffer.from(wavBytes))
  parts.push(Buffer.from('\r\n'))
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${String(value)}\r\n`,
    ))
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` }
}

function validHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false
  try {
    const u = new URL(value.trim())
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

export function buildContextPrompt(context, providerId) {
  if (!context || typeof context !== 'object') return ''
  const parts = []
  if (Array.isArray(context.apps) && context.apps.length) parts.push(`Apps: ${context.apps.join(', ')}`)
  if (context.window) parts.push(`Window: ${context.window}`)
  if (Array.isArray(context.screenTerms) && context.screenTerms.length) {
    parts.push(`UI: ${context.screenTerms.slice(0, 12).join(', ')}`)
  }
  // Keep conversation excerpts local to the MLX decoder, not a custom STT endpoint.
  if (providerId === QWEN_PROVIDER_ID) {
    if (context.session) parts.push(`Session: ${context.session}`)
    if (context.recentUser?.length) parts.push(`User: ${context.recentUser.at(-1)}`)
    if (context.recentAssistant?.length) parts.push(`Assistant: ${context.recentAssistant.at(-1)}`)
  }
  return parts.join('; ').slice(0, 260)
}

export function createSttProviders(ctx, settings, {
  pythonPath = DEFAULT_PYTHON,
  workerPath = DEFAULT_WORKER,
  modelsDir = process.env.VOICE_ENHANCE_MODELS_DIR || DEFAULT_MODELS_DIR,
  voiceprintPath = process.env.VOICE_ENHANCE_VOICEPRINT_PATH || DEFAULT_VOICEPRINT_PATH,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  idleUnloadMs = 600000,
  requestTimeoutMs = 30000,
} = {}) {
  let proc, readyPromise, buffer = '', idleTimer, disposed = false
  const pending = new Map()
  const listeners = new Set()

  function notify() {
    for (const fn of listeners) {
      try { fn() } catch {}
    }
  }

  function clearIdleTimer() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined }
  }

  function scheduleIdleUnload() {
    clearIdleTimer()
    if (!idleUnloadMs || idleUnloadMs <= 0 || !proc) return
    idleTimer = setTimeout(() => {
      if (proc && pending.size === 0) {
        sendWorker('unload', {}, 5000).catch(() => {})
      }
    }, idleUnloadMs)
    idleTimer.unref?.()
  }

  function rejectAll(err) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.reject(err)
    }
  }

  function teardownWorker(reason) {
    clearIdleTimer()
    const current = proc
    proc = undefined
    readyPromise = undefined
    buffer = ''
    rejectAll(new Error(reason))
    if (current && !current.killed) {
      try { current.kill() } catch {}
    }
  }

  function ensureWorker() {
    if (disposed) return Promise.reject(new Error('STT provider disposed'))
    if (readyPromise && proc && !proc.killed) return readyPromise
    if (!existsSync(pythonPath) || !existsSync(workerPath)) {
      return Promise.reject(new Error('Qwen3-ASR local runtime (.venv-asr) is not installed'))
    }
    const child = spawnImpl(pythonPath, [workerPath], {
      cwd: dirname(workerPath),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        VOICE_ENHANCE_MODELS_DIR: modelsDir,
        VOICE_ENHANCE_VOICEPRINT_PATH: voiceprintPath,
      },
    })
    proc = child
    buffer = ''
    let resolveReady, rejectReady
    readyPromise = new Promise((res, rej) => { resolveReady = res; rejectReady = rej })
    const bootTimer = setTimeout(() => {
      const err = new Error('Qwen3-ASR worker startup timed out')
      rejectReady(err)
      teardownWorker(err.message)
    }, 15000)
    bootTimer.unref?.()

    child.stdout.on('data', chunk => {
      buffer += chunk.toString('utf8')
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.type === 'ready') {
          clearTimeout(bootTimer)
          resolveReady()
          continue
        }
        const entry = pending.get(msg.id)
        if (!entry) continue
        clearTimeout(entry.timer)
        pending.delete(msg.id)
        if (msg.ok) entry.resolve(msg)
        else entry.reject(new Error(msg.error || 'Qwen3-ASR inference failed'))
      }
    })
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8').trim()
      if (text) ctx.logger?.debug?.(`[qwen3-asr] ${text.slice(0, 300)}`)
    })
    child.on('error', err => {
      clearTimeout(bootTimer)
      rejectReady(err)
      if (proc === child) teardownWorker(`Qwen3-ASR worker error: ${err.message}`)
    })
    child.on('exit', (code, sig) => {
      clearTimeout(bootTimer)
      rejectReady(new Error(`Qwen3-ASR worker exited (${code ?? sig})`))
      if (proc === child) teardownWorker(`Qwen3-ASR worker exited (${code ?? sig})`)
    })
    return readyPromise
  }

  async function sendWorker(cmd, fields, timeoutMs = requestTimeoutMs, signal) {
    signal?.throwIfAborted()
    await ensureWorker()
    signal?.throwIfAborted()
    const id = randomUUID()
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = pending.get(id)
        if (!entry) return
        clearTimeout(entry.timer)
        pending.delete(id)
        reject(signal.reason ?? new Error('Aborted'))
      }
      const timer = setTimeout(() => {
        pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        reject(new Error(`Qwen3-ASR ${cmd} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      pending.set(id, {
        resolve: value => { signal?.removeEventListener('abort', onAbort); resolve(value) },
        reject: err => { signal?.removeEventListener('abort', onAbort); reject(err) },
        timer,
      })
      try {
        proc.stdin.write(`${JSON.stringify({ id, cmd, ...fields })}\n`)
      } catch (err) {
        clearTimeout(timer)
        pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        reject(err)
      }
    })
  }

  function readiness(providerId) {
    if (providerId === QWEN_PROVIDER_ID) {
      const ok = existsSync(pythonPath) && existsSync(workerPath)
      return ok
        ? { phase: 'ready', ready: true, providerId }
        : { phase: 'unavailable', ready: false, providerId, reason: 'venv-missing' }
    }
    if (providerId === CUSTOM_PROVIDER_ID) {
      const s = settings()
      const ok = validHttpUrl(s.customSttUrl)
      return ok
        ? { phase: 'ready', ready: true, providerId }
        : { phase: 'unavailable', ready: false, providerId, reason: 'url-required' }
    }
    return undefined
  }

  function filterOptions() {
    const s = settings()
    const threshold = Number(s.speakerThreshold ?? 0.45)
    return {
      noiseSuppression: s.noiseSuppression !== false,
      speakerLock: s.speakerLock === true,
      speakerThreshold: Number.isFinite(threshold) ? threshold : 0.45,
    }
  }

  function audioFilterReady() {
    if (!existsSync(pythonPath) || !existsSync(workerPath)) return false
    return existsSync(join(modelsDir, 'gtcrn_simple.onnx'))
      || existsSync(join(modelsDir, 'silero_vad.onnx'))
      || existsSync(join(modelsDir, 'campplus_zh_en.onnx'))
  }

  function voiceprintStatus() {
    const runtimeOk = existsSync(pythonPath) && existsSync(workerPath)
    const denoiserReady = runtimeOk && existsSync(join(modelsDir, 'gtcrn_simple.onnx'))
    const vadReady = runtimeOk && existsSync(join(modelsDir, 'silero_vad.onnx'))
    const speakerReady = runtimeOk && existsSync(join(modelsDir, 'campplus_zh_en.onnx'))
    let enrolled = false, sampleCount = 0, updatedAt = null
    if (existsSync(voiceprintPath)) {
      try {
        const data = JSON.parse(readFileSync(voiceprintPath, 'utf8'))
        if (Array.isArray(data?.samples) && data.samples.length > 0 && Array.isArray(data?.centroid)) {
          enrolled = true
          sampleCount = data.samples.length
          updatedAt = data.updatedAt ?? null
        }
      } catch {}
    }
    return {
      denoiserReady,
      vadReady,
      speakerReady,
      noiseFilterReady: denoiserReady || vadReady,
      voiceprintReady: vadReady && speakerReady,
      enrolled,
      sampleCount,
      updatedAt,
    }
  }

  async function enrollVoiceprint(wavBytes, signal) {
    const res = await sendWorker('enroll_voiceprint', {
      wavBase64: Buffer.from(wavBytes).toString('base64'),
    }, 20000, signal)
    return {
      ...voiceprintStatus(),
      enrolled: Boolean(res.enrolled),
      sampleCount: Number(res.sampleCount ?? 0),
      updatedAt: res.updatedAt ?? null,
      durationSec: res.durationSec ?? 0,
    }
  }

  async function clearVoiceprint(signal) {
    const res = await sendWorker('clear_voiceprint', {}, 5000, signal)
    return {
      ...voiceprintStatus(),
      enrolled: Boolean(res.enrolled),
      sampleCount: Number(res.sampleCount ?? 0),
      updatedAt: res.updatedAt ?? null,
    }
  }

  async function preprocessAudio(wavBytes, { signal } = {}) {
    const opts = filterOptions()
    if (!opts.noiseSuppression && !opts.speakerLock) return { wavBytes, filtered: null, speakerScore: null }
    const res = await sendWorker('preprocess_audio', {
      wavBase64: Buffer.from(wavBytes).toString('base64'),
      ...opts,
    }, 15000, signal)
    return {
      wavBytes: res.wavBase64 ? Buffer.from(res.wavBase64, 'base64') : null,
      filtered: res.filtered ?? null,
      speakerScore: res.speakerScore ?? null,
      speechSeconds: res.speechSeconds ?? 0,
    }
  }

  async function transcribeQwen(wavBytes, { context = '', language = 'auto', signal } = {}) {
    const model = settings().qwenAsrModel || 'mlx-community/Qwen3-ASR-1.7B-8bit'
    // First cold load of a 1.7B model can take a few seconds; allow generous timeout on initial call.
    const timeout = proc ? requestTimeoutMs : Math.max(requestTimeoutMs, 60000)
    const res = await sendWorker('transcribe', {
      model,
      wavBase64: Buffer.from(wavBytes).toString('base64'),
      context,
      language,
      ...filterOptions(),
    }, timeout, signal)
    scheduleIdleUnload()
    return {
      text: String(res.text ?? '').trim(),
      filtered: res.filtered ?? null,
      speakerScore: res.speakerScore ?? null,
      audioSeconds: res.audioSeconds ?? (wavBytes.length / 32000),
      inferenceSeconds: res.inferenceSeconds ?? 0,
    }
  }

  async function transcribeCustom(wavBytes, { context = '', language, signal } = {}) {
    const s = settings()
    const url = String(s.customSttUrl ?? '').trim()
    if (!validHttpUrl(url)) throw new Error('Custom STT URL is not configured (expected http:// or https://)')
    const started = performance.now()
    const { body, contentType } = buildMultipartForm(wavBytes, {
      model: String(s.customSttModel ?? '').trim() || 'whisper-1',
      response_format: 'json',
      ...context && { prompt: context },
      ...language && language !== 'auto' && { language },
    })
    const headers = { 'content-type': contentType }
    const apiKey = String(s.customSttApiKey ?? '').trim()
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const timeout = AbortSignal.timeout(15000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const response = await fetchImpl(url, { method: 'POST', headers, body, signal: combined })
    const rawText = await response.text()
    if (!response.ok) {
      let detail = rawText.slice(0, 200)
      try { detail = JSON.parse(rawText)?.error?.message || detail } catch {}
      throw new Error(`Custom STT HTTP ${response.status}: ${detail}`)
    }
    let text = rawText.trim()
    try {
      const parsed = JSON.parse(rawText)
      if (typeof parsed?.text === 'string') text = parsed.text.trim()
    } catch {}
    return {
      text,
      audioSeconds: Math.max(0, (wavBytes.length - 44) / 32000),
      inferenceSeconds: (performance.now() - started) / 1000,
    }
  }

  function openStream(providerId, { context = '', language = 'auto', signal } = {}) {
    if (providerId !== QWEN_PROVIDER_ID || !readiness(QWEN_PROVIDER_ID)?.ready) return undefined
    const streamId = randomUUID()
    const model = settings().qwenAsrModel || 'mlx-community/Qwen3-ASR-1.7B-8bit'
    const startTimeout = proc ? requestTimeoutMs : Math.max(requestTimeoutMs, 60000)
    let closed = false, failed = false, feeding = false, queued = []
    const started = sendWorker('stream_start', {
      streamId,
      model,
      context,
      language,
      chunkSizeSec: 1.0,
      ...filterOptions(),
    }, startTimeout, signal)
      .catch(err => { failed = true; throw err })
    started.catch(() => {})
    let activeFeed = Promise.resolve()

    function pump(onPartial) {
      if (feeding || closed || failed || queued.length === 0) return
      feeding = true
      const merged = Buffer.concat(queued)
      queued = []
      activeFeed = started.then(() => {
        if (closed || failed) return
        return sendWorker('stream_chunk', { streamId, pcmBase64: merged.toString('base64') }, requestTimeoutMs, signal)
      }).then(res => {
        if (!closed && !failed && res?.text) onPartial?.(String(res.text).trim())
      }).catch(() => {
        failed = true
      }).finally(() => {
        feeding = false
        if (!closed && !failed && queued.length > 0) pump(onPartial)
      })
    }

    return {
      id: streamId,
      feed(pcmBytes, onPartial) {
        if (closed || failed || !pcmBytes?.length) return
        queued.push(Buffer.from(pcmBytes))
        pump(onPartial)
      },
      async finish(tailPcmBytes) {
        if (closed) throw new Error('Stream closed')
        closed = true
        await started
        await activeFeed
        if (failed) throw new Error('Streaming transcription failed')
        const parts = [...queued]
        queued = []
        if (tailPcmBytes?.length) parts.push(Buffer.from(tailPcmBytes))
        const tail = parts.length ? Buffer.concat(parts) : Buffer.alloc(0)
        const res = await sendWorker('stream_finish', {
          streamId,
          ...tail.length && { pcmBase64: tail.toString('base64') },
        }, requestTimeoutMs, signal)
        scheduleIdleUnload()
        return {
          text: String(res.text ?? '').trim(),
          filtered: res.filtered ?? null,
          speakerScore: res.speakerScore ?? null,
          inferenceSeconds: res.inferenceSeconds ?? 0,
        }
      },
      cancel() {
        if (closed) return
        closed = true
        queued = []
        if (proc && !proc.killed) sendWorker('stream_cancel', { streamId }, 2000).catch(() => {})
      },
    }
  }

  function has(providerId) {
    return providerId === QWEN_PROVIDER_ID || providerId === CUSTOM_PROVIDER_ID
  }

  async function transcribe(providerId, wavBytes, opts = {}) {
    if (providerId === QWEN_PROVIDER_ID) return await transcribeQwen(wavBytes, opts)
    if (providerId === CUSTOM_PROVIDER_ID) return await transcribeCustom(wavBytes, opts)
    throw new Error(`Unsupported custom STT provider: ${providerId}`)
  }

  function registerWithHost() {
    const stt = ctx.get?.('speechToText')
    if (!stt?.register) return () => {}
    const makePrep = id => ({
      snapshot: () => {
        const r = readiness(id)
        return r.ready ? { phase: 'ready' } : { phase: 'unavailable', reason: r.reason || 'unconfigured' }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      prepare() { notify() },
      async cancel() {},
    })
    const disposers = []
    try {
      disposers.push(stt.register({
        info: { id: QWEN_PROVIDER_ID, name: 'Qwen3-ASR (MLX)', location: 'local', languages: ['auto'] },
        preparation: makePrep(QWEN_PROVIDER_ID),
        transcribe: async (input, signal) => await transcribeQwen(input.audio, { language: input.language, signal }),
      }))
    } catch (e) { ctx.logger?.warn?.(`Failed to register ${QWEN_PROVIDER_ID}: ${e.message}`) }
    try {
      disposers.push(stt.register({
        info: { id: CUSTOM_PROVIDER_ID, name: 'Custom OpenAI STT', location: 'cloud', languages: ['auto'] },
        preparation: makePrep(CUSTOM_PROVIDER_ID),
        transcribe: async (input, signal) => await transcribeCustom(input.audio, { language: input.language, signal }),
      }))
    } catch (e) { ctx.logger?.warn?.(`Failed to register ${CUSTOM_PROVIDER_ID}: ${e.message}`) }
    return async () => {
      for (const dispose of disposers) await Promise.resolve(dispose?.()).catch(() => {})
    }
  }

  async function dispose() {
    clearIdleTimer()
    if (proc && !proc.killed) {
      await sendWorker('quit', {}, 1500).catch(() => {})
    }
    disposed = true
    teardownWorker('STT provider disposed')
    listeners.clear()
  }

  return {
    has,
    readiness,
    transcribe,
    openStream,
    audioFilterReady,
    voiceprintStatus,
    enrollVoiceprint,
    clearVoiceprint,
    preprocessAudio,
    notify,
    registerWithHost,
    dispose,
  }
}
