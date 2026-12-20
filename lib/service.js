import { randomUUID } from 'node:crypto'
import { createSessions, paused } from './sessions.js'
import { createApprovals } from './approvals.js'
import { createAsrCorrector } from './asr-correct.js'
import { createAudioCore, filterOptions } from './audio-core.js'
import { repolishText } from './dictation.js'
import { createImeMemory } from './ime-memory.js'
import { createImeSync } from './ime-sync.js'
import { createQwenInstaller } from './qwen-installer.js'
import { createUpdateChecker } from './update-checker.js'
import { buildContextPrompt, createSttProviders, CUSTOM_PROVIDER_ID, QWEN_PROVIDER_ID } from './stt-providers.js'
import { createVoice } from './voice.js'
import { controlRoute } from './http.js'
import { saveSettings } from './settings.js'

export const VOICE_ENHANCE_STT_ID = 'voice-enhance-stt'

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
  const imeSync = createImeSync(ctx, settings, imeMemory)
  const sttProviders = createSttProviders(ctx, settings, { audioCore })
  const qwenInstaller = createQwenInstaller(ctx, settings, { sttProviders, audioCore })
  const updateChecker = createUpdateChecker(ctx, settings)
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
  let cachedModels = [], modelsFetchedAt = 0
  let previousDshStt = 'auto'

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
          const memory = imeMemory.contextFor({ appName: 'DeepSeek Harness', bundleId: 'com.deepseek.harness' }, { enabled: s.adaptiveMemory !== false })
          const context = buildContextPrompt({ apps: ['DeepSeek Harness'], personalTerms: memory.personalTerms }, providerId)
          const res = await sttProviders.transcribe(providerId, wavBytes, { context, language: input.language || 'auto', signal, alreadyFiltered: true })
          const finalText = res.text?.trim() ? imeMemory.applyReplacements(res.text.trim()) : ''
          if (finalText) {
            imeMemory.record({
              text: finalText,
              rawText: res.text.trim(),
              mode: 'agent',
              live: { appName: 'DeepSeek Harness', bundleId: 'com.deepseek.harness' },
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

  async function syncDshSttReplacement(enabled) {
    const stt = ctx.speechToText ?? ctx.get?.('speechToText')
    const controller = ctx.speechController ?? ctx.get?.('speechController')
    if (!stt?.configure) return
    try {
      const currentPref = controller?.catalog?.()?.selection?.preference
        ?? controller?.catalog?.()?.selection?.providerId
        ?? 'auto'
      if (enabled) {
        if (currentPref && currentPref !== VOICE_ENHANCE_STT_ID) previousDshStt = currentPref
        if (currentPref !== VOICE_ENHANCE_STT_ID) {
          await stt.configure({ providerId: VOICE_ENHANCE_STT_ID })
        }
      } else if (currentPref === VOICE_ENHANCE_STT_ID) {
        await stt.configure({ providerId: previousDshStt && previousDshStt !== VOICE_ENHANCE_STT_ID ? previousDshStt : 'auto' })
      }
    } catch (e) {
      ctx.logger?.warn?.(`Failed to sync DSH STT replacement: ${e.message}`)
    }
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

  function encodeWave16k(pcmBytes) {
    const header = Buffer.alloc(44)
    header.write('RIFF'); header.writeUInt32LE(pcmBytes.length + 36, 4)
    header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
    header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28)
    header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
    header.write('data', 36); header.writeUInt32LE(pcmBytes.length, 40)
    return Buffer.concat([header, pcmBytes])
  }

  let activeComposer
  function cancelComposer(streamId) {
    if (!activeComposer || (streamId && activeComposer.id !== streamId)) return
    const entry = activeComposer
    activeComposer = undefined
    entry.audioStream?.cancel()
    entry.qwenStream?.cancel()
    entry.controller.abort()
  }

  function composerStart() {
    cancelComposer()
    const s = settings()
    if (!s.enabled) throw new Error('Voice Enhance is disabled')
    const primary = s.sttProvider === 'auto' ? voice.snapshot().stt.providerId : s.sttProvider
    const controller = new AbortController()
    const id = randomUUID()
    const entry = {
      id, primary, controller,
      pcmChunks: [], cleanChunks: [], latestText: '', endpointReached: false, preSpeech: undefined,
    }
    const { signal } = controller
    if ((s.noiseSuppression || s.speakerLock || s.autoStopOnPause) && audioCore.audioFilterReady()) {
      entry.audioStream = audioCore.openStream({
        ...filterOptions(s), autoStopOnPause: s.autoStopOnPause, pauseStopMs: Number(s.pauseStopMs), signal,
        onEndpoint() { entry.endpointReached = true },
      })
    }
    if (primary === QWEN_PROVIDER_ID && sttProviders.openStream) {
      const memory = imeMemory.contextFor({ appName: 'DeepSeek Harness', bundleId: 'com.deepseek.harness' }, { enabled: s.adaptiveMemory !== false })
      const context = buildContextPrompt({ apps: ['DeepSeek Harness'], personalTerms: memory.personalTerms }, QWEN_PROVIDER_ID)
      entry.qwenStream = sttProviders.openStream(QWEN_PROVIDER_ID, { context, signal, alreadyFiltered: !!entry.audioStream })
    }
    activeComposer = entry
    return { streamId: id }
  }

  async function composerChunk(streamId, pcmBase64) {
    const entry = activeComposer
    if (!entry || entry.id !== streamId) throw new Error('Unknown or expired composer stream')
    if (typeof pcmBase64 !== 'string' || !pcmBase64) return { text: imeMemory.applyReplacements(entry.latestText), endpointReached: entry.endpointReached }
    const pcm = Buffer.from(pcmBase64, 'base64')
    if (!pcm.length || pcm.length % 2) throw new TypeError('Invalid PCM16 chunk')
    entry.pcmChunks.push(pcm)
    const onPartial = text => { if (text) entry.latestText = text }
    if (entry.audioStream) {
      await entry.audioStream.feed(pcm, (clean, meta) => {
        if (entry.controller.signal.aborted) return
        entry.cleanChunks.push(clean)
        if (meta && meta.speechDetected === false) { entry.preSpeech = clean; return }
        if (meta && meta.isSpeaking === false && (meta.trailingSilenceMs ?? 0) >= 2600) { entry.preSpeech = clean; return }
        if (entry.preSpeech) {
          const merged = Buffer.concat([entry.preSpeech, clean])
          entry.preSpeech = undefined
          entry.streamFed = true
          entry.qwenStream?.feed(merged, onPartial)
          return
        }
        entry.streamFed = true
        entry.qwenStream?.feed(clean, onPartial)
      })
    } else if (entry.qwenStream) {
      entry.qwenStream.feed(pcm, onPartial)
    }
    return { text: imeMemory.applyReplacements(entry.latestText), endpointReached: entry.endpointReached }
  }

  async function composerFinish(streamId, tailPcmBase64) {
    const entry = activeComposer
    if (!entry || entry.id !== streamId) throw new Error('Unknown or expired composer stream')
    activeComposer = undefined
    const tail = typeof tailPcmBase64 === 'string' && tailPcmBase64 ? Buffer.from(tailPcmBase64, 'base64') : Buffer.alloc(0)
    if (tail.length) entry.pcmChunks.push(tail)
    const { signal } = entry.controller
    const s = settings()
    try {
      let af, wavBytes, result
      if (entry.audioStream) {
        af = await entry.audioStream.finish(tail.length ? tail : undefined)
        if (af.filtered || !af.allSegmentsKept) {
          entry.qwenStream?.cancel()
          if (af.filtered) return { text: '', filtered: af.filtered }
          wavBytes = af.ownerWavBytes
        }
      }
      if (entry.qwenStream && !wavBytes) {
        try {
          let finalTail = af ? af.tailPcmBytes : (tail.length ? tail : undefined)
          if (af && !entry.streamFed && entry.cleanChunks.length) {
            finalTail = Buffer.concat([...entry.cleanChunks, ...(finalTail?.length ? [finalTail] : [])])
            entry.preSpeech = undefined
          } else if (entry.preSpeech) {
            finalTail = finalTail?.length ? Buffer.concat([entry.preSpeech, finalTail]) : entry.preSpeech
            entry.preSpeech = undefined
          }
          result = await entry.qwenStream.finish(finalTail)
        } catch {
          entry.qwenStream.cancel()
        }
      }
      if (!result) {
        if (!wavBytes) {
          const allPcm = af ? Buffer.concat([...entry.cleanChunks, af.tailPcmBytes]) : Buffer.concat(entry.pcmChunks)
          if (!allPcm.length) return { text: '', filtered: 'no_speech' }
          wavBytes = encodeWave16k(allPcm)
        }
        const memory = imeMemory.contextFor({ appName: 'DeepSeek Harness', bundleId: 'com.deepseek.harness' }, { enabled: s.adaptiveMemory !== false })
        const context = buildContextPrompt({ apps: ['DeepSeek Harness'], personalTerms: memory.personalTerms }, entry.primary)
        if (sttProviders.has(entry.primary)) {
          result = await sttProviders.transcribe(entry.primary, wavBytes, { context, signal, alreadyFiltered: !!af })
        } else {
          result = await ctx.speechController.transcribe({ audioBase64: wavBytes.toString('base64'), providerId: entry.primary }, signal)
        }
      }
      const rawText = String(result?.text ?? '').trim()
      if (!rawText) return { text: '', filtered: result?.filtered ?? null }
      const snippet = imeMemory.matchSnippet(rawText)
      const finalText = snippet ?? imeMemory.applyReplacements(rawText)
      imeMemory.record({
        text: finalText,
        rawText,
        mode: snippet ? 'snippet' : 'agent',
        live: { appName: 'DeepSeek Harness', bundleId: 'com.deepseek.harness' },
        learn: !snippet && s.adaptiveMemory !== false,
      })
      return { text: finalText, filtered: null }
    } finally {
      entry.controller.abort()
    }
  }

  const service = {
    settings,
    registerHotkey,
    registeredHotkeys,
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
    submitDirectiveAudio: (id, pcm) => voice.submitDirectiveAudio(id, pcm),
    submitAudioBuffer: (...args) => track(voice.submitAudioBuffer(...args)),
    historyItems: () => imeMemory.snapshot().history,
    composerStart,
    composerChunk,
    composerFinish,
    composerCancel: cancelComposer,
    triggerStop: () => track(voice.stop()),
    async configure(patch) {
      const prev = settings()
      await saveSettings(ctx, patch)
      const next = settings()
      sttProviders.notify()
      if (next.replaceDshStt !== prev.replaceDshStt) await syncDshSttReplacement(next.replaceDshStt)
      if (!next.enabled || (!next.voiceApproval && approvals.current())) voice.discard()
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
    clearHistory: () => imeMemory.clearHistory(),
    clearMemory: () => imeMemory.clearMemory(),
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
    if (settings().replaceDshStt) void syncDshSttReplacement(true)
    return dispose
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
