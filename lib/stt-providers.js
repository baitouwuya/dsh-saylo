import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createAudioFilter, defaultModelsDir, defaultVoiceprintPath, filterOptions } from './audio-core.js'
import { createWorker } from './ndjson-worker.js'
import { resolveVenvPython } from './qwen-installer.js'
import { defaultSettingsForPlatform } from './settings.js'

const DEFAULT_QWEN_MODEL = defaultSettingsForPlatform(process.platform).qwenAsrModel
const DEFAULT_WORKER = join(import.meta.dirname, '..', 'native', 'qwen3-asr-worker.py')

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
  // Keep ASR context strictly to short nouns/hotwords — never pass full previous sentences,
  // otherwise autoregressive ASR decoders echo prior utterances during pauses/silence.
  const parts = []
  if (Array.isArray(context.personalTerms) && context.personalTerms.length) {
    parts.push(`Terms: ${context.personalTerms.slice(0, 12).join(', ')}`)
  }
  if (Array.isArray(context.screenTerms) && context.screenTerms.length) {
    const shortTerms = context.screenTerms.map(t => String(t).trim()).filter(t => t && t.length <= 24).slice(0, 10)
    if (shortTerms.length) parts.push(`UI: ${shortTerms.join(', ')}`)
  }
  // Spend the limited prompt budget on vocabulary before descriptive metadata.
  if (Array.isArray(context.apps) && context.apps.length) parts.push(`Apps: ${context.apps.slice(0, 4).join(', ')}`)
  if (context.window) parts.push(`Window: ${String(context.window).slice(0, 40)}`)
  if (providerId === QWEN_PROVIDER_ID && context.session) {
    parts.push(`Session: ${String(context.session).slice(0, 36)}`)
  }
  return parts.join('; ').slice(0, 240)
}

export function createSttProviders(ctx, settings, {
  pythonPath,
  workerPath = DEFAULT_WORKER,
  modelsDir = defaultModelsDir,
  voiceprintPath = defaultVoiceprintPath,
  audioCore,
  fetchImpl = globalThis.fetch,
  spawnImpl,
  idleUnloadMs = 1800000,
  requestTimeoutMs = process.platform === 'darwin' ? 30000 : 60000,
} = {}) {
  const getPython = () => pythonPath ?? resolveVenvPython()
  const available = () => existsSync(getPython()) && existsSync(workerPath)
  const worker = createWorker(ctx, {
    name: 'Qwen3-ASR', command: getPython, args: [workerPath], cwd: dirname(workerPath), available, spawnImpl, requestTimeoutMs,
    env: { PYTHONUNBUFFERED: '1', PYTHONUTF8: '1', VOICE_ENHANCE_MODELS_DIR: modelsDir, VOICE_ENHANCE_VOICEPRINT_PATH: voiceprintPath },
  })
  const pythonFilter = createAudioFilter({ available, modelsDir, voiceprintPath, send: worker.send })
  const filter = () => audioCore?.available() ? audioCore : pythonFilter
  let idleTimer, warmupPromise
  const activeStreams = new Set()
  const listeners = new Set()

  function prewarm(signal, modelOverride) {
    if (!available()) return Promise.resolve(false)
    const model = modelOverride || settings().qwenAsrModel || DEFAULT_QWEN_MODEL
    if (warmupPromise) return warmupPromise
    clearIdleTimer()
    warmupPromise = (async () => {
      try {
        await worker.send('warmup', { model }, Math.max(requestTimeoutMs, 120000), signal)
        scheduleIdleUnload()
        return true
      } catch {
        return false
      } finally {
        warmupPromise = undefined
      }
    })()
    return warmupPromise
  }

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
    if (activeStreams.size || !idleUnloadMs || idleUnloadMs <= 0 || !worker.running) return
    idleTimer = setTimeout(() => {
      if (!activeStreams.size && worker.idle) worker.send('unload', {}, 5000).catch(() => {})
    }, idleUnloadMs)
    idleTimer.unref?.()
  }

  function readiness(providerId) {
    if (providerId === QWEN_PROVIDER_ID) {
      const ok = available()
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

  async function transcribeQwen(wavBytes, { context = '', language = 'auto', signal, alreadyFiltered = false } = {}) {
    const model = settings().qwenAsrModel || DEFAULT_QWEN_MODEL
    // First cold load of a 1.7B model can take a few seconds; allow generous timeout on initial call.
    const timeout = worker.running ? requestTimeoutMs : Math.max(requestTimeoutMs, 120000)
    const res = await worker.send('transcribe', {
      model,
      wavBase64: Buffer.from(wavBytes).toString('base64'),
      context,
      language,
      alreadyFiltered,
      ...filterOptions(settings()),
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

  function openStream(providerId, { context = '', language = 'auto', signal, alreadyFiltered = false } = {}) {
    if (providerId !== QWEN_PROVIDER_ID || !available()) return undefined
    clearIdleTimer()
    const model = settings().qwenAsrModel || DEFAULT_QWEN_MODEL
    const startTimeout = worker.running ? requestTimeoutMs : Math.max(requestTimeoutMs, 120000)
    const stream = worker.openStream({ model, context, language, chunkSizeSec: 1.0, alreadyFiltered, ...filterOptions(settings()) }, signal, startTimeout)
    function release() {
      if (!activeStreams.delete(cancel)) return
      signal?.removeEventListener('abort', cancel)
      scheduleIdleUnload()
    }
    function cancel() {
      if (!activeStreams.has(cancel)) return
      stream.cancel()
      release()
    }
    activeStreams.add(cancel)
    if (signal?.aborted) cancel()
    else signal?.addEventListener('abort', cancel, { once: true })
    return {
      id: stream.id,
      feed(pcmBytes, onPartial) {
        // Enqueue synchronously: MLX cold start must not block live Rust VAD.
        stream.feed(pcmBytes, res => {
          if (res.text) onPartial?.(String(res.text).trim(), { stableText: String(res.stableText ?? '').trim() })
        })
      },
      async finish(tailPcmBytes) {
        try {
          const res = await stream.finish(tailPcmBytes)
          return {
            text: String(res.text ?? '').trim(), filtered: res.filtered ?? null,
            speakerScore: res.speakerScore ?? null, inferenceSeconds: res.inferenceSeconds ?? 0,
          }
        } catch (error) {
          // A failed queued chunk can prevent stream_finish from reaching the worker.
          stream.cancel()
          throw error
        } finally {
          release()
        }
      },
      cancel,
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
        info: { id: QWEN_PROVIDER_ID, name: process.platform === 'darwin' ? 'Qwen3-ASR (MLX)' : 'Qwen3-ASR (CUDA/Local)', location: 'local', languages: ['auto'] },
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
    for (const cancel of activeStreams) cancel()
    clearIdleTimer()
    await worker.dispose()
    listeners.clear()
  }

  return {
    has,
    readiness,
    transcribe,
    openStream,
    prewarm,
    isRunning: () => worker.running,
    audioFilterReady: () => filter().audioFilterReady(),
    voiceprintStatus: () => filter().voiceprintStatus(),
    enrollVoiceprint: (bytes, signal) => filter().enrollVoiceprint(bytes, signal),
    clearVoiceprint: signal => filter().clearVoiceprint(signal),
    preprocessAudio: (bytes, { signal } = {}) => filter().preprocessAudio(bytes, { ...filterOptions(settings()), signal }),
    notify,
    registerWithHost,
    dispose,
  }
}
