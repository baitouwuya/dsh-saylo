import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createWorker } from './ndjson-worker.js'

const root = join(import.meta.dirname, '..')
const localModelsDir = join(root, '.models')
const userModelsDir = join(homedir(), '.dsh', 'voice-enhance', 'models')
export const defaultModelsDir = resolve(
  process.env.VOICE_ENHANCE_MODELS_DIR || (existsSync(localModelsDir) ? localModelsDir : userModelsDir),
)
export const defaultVoiceprintPath = resolve(process.env.VOICE_ENHANCE_VOICEPRINT_PATH || join(homedir(), '.dsh', 'voice-enhance', 'voiceprint.json'))

export function audioCoreBinary(platform = process.platform) {
  const suffix = { darwin: 'macos', win32: 'win.exe', linux: 'linux' }[platform]
  return suffix && join(root, 'bin', `dsh-voice-audio-${suffix}`)
}

export function filterOptions({ noiseSuppression = true, speakerLock = false, autoVoiceprint = false, speakerThreshold = 0.45 }) {
  return { noiseSuppression, speakerLock, autoVoiceprint: Boolean(autoVoiceprint), speakerThreshold: Number(speakerThreshold) }
}

// Both backends use the same files, enrollment schema and offline commands.
// Never start either worker to answer the sidebar's periodic status request.
export function createAudioFilter({ available, modelsDir, voiceprintPath, send }) {
  function models() {
    const installed = available()
    const denoiserReady = installed && existsSync(join(modelsDir, 'gtcrn_simple.onnx'))
    const vadReady = installed && existsSync(join(modelsDir, 'silero_vad.onnx'))
    const speakerReady = installed && existsSync(join(modelsDir, 'campplus_zh_en.onnx'))
    return { denoiserReady, vadReady, speakerReady, noiseFilterReady: denoiserReady || vadReady, voiceprintReady: vadReady && speakerReady }
  }
  function voiceprintStatus() {
    let profile
    if (existsSync(voiceprintPath)) {
      try { profile = JSON.parse(readFileSync(voiceprintPath, 'utf8')) } catch {}
    }
    const sampleCount = Array.isArray(profile?.samples) && Array.isArray(profile?.centroid) ? profile.samples.length : 0
    return { ...models(), enrolled: sampleCount > 0, sampleCount, maxSamples: 24, readyForLock: sampleCount >= 3, updatedAt: sampleCount ? profile.updatedAt ?? null : null }
  }
  async function enrollVoiceprint(wavBytes, signal) {
    const res = await send('enroll_voiceprint', { wavBase64: Buffer.from(wavBytes).toString('base64') }, 20000, signal)
    return { ...voiceprintStatus(), enrolled: res.enrolled, sampleCount: res.sampleCount, updatedAt: res.updatedAt, durationSec: res.durationSec }
  }
  async function clearVoiceprint(signal) {
    const res = await send('clear_voiceprint', {}, 5000, signal)
    return { ...voiceprintStatus(), enrolled: res.enrolled, sampleCount: res.sampleCount, updatedAt: res.updatedAt }
  }
  async function preprocessAudio(wavBytes, options = {}) {
    const opts = filterOptions(options)
    if (!opts.noiseSuppression && !opts.speakerLock) return { wavBytes, filtered: null, speakerScore: null }
    const { wavBase64, filtered, speakerScore, speechSeconds, keptSegments, totalSegments, filterSeconds } = await send('preprocess_audio', {
      wavBase64: Buffer.from(wavBytes).toString('base64'), ...opts,
    }, 15000, options.signal)
    return { wavBytes: wavBase64 ? Buffer.from(wavBase64, 'base64') : null, filtered: filtered ?? null,
      speakerScore: speakerScore ?? null, speechSeconds, keptSegments, totalSegments, filterSeconds }
  }
  return { audioFilterReady: () => models().noiseFilterReady, voiceprintStatus, enrollVoiceprint, clearVoiceprint, preprocessAudio }
}

export function createAudioCore(ctx, {
  binaryPath = audioCoreBinary(), modelsDir = defaultModelsDir, voiceprintPath = defaultVoiceprintPath,
  spawnImpl, requestTimeoutMs,
} = {}) {
  const executable = binaryPath && resolve(binaryPath)
  const available = () => !!executable && existsSync(executable)
  const worker = createWorker(ctx, {
    name: 'Rust audio core', command: executable, cwd: executable && dirname(executable), available, spawnImpl, requestTimeoutMs,
    env: { VOICE_ENHANCE_MODELS_DIR: modelsDir, VOICE_ENHANCE_VOICEPRINT_PATH: voiceprintPath },
  })
  const filter = createAudioFilter({ available, modelsDir, voiceprintPath, send: worker.send })
  let warmupPromise
  function makeSilenceWav(durationMs = 320) {
    const dataLen = Math.floor(16000 * (durationMs / 1000)) * 2
    const buf = Buffer.alloc(44 + dataLen)
    buf.write('RIFF'); buf.writeUInt32LE(dataLen + 36, 4)
    buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16)
    buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
    buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28)
    buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
    buf.write('data', 36); buf.writeUInt32LE(dataLen, 40)
    return buf
  }
  function prewarm(options = {}, signal) {
    if (!available() || !filter.audioFilterReady()) return Promise.resolve(false)
    if (worker.running) return Promise.resolve(true)
    if (warmupPromise) return warmupPromise
    warmupPromise = (async () => {
      try {
        await filter.preprocessAudio(makeSilenceWav(320), { ...filterOptions(options), autoVoiceprint: false, signal })
        return true
      } catch {
        return false
      } finally {
        warmupPromise = undefined
      }
    })()
    return warmupPromise
  }
  function openStream({ signal, onEndpoint, autoStopOnPause = false, pauseStopMs = 1200, ...options } = {}) {
    const stream = worker.openStream({ ...filterOptions(options), autoStopOnPause, pauseStopMs: Number(pauseStopMs) }, signal)
    let endpoint = false
    return {
      id: stream.id,
      feed(pcmBytes, onDenoised) {
        return stream.feed(pcmBytes, res => {
          if (res.endpointReached === true && !endpoint) {
            endpoint = true
            onEndpoint?.()
          }
          if (res.pcmBase64) return onDenoised?.(Buffer.from(res.pcmBase64, 'base64'), res)
        })
      },
      async finish(tailPcmBytes) {
        const { tailPcmBase64, ownerWavBase64, filtered, speakerScore, keptSegments, totalSegments, allSegmentsKept, speechSeconds } =
          await stream.finish(tailPcmBytes)
        return { tailPcmBytes: Buffer.from(tailPcmBase64, 'base64'),
          ownerWavBytes: ownerWavBase64 ? Buffer.from(ownerWavBase64, 'base64') : undefined,
          filtered, speakerScore, keptSegments, totalSegments, allSegmentsKept, speechSeconds }
      },
      cancel: stream.cancel,
    }
  }
  return {
    ...filter, available, openStream, prewarm, dispose: worker.dispose,
    ping: () => worker.send('ping'),
    workerStatus: () => worker.send('voiceprint_status'),
    voiceprintStatus: () => ({ ...filter.voiceprintStatus(), engine: 'rust' }),
  }
}
