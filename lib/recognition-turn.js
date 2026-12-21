import { QWEN_PROVIDER_ID } from './stt-providers.js'
import { filterOptions } from './audio-core.js'

// The speech controller validates the complete canonical WAV before inference.
export function wave(bytes, format) {
  if (format === 'wav') return bytes
  if (format !== 'pcm' || !bytes.length || bytes.length % 2) throw new Error('Expected mono PCM16 LE at 16 kHz')
  const header = Buffer.alloc(44)
  header.write('RIFF'); header.writeUInt32LE(bytes.length + 36, 4)
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28)
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(bytes.length, 40)
  return Buffer.concat([header, bytes])
}

function minorRejection({ keptSegments, keptSpeechSeconds = 0, rejectedSpeechSeconds: rejected }) {
  return keptSegments >= 1 && rejected < 0.6 && rejected / Math.max(0.1, keptSpeechSeconds + rejected) < 0.12
}

export function createRecognitionCoordinator(ctx, settings, sttProviders, audioCore) {
  let active
  let cloudRetryAt = 0
  function localReady(providers = ctx.speechController.catalog().providers) {
    return providers.some(p => p.id === 'sensevoice-local' && ['ready', 'standby'].includes(p.preparation?.phase))
  }
  function readiness() {
    const { providers = [], selection, maxDurationSeconds, maxAudioBytes } = ctx.speechController.catalog()
    const configured = settings().sttProvider
    if (sttProviders?.has(configured)) {
      const local = sttProviders.readiness(configured)
      return { ...local, maxDurationSeconds: maxDurationSeconds ?? 60, maxAudioBytes: maxAudioBytes ?? 4 * 1024 * 1024 }
    }
    const hostProviders = providers.filter(p => p.id !== 'voice-enhance-stt')
    const preferredId = configured === 'auto'
      ? (selection?.providerId === 'voice-enhance-stt' ? undefined : selection?.providerId)
      : configured
    let provider = preferredId ? hostProviders.find(p => p.id === preferredId) : undefined
    if (!provider && configured === 'auto') {
      provider = hostProviders.find(p => ['ready', 'standby'].includes(p.preparation?.phase)) ?? hostProviders[0]
    }
    if (configured === 'auto' && provider?.id === 'deepseek-asr' && localReady(hostProviders) && (cloudRetryAt > Date.now() || !['ready', 'standby'].includes(provider.preparation?.phase))) {
      provider = hostProviders.find(p => p.id === 'sensevoice-local')
    }
    const phase = provider?.preparation?.phase ?? 'unavailable'
    return {
      phase,
      ready: ['ready', 'standby'].includes(phase),
      providerId: provider?.id ?? configured,
      maxDurationSeconds,
      maxAudioBytes,
    }
  }

  async function transcribe(primary, wavBytes, context, signal, af) {
    let result
    if (sttProviders?.has(primary)) {
      result = await sttProviders.transcribe(primary, wavBytes, { context, signal, alreadyFiltered: !!af })
    } else {
      const audioBase64 = wavBytes.toString('base64')
      const transcribeHost = (providerId, lifetime) => ctx.speechController.transcribe({ audioBase64, providerId }, lifetime)
      if (settings().sttProvider === 'auto' && primary === 'deepseek-asr') {
        const deadline = AbortSignal.timeout(5000)
        try { result = await transcribeHost(primary, AbortSignal.any([signal, deadline])) }
        catch (err) {
          signal.throwIfAborted()
          const code = err.details?.code ?? err.code
          if (!deadline.aborted && !['service-unavailable', 'service-error', 'timeout', 'rate-limited', 'ETIMEDOUT', 'ECONNRESET'].includes(code)
            && !/fetch failed|request failed:|timed out/i.test(err.message)) throw err
          cloudRetryAt = Date.now() + 600000
          if (!localReady()) throw err
          result = await transcribeHost('sensevoice-local', signal)
        }
      } else result = await transcribeHost(primary, signal)
    }
    return af ? { ...result, speakerScore: af.speakerScore } : result
  }

  // Reserve at key-down, before the first PCM arrives. Only the owner can release
  // the slot: an aborted finish can settle after the next recording has begun.
  function begin({ signal, onEndpoint, onVad, onPartial }) {
    if (active) throw new Error('Voice input already active')
    const { providerId: primary, ready, phase } = readiness()
    if (!ready) {
      if (primary === QWEN_PROVIDER_ID) {
        throw new Error(`千问本地模型未安装，请到「按键与引擎」一键安装或切换为「自动」 (STT ${primary}: ${phase})`)
      }
      throw new Error(`STT (${primary}): ${phase}`)
    }
    const opts = settings()
    const clean = []
    let audio, asr, asrFedCount = 0
    const turn = { primary, feed, finish }
    active = turn
    signal.addEventListener('abort', cancel, { once: true })
    return turn

    function release() {
      signal.removeEventListener('abort', cancel)
      clean.length = 0
      if (active === turn) active = undefined
    }
    function cancel() {
      audio?.cancel()
      asr?.cancel()
      release()
    }
    function open(context) {
      if ((opts.noiseSuppression || opts.speakerLock || opts.autoStopOnPause || opts.autoVoiceprint) && audioCore?.audioFilterReady?.()) {
        audio = audioCore.openStream({
          ...filterOptions(opts), autoStopOnPause: opts.autoStopOnPause, pauseStopMs: Number(opts.pauseStopMs), signal, onEndpoint,
        })
      }
      if (primary === QWEN_PROVIDER_ID) {
        asr = sttProviders?.openStream?.(primary, { context, signal, alreadyFiltered: !!audio })
      }
    }
    function feed(pcm, context) {
      if (!audio && !asr && !clean.length) open(context)
      if (audio) return audio.feed(pcm, consume)
      return consume(pcm)
    }
    function consume(pcm, meta) {
      if (signal.aborted) return
      clean.push(pcm)
      if (!asr) return
      if (meta) onVad?.(meta)
      if (meta?.speechDetected === false || (meta?.isSpeaking === false && meta.trailingSilenceMs >= 2600)) return
      // A VAD decision can span many chunks. Keep the entire pending range,
      // and retain the original clean PCM for a failed streaming decode.
      const pending = asrFedCount === clean.length - 1 ? pcm : Buffer.concat(clean.slice(asrFedCount))
      asrFedCount = clean.length
      return asr.feed(pending, onPartial)
    }
    async function finish({ bytes, format = 'pcm', tailBytes, context }) {
      try {
        let af, wavBytes
        if (audio) {
          af = await audio.finish(tailBytes)
          audio = undefined
          signal.throwIfAborted()
          if (af.filtered) {
            asr?.cancel()
            return af
          }
          tailBytes = af.tailPcmBytes
        }
        if (tailBytes?.length) clean.push(tailBytes)
        const mixed = af?.allSegmentsKept === false
        if (asr && (!mixed || minorRejection(af))) {
          try {
            const tail = clean.length > asrFedCount ? Buffer.concat(clean.slice(asrFedCount)) : undefined
            const result = await asr.finish(tail)
            signal.throwIfAborted()
            if (!mixed || (result.text?.trim() && !result.filtered)) {
              return af ? { ...result, speakerScore: af.speakerScore } : result
            }
          } catch {
            signal.throwIfAborted()
            // A failed live decode must retry the complete verified recording.
          }
        }
        const reranOffline = !!asr
        asr?.cancel()
        asr = undefined
        if (mixed) {
          if (!af.ownerWavBytes?.length) throw new Error('Missing verified owner audio')
          wavBytes = af.ownerWavBytes
        } else {
          // Native sends the complete original recording on release; Composer
          // sends only its tail. Never concatenate native audio a second time.
          const input = af || !bytes ? Buffer.concat(clean) : Buffer.from(bytes)
          if (!bytes && !input.length) return { text: '', filtered: 'no_speech' }
          wavBytes = wave(input, format)
          if (!af && wavBytes.length >= 44 + 3200 && wavBytes.toString('ascii', 0, 4) === 'RIFF' &&
              (opts.noiseSuppression || opts.speakerLock) && (primary !== QWEN_PROVIDER_ID || audioCore?.audioFilterReady?.()) &&
              sttProviders?.audioFilterReady?.()) {
            af = await sttProviders.preprocessAudio(wavBytes, { signal })
            signal.throwIfAborted()
            if (af.filtered) return af
            wavBytes = af.wavBytes
          }
        }
        const result = await transcribe(primary, wavBytes, context, signal, af)
        signal.throwIfAborted()
        return { ...result, reranOffline }
      } catch (error) {
        if (!signal.aborted) cancel()
        throw error
      } finally {
        release()
      }
    }
  }
  return { begin, readiness }
}
