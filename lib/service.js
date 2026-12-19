import { createSessions, paused } from './sessions.js'
import { createApprovals } from './approvals.js'
import { createAsrCorrector } from './asr-correct.js'
import { createAudioCore } from './audio-core.js'
import { createImeMemory } from './ime-memory.js'
import { createSttProviders } from './stt-providers.js'
import { createVoice } from './voice.js'
import { controlRoute } from './http.js'
import { saveSettings } from './settings.js'

export const name = 'voice-enhance'
export const inject = ['agents', 'sessionController', 'speechController', 'speechToText', 'configEditor', 'webServer', 'typertGateway', 'connection']

export function apply(ctx) {
  const lifetime = new AbortController()
  const settings = () => {
    const value = ctx.get('voiceEnhanceSettings')
    if (!value) throw new Error('Voice Enhance settings are not active')
    return value
  }
  const sessions = createSessions(ctx)
  const approvals = createApprovals(ctx, sessions, () => ctx.get('voiceEnhanceSettings'), lifetime.signal)
  const corrector = createAsrCorrector(ctx, settings)
  const audioCore = createAudioCore(ctx)
  const imeMemory = createImeMemory({ persist: !process.env.NODE_TEST_CONTEXT })
  const sttProviders = createSttProviders(ctx, settings, { audioCore })
  const voice = createVoice(ctx, sessions, settings, approvals, corrector, sttProviders, publish, audioCore, imeMemory)
  let last = voice.liveStatus()
  function publish() {
    approvals.refresh()
    const next = voice.liveStatus()
    if (last.state === next.state && last.error === next.error && last.lastTranscript === next.lastTranscript &&
      last.lastMode === next.lastMode && last.lastTargetApp === next.lastTargetApp) return
    last = next
    ctx.emit('voice-enhance/status', next)
  }
  for (const event of ['agent/status', 'agent/inbox/claimed', 'agent/created', 'agent/disposed']) {
    ctx.on(event, publish)
  }
  async function track(job) {
    publish()
    try { return await job } finally { publish() }
  }
  const clients = new Set()
  const service = {
    settings,
    currentApproval: approvals.current,
    answerApproval: approvals.answer,
    beginWidgetCapture: (displayedId, intent) => { try { return voice.begin(displayedId, intent) } finally { publish() } },
    liveStatus: voice.liveStatus,
    pin(id) { const result = sessions.pin(id); publish(); return result },
    onFocus(listener) {
      clients.add(listener)
      return () => clients.delete(listener)
    },
    focusSession() {
      const agent = sessions.current()
      if (agent) for (const open of clients) open(agent.id)
    },
    pushAudioChunk: (id, pcm, context) => voice.pushChunk(id, pcm, context),
    submitAudioBuffer: (...args) => track(voice.submitAudioBuffer(...args)),
    triggerStop: () => track(voice.stop()),
    async configure(patch) {
      await saveSettings(ctx, patch)
      const next = settings()
      sttProviders.notify()
      if (!next.enabled || (!next.voiceApproval && approvals.current())) voice.discard()
      approvals.refresh(true)
      ctx.emit('voice-enhance/settings', next)
      publish()
    },
    sendReview: () => track(voice.sendReview()),
    voiceprintStatus: () => sttProviders.voiceprintStatus(),
    async enrollVoiceprint(wavBytes) {
      const result = await sttProviders.enrollVoiceprint(wavBytes, lifetime.signal)
      publish()
      return result
    },
    async clearVoiceprint() {
      const result = await sttProviders.clearVoiceprint(lifetime.signal)
      publish()
      return result
    },
    addTerm: term => imeMemory.addTerm(term),
    removeTerm: term => imeMemory.removeTerm(term),
    clearHistory: () => imeMemory.clearHistory(),
    clearMemory: () => imeMemory.clearMemory(),
    setHelperState(state, captureId, error) {
      try {
        if (state === 'listening') return voice.begin(undefined, 'agent')
        if (state === 'error') return voice.fail(captureId, error)
        if (state !== 'idle') throw new Error('Unknown capture state')
        voice.discard(captureId)
      } finally { publish() }
    },
    async getStatus() {
      const agent = sessions.current()
      const cua = ctx.get?.('cuaCopilotSettings')
      const cuaHotkey = cua?.enabled && cua.voiceHotkey && cua.voiceHotkey !== 'off'
        ? { hotkey: cua.voiceHotkey, triggerMode: cua.voiceTriggerMode || 'hold' } : null
      return { settings: settings(), sessionId: agent?.id, paused: !!agent && paused(ctx, agent),
        approval: approvals.forSidebar(), voiceprint: sttProviders.voiceprintStatus(), memory: imeMemory.snapshot(), cuaHotkey, ...voice.snapshot() }
    },
  }
  ctx.provide('voiceEnhance', service)
  ctx.effect(() => sttProviders.registerWithHost())
  ctx.effect(() => ctx.webServer.register(controlRoute(ctx, service, lifetime.signal)))
  ctx.effect(() => async () => {
    lifetime.abort()
    voice.discard()
    await Promise.all([sttProviders.dispose(), audioCore.dispose()])
  })
}
