import { randomUUID } from 'node:crypto'
import { createSessions, paused } from './sessions.js'
import { createApprovals } from './approvals.js'
import { createAsrCorrector } from './asr-correct.js'
import { createAudioCore } from './audio-core.js'
import { repolishText } from './dictation.js'
import { createImeMemory } from './ime-memory.js'
import { createImeSync } from './ime-sync.js'
import { createQwenInstaller } from './qwen-installer.js'
import { createUpdateChecker } from './update-checker.js'
import { buildContextPrompt, createSttProviders, CUSTOM_PROVIDER_ID, QWEN_PROVIDER_ID } from './stt-providers.js'
import { createRecognitionCoordinator } from './recognition-turn.js'
import { createVoice } from './voice.js'
import { controlRoute } from './http.js'
import { saveSettings } from './settings.js'

export const VOICE_ENHANCE_STT_ID = 'voice-enhance-stt'
const replacementKey = Symbol.for('voice-enhance.sttReplacement')
const harness = { appName: 'DeepSeek Harness', bundleId: 'com.deepseek.harness' }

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
  const memory = createImeMemory({ persist: !process.env.NODE_TEST_CONTEXT })
  function withHistoryUpdate(change) {
    return (...args) => {
      const result = change(...args)
      ctx.emit('voice-enhance/history', memory.snapshot().history)
      return result
    }
  }
  const imeMemory = { ...memory, record: withHistoryUpdate(memory.record) }
  const imeSync = createImeSync(ctx, settings, imeMemory)
  const sttProviders = createSttProviders(ctx, settings, { audioCore })
  const qwenInstaller = createQwenInstaller(ctx, settings, { sttProviders, audioCore })
  const updateChecker = createUpdateChecker(ctx, settings)
  const recognition = createRecognitionCoordinator(ctx, settings, sttProviders, audioCore)
  const voice = createVoice(ctx, sessions, settings, approvals, corrector, sttProviders, publish, audioCore, imeMemory, { recognition })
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
  let cachedModels = [], modelsFetchedAt = 0

  async function listAvailableModels() {
    const now = Date.now()
    if (cachedModels.length && now - modelsFetchedAt < 30000) return cachedModels
    const llm = ctx.get?.('llm')
    if (!llm?.listProviders || !llm?.listModels) return cachedModels
    try {
      const providers = await Promise.resolve(llm.listProviders())
      if (!Array.isArray(providers)) return cachedModels
      const results = await Promise.allSettled(providers.map(async p => {
        const pid = p?.id ?? p?.provider
        if (!pid) return []
        const list = await llm.listModels(pid)
        const pLabel = p.displayName || p.name || pid
        return (Array.isArray(list) ? list : []).map(m => ({
          value: `${m.provider || pid}/${m.id}`,
          label: `${m.name || m.id} (${pLabel})`,
        }))
      }))
      const seen = new Set()
      const items = []
      for (const r of results) {
        if (r.status !== 'fulfilled') continue
        for (const item of r.value) {
          if (seen.has(item.value)) continue
          seen.add(item.value)
          items.push(item)
        }
      }
      cachedModels = items
      modelsFetchedAt = now
    } catch {}
    return cachedModels
  }

  function harnessPrompt(providerId) {
    const hints = imeMemory.contextFor(harness, { enabled: settings().adaptiveMemory !== false })
    return buildContextPrompt({ apps: [harness.appName], personalTerms: hints.personalTerms }, providerId)
  }
  function registerUnifiedHostStt() {
    const stt = ctx.speechToText ?? ctx.get?.('speechToText')
    if (!stt?.register) return () => {}
    try {
      return stt.register({
        info: { id: VOICE_ENHANCE_STT_ID, name: 'DSH-Saylo · 声落 (本地降噪 + 声纹 + 流式转写)', location: 'local', languages: ['auto'] },
        preparation: {
          snapshot: () => {
            const s = settings()
            const target = s.sttProvider === CUSTOM_PROVIDER_ID ? CUSTOM_PROVIDER_ID : QWEN_PROVIDER_ID
            const r = sttProviders.readiness(target)
            return r?.ready ? { phase: 'ready' } : { phase: 'unavailable', reason: r?.reason || 'unconfigured' }
          },
          subscribe: () => () => {},
          prepare() {},
          async cancel() {},
        },
        async transcribe(input, signal) {
          const s = settings()
          let wavBytes = Buffer.from(input.audio)
          const started = performance.now()
          if ((s.noiseSuppression || s.speakerLock) && sttProviders.audioFilterReady()) {
            const pre = await sttProviders.preprocessAudio(wavBytes, { signal })
            signal?.throwIfAborted()
            if (pre.filtered) {
              return { text: '', audioSeconds: Math.max(0, (wavBytes.length - 44) / 32000), inferenceSeconds: (performance.now() - started) / 1000 }
            }
            if (pre.wavBytes?.length) wavBytes = pre.wavBytes
          }
          const providerId = s.sttProvider === CUSTOM_PROVIDER_ID && sttProviders.readiness(CUSTOM_PROVIDER_ID)?.ready
            ? CUSTOM_PROVIDER_ID
            : QWEN_PROVIDER_ID
          const context = harnessPrompt(providerId)
          const res = await sttProviders.transcribe(providerId, wavBytes, { context, language: input.language || 'auto', signal, alreadyFiltered: true })
          const finalText = res.text?.trim() ? imeMemory.applyReplacements(res.text.trim()) : ''
          if (finalText) {
            imeMemory.record({
              text: finalText,
              rawText: res.text.trim(),
              mode: 'agent',
              live: harness,
              learn: s.adaptiveMemory !== false,
            })
            return { ...res, text: finalText }
          }
          return res
        },
      })
    } catch (e) {
      ctx.logger?.warn?.(`Failed to register ${VOICE_ENHANCE_STT_ID}: ${e.message}`)
      return () => {}
    }
  }

  // The host STT service outlives a plugin reload. Serialize changes on that
  // host, and don't let an old disposer undo a newer instance's ownership.
  function syncDshSttReplacement(enabled) {
    const stt = ctx.speechToText ?? ctx.get?.('speechToText')
    if (!stt?.configure || (!enabled && !stt[replacementKey])) return
    const state = stt[replacementKey] ??= { pending: Promise.resolve() }
    const sync = state.pending.then(async () => {
      const selection = ctx.speechController.catalog().selection
      const current = selection?.preference ?? selection?.providerId ?? 'auto'
      if (enabled) {
        if (current !== VOICE_ENHANCE_STT_ID) {
          state.previous = current
          await stt.configure({ providerId: VOICE_ENHANCE_STT_ID })
        }
        state.owner = lifetime
      } else if (state.owner === lifetime) {
        if (current === VOICE_ENHANCE_STT_ID && state.previous) await stt.configure({ providerId: state.previous })
        state.previous = state.owner = undefined
      }
    })
    state.pending = sync.catch(e => ctx.logger?.warn?.(`Failed to sync DSH STT replacement: ${e.message}`))
    return sync
  }

  const clients = new Set()
  const externalHotkeys = new Map()
  const registeredHotkeys = () => [...externalHotkeys.values()]
  function registerHotkey(binding) {
    if (!binding || typeof binding !== 'object') throw new TypeError('Expected hotkey binding object')
    const id = String(binding.id ?? '').trim()
    if (!id) throw new TypeError('Invalid hotkey binding id')
    const hotkey = binding.hotkey ?? 'off'
    const triggerMode = binding.triggerMode ?? 'hold'
    const action = binding.action ?? 'agent'
    if (!['right_option', 'option+space', 'f5', 'off'].includes(hotkey)) throw new TypeError(`Invalid hotkey: ${hotkey}`)
    if (!['hold', 'toggle', 'hybrid'].includes(triggerMode)) throw new TypeError(`Invalid triggerMode: ${triggerMode}`)
    if (!['agent', 'dictation'].includes(action)) throw new TypeError(`Invalid action: ${action}`)
    const entry = { id, label: String(binding.label ?? '').trim(), hotkey, triggerMode, action }
    if (hotkey === 'off') externalHotkeys.delete(id)
    else externalHotkeys.set(id, entry)
    ctx.emit('voice-enhance/hotkeys', registeredHotkeys())
    return () => {
      if (externalHotkeys.get(id) === entry) {
        externalHotkeys.delete(id)
        ctx.emit('voice-enhance/hotkeys', registeredHotkeys())
      }
    }
  }
  async function runBackgroundPrewarm() {
    if (process.env.NODE_TEST_CONTEXT || lifetime.signal.aborted) return
    let s
    try { s = settings() } catch { return }
    if (!s.enabled || !s.prewarmModels) return
    const tasks = []
    if ((s.noiseSuppression || s.speakerLock || s.autoStopOnPause || s.autoVoiceprint) && audioCore.audioFilterReady()) {
      tasks.push(audioCore.prewarm(s, lifetime.signal))
    }
    if (s.sttProvider === QWEN_PROVIDER_ID && sttProviders.readiness(QWEN_PROVIDER_ID)?.ready) {
      tasks.push(sttProviders.prewarm(lifetime.signal))
    }
    await Promise.allSettled(tasks)
  }

  let warmTimer
  function schedulePrewarm(delayMs = 500) {
    if (process.env.NODE_TEST_CONTEXT) return
    clearTimeout(warmTimer)
    warmTimer = setTimeout(() => { warmTimer = undefined; void runBackgroundPrewarm() }, delayMs)
    warmTimer.unref?.()
  }

  let activeComposer
  function cancelComposer(streamId) {
    if (!activeComposer || (streamId !== undefined && activeComposer.id !== streamId)) return
    activeComposer.controller.abort()
    activeComposer = undefined
  }
  function composerStart() {
    if (!settings().enabled) throw new Error('Voice Enhance is disabled')
    const entry = { id: randomUUID(), controller: new AbortController(), bytes: 0, latestText: '', endpointReached: false }
    entry.turn = recognition.begin({
      signal: entry.controller.signal,
      onEndpoint() { entry.endpointReached = true },
      onPartial(text) { if (text) entry.latestText = text },
    })
    entry.context = harnessPrompt(entry.turn.primary)
    activeComposer = entry
    return { streamId: entry.id }
  }
  function composerEntry(streamId) {
    if (!activeComposer || activeComposer.id !== streamId || activeComposer.finishing) throw new Error('Unknown or expired composer stream')
    return activeComposer
  }
  function composerPcm(entry, encoded) {
    if (!encoded) return
    const pcm = Buffer.from(encoded, 'base64')
    if (!pcm.length || pcm.length % 2) throw new TypeError('Invalid PCM16 chunk')
    entry.bytes += pcm.length
    if (entry.bytes > 120 * 32000) throw new RangeError('Composer recording exceeds 120 seconds')
    return pcm
  }
  async function composerChunk(streamId, pcmBase64) {
    const entry = composerEntry(streamId)
    try {
      const pcm = composerPcm(entry, pcmBase64)
      if (pcm) entry.turn.feed(pcm, entry.context)
      return { text: imeMemory.applyReplacements(entry.latestText), endpointReached: entry.endpointReached }
    } catch (error) {
      cancelComposer(streamId)
      throw error
    }
  }
  async function composerFinish(streamId, tailPcmBase64) {
    const entry = composerEntry(streamId)
    entry.finishing = true
    try {
      const tailBytes = composerPcm(entry, tailPcmBase64)
      const result = await entry.turn.finish({ tailBytes, context: entry.context })
      entry.controller.signal.throwIfAborted()
      const rawText = result.text?.trim()
      if (!rawText || result.filtered) return { text: '', filtered: result.filtered ?? null }
      const snippet = imeMemory.matchSnippet(rawText)
      const finalText = snippet ?? imeMemory.applyReplacements(rawText)
      imeMemory.record({
        text: finalText, rawText, mode: snippet ? 'snippet' : 'agent', live: harness,
        learn: !snippet && settings().adaptiveMemory !== false,
      })
      return { text: finalText, filtered: null }
    } finally {
      cancelComposer(streamId)
    }
  }

  const service = {
    settings,
    registerHotkey,
    registeredHotkeys,
    currentApproval: approvals.current,
    answerApproval: approvals.answer,
    beginWidgetCapture: (displayedId, intent, context) => { try { return voice.begin(displayedId, intent, context) } finally { publish() } },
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
    submitDirectiveAudio: (id, pcm) => voice.submitDirectiveAudio(id, pcm),
    submitAudioBuffer: (...args) => track(voice.submitAudioBuffer(...args)),
    historyItems: () => imeMemory.snapshot().history,
    composerStart,
    composerChunk,
    composerFinish,
    composerCancel: cancelComposer,
    triggerStop() { cancelComposer(); return track(voice.stop()) },
    async configure(patch) {
      const prev = settings()
      await saveSettings(ctx, patch)
      const next = settings()
      sttProviders.notify()
      if (!next.enabled) cancelComposer()
      if (!next.enabled || (!next.voiceApproval && approvals.current())) voice.discard()
      if ((next.enabled && next.replaceDshStt) !== (prev.enabled && prev.replaceDshStt)) {
        await syncDshSttReplacement(next.enabled && next.replaceDshStt)
      }
      if (next.enabled && next.prewarmModels && (!prev.prewarmModels || next.qwenAsrModel !== prev.qwenAsrModel || next.sttProvider !== prev.sttProvider)) {
        schedulePrewarm(300)
      }
      if (next.checkUpdates !== prev.checkUpdates) updateChecker.syncSchedule()
      if (next.imeLexiconSync !== prev.imeLexiconSync || next.imeLexiconPath !== prev.imeLexiconPath) {
        if (next.imeLexiconSync) imeSync.syncNow({ force: true })
        imeSync.syncSchedule()
      }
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
    addReplacement: (wrong, right) => imeMemory.addReplacement(wrong, right),
    removeReplacement: id => imeMemory.removeReplacement(id),
    addSnippet: (trigger, content) => imeMemory.addSnippet(trigger, content),
    removeSnippet: id => imeMemory.removeSnippet(id),
    repolish: (text, mode) => repolishText(ctx, text, mode, settings(), lifetime.signal),
    clearHistory: withHistoryUpdate(memory.clearHistory),
    clearMemory: withHistoryUpdate(memory.clearMemory),
    qwenStatus: model => qwenInstaller.status(model),
    installQwen: opts => qwenInstaller.startInstall(opts),
    cancelInstallQwen: () => qwenInstaller.cancelInstall(),
    prewarmQwen: model => sttProviders.prewarm(lifetime.signal, model),
    updateStatus: () => updateChecker.status(),
    checkUpdate: () => updateChecker.checkNow({ force: true }),
    applyUpdate: version => updateChecker.applyUpdate(version),
    cancelUpdate: () => updateChecker.cancelUpdate(),
    syncImeLexicon: () => imeSync.syncNow({ force: true }),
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
      const availableModels = await listAvailableModels()
      return { settings: settings(), sessionId: agent?.id, paused: !!agent && paused(ctx, agent),
        approval: approvals.forSidebar(), voiceprint: sttProviders.voiceprintStatus(), memory: imeMemory.snapshot(),
        qwen: qwenInstaller.status(), update: updateChecker.status(), imeSync: imeSync.status(), externalHotkeys: registeredHotkeys(), availableModels, ...voice.snapshot() }
    },
  }
  ctx.provide('voiceEnhance', service)
  ctx.emit('voice-enhance/ready', service)
  ctx.effect(() => sttProviders.registerWithHost())
  ctx.effect(() => {
    const dispose = registerUnifiedHostStt()
    if (settings().enabled && settings().replaceDshStt) void syncDshSttReplacement(true)
    return async () => {
      try { await syncDshSttReplacement(false) } finally { await dispose() }
    }
  })
  ctx.effect(() => ctx.webServer.register(controlRoute(ctx, service, lifetime.signal)))
  ctx.effect(() => {
    schedulePrewarm(500)
    updateChecker.syncSchedule()
    imeSync.syncSchedule()
    return () => { clearTimeout(warmTimer); warmTimer = undefined; updateChecker.dispose(); imeSync.dispose() }
  })
  ctx.effect(() => async () => {
    clearTimeout(warmTimer)
    cancelComposer()
    qwenInstaller.dispose()
    updateChecker.dispose()
    imeSync.dispose()
    lifetime.abort()
    voice.discard()
    await Promise.all([sttProviders.dispose(), audioCore.dispose()])
  })
}
