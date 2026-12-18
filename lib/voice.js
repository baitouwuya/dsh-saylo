import { randomUUID } from 'node:crypto'
import { buildContextPrompt } from './stt-providers.js'

// The speech controller validates the complete canonical WAV before inference.
function wave(bytes, format) {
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

export function createVoice(ctx, sessions, settings, approvals, corrector, sttProviders) {
  let capture, review, steering, error, lastTranscript, lastTranscriptAt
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
    const preferredId = configured === 'auto' ? selection?.providerId : configured
    let provider = preferredId ? providers.find(p => p.id === preferredId) : undefined
    if (!provider && configured === 'auto') {
      provider = providers.find(p => ['ready', 'standby'].includes(p.preparation?.phase)) ?? providers[0]
    }
    if (configured === 'auto' && provider?.id === 'deepseek-asr' && localReady(providers) && (cloudRetryAt > Date.now() || !['ready', 'standby'].includes(provider.preparation?.phase))) {
      provider = providers.find(p => p.id === 'sensevoice-local')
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
  function liveStatus() {
    const agent = sessions.current()
    const state = error ? 'error' : capture ? capture.state : agent?.status !== 'running' ? 'idle'
      : steering?.agent === agent ? 'steering' : 'executing'
    return { state, error, lastTranscript }
  }
  function snapshot() {
    return { ...liveStatus(), lastTranscriptAt, awaitingSend: !!review && review === sessions.current(), stt: readiness() }
  }
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && steering?.agent === agent) steering = undefined
  })
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    if (steering?.agent === agent && message.source.rpcId === steering.id) steering = undefined
  })
  function discard(id) {
    if (id !== undefined && id !== capture?.id) return
    capture?.controller.abort()
    capture = review = error = undefined
  }
  function begin(displayedId) {
    if (!settings().enabled) throw new Error('Voice Enhance is disabled')
    if (capture) throw new Error('Voice input already active')
    const binding = approvals?.snapshot()
    // Only physical widget PTT can authorize. A posted sidebar WAV is ordinary input.
    // Bind the card actually on screen at key-down, never the card present after ASR.
    const decisionHold = !!(binding?.id || binding?.waiting || displayedId)
    const agent = decisionHold ? undefined : sessions.target()
    if (decisionHold && (!settings().voiceApproval || !displayedId || binding?.id !== displayedId)) {
      throw new Error('请在当前悬浮授权卡片上点击，或按住说话')
    }
    const stt = readiness()
    if (!stt.ready) throw new Error(`STT (${stt.providerId}): ${stt.phase}`)
    discard()
    capture = { id: randomUUID(), agent, binding, decisionHold, state: 'listening', controller: new AbortController() }
    return capture.id
  }
  function fail(id, reason) {
    if (!capture || capture.id !== id) return
    discard()
    error = String(reason)
  }
  async function dispatch(agent, text, controller) {
    const id = randomUUID()
    if (agent.status === 'running') steering = { agent, id, controller }
    try { await sessions.send(agent, text, controller.signal, id) }
    catch (e) { if (steering?.id === id) steering = undefined; throw e }
  }
  async function submitAudioBuffer(id, bytes, format = 'wav') {
    const job = capture
    if (!job || job.id !== id || job.state !== 'listening') return
    if (job.decisionHold && format !== 'pcm') throw new Error('Approval audio must come from the native PTT hold')
    job.state = 'transcribing'
    const { signal } = job.controller
    try {
      const providerId = settings().sttProvider
      const wavBytes = wave(Buffer.from(bytes), format)
      const audioBase64 = wavBytes.toString('base64')
      const primary = providerId === 'auto' ? readiness().providerId : providerId
      const transcribeHost = (id, lifetime) => ctx.speechController.transcribe({ audioBase64, providerId: id }, lifetime)
      const contextPrompt = job.decisionHold
        ? '允许, 拒绝, 不要允许, 始终允许, 本次会话允许, allow, deny'
        : buildContextPrompt(corrector?.contextFor?.(job.agent), primary)
      let result
      if (sttProviders?.has(primary)) {
        result = await sttProviders.transcribe(primary, wavBytes, { context: contextPrompt, signal })
      } else if (providerId === 'auto' && primary === 'deepseek-asr') {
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
      const { text } = result
      if (signal.aborted) return
      if (job.decisionHold) {
        await approvals.speak(job.binding, text)
        return
      }
      // Do not let normal dictation cross an intervening approval (even one already cleared).
      const now = approvals?.snapshot()
      if (now && (now.waiting || now.id || now.revision !== job.binding.revision)) return
      sessions.target(job.agent)
      if (!text.trim()) return
      const corrected = corrector ? await corrector.correct(job.agent, text, signal) : text.trim()
      if (signal.aborted) return
      const after = approvals?.snapshot()
      if (after && (after.waiting || after.id || after.revision !== job.binding.revision)) return
      if (!corrected.trim()) return
      lastTranscript = corrected.trim()
      lastTranscriptAt = Date.now()
      corrector?.record(job.agent, lastTranscript)
      if (settings().autoSendVoice) await dispatch(job.agent, lastTranscript, job.controller)
      else review = job.agent
    } catch (e) {
      if (signal.aborted) return
      fail(id, e.message)
      throw e
    } finally { if (capture === job) capture = undefined }
  }
  async function sendReview() {
    if (!review || !settings().enabled || approvals?.forSidebar()) throw new Error('No pending transcript')
    const agent = sessions.target(review)
    review = undefined
    await dispatch(agent, lastTranscript, new AbortController())
  }
  function stop() {
    discard()
    steering?.controller.abort()
    steering = undefined
    return sessions.stop()
  }
  return { snapshot, liveStatus, begin, fail, submitAudioBuffer, sendReview, discard, stop }
}
