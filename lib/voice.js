import { randomUUID } from 'node:crypto'
import { dictate, privateContext, recognitionContext } from './dictation.js'
import { buildContextPrompt, QWEN_PROVIDER_ID } from './stt-providers.js'
import { filterOptions } from './audio-core.js'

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

export function createVoice(ctx, sessions, settings, approvals, corrector, sttProviders, publish = () => {}, audioCore, imeMemory, { autoPrewarm = !process.env.NODE_TEST_CONTEXT } = {}) {
  let capture, review, steering, error, pasted, pastedMode = 'pasted'
  let last = {}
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
  function liveStatus() {
    const agent = sessions.current()
    const state = error ? 'error' : capture ? capture.state : pasted ? pastedMode : agent?.status !== 'running' ? 'idle'
      : steering?.agent === agent ? 'steering' : 'executing'
    return { state, error, ...last }
  }
  function snapshot() {
    return { ...liveStatus(), awaitingSend: !!review && review === sessions.current(), stt: readiness() }
  }
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && steering?.agent === agent) steering = undefined
  })
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    if (steering?.agent === agent && message.source.rpcId === steering.id) steering = undefined
  })
  function discard(id) {
    if (id !== undefined && id !== capture?.id) return
    clearTimeout(pasted)
    pasted = undefined
    pastedMode = 'pasted'
    capture?.speculative?.controller.abort()
    capture?.audioStream?.cancel()
    capture?.stream?.cancel()
    capture?.controller.abort()
    capture = review = error = undefined
  }
  function begin(displayedId, intent = 'auto') {
    if (!settings().enabled) throw new Error('Voice Enhance is disabled')
    if (capture) throw new Error('Voice input already active')
    const binding = approvals?.snapshot()
    // Only physical widget PTT can authorize. A posted sidebar WAV is ordinary input.
    // Bind the card actually on screen at key-down, never the card present after ASR.
    const decisionHold = !!(binding?.id || binding?.waiting || displayedId)
    const mode = intent === 'auto' ? (settings().inputMode ?? 'smart') : intent
    // Pin the candidate now, but don't require a session until we know the destination.
    const agent = decisionHold || mode === 'dictation' ? undefined : mode === 'agent' ? sessions.target() : sessions.current()
    if (decisionHold && (!settings().voiceApproval || !displayedId || binding?.id !== displayedId)) {
      throw new Error('请在当前悬浮授权卡片上点击，或按住说话')
    }
    const stt = readiness()
    if (!stt.ready) throw new Error(`STT (${stt.providerId}): ${stt.phase}`)
    discard()
    const state = !decisionHold && mode === 'dictation' ? 'dictating' : 'listening'
    capture = { id: randomUUID(), agent, binding, decisionHold, mode, state, controller: new AbortController() }
    if (autoPrewarm && !decisionHold) {
      const opts = settings()
      if (opts.noiseSuppression || opts.speakerLock || opts.autoStopOnPause) {
        void audioCore?.prewarm?.(opts, capture.controller.signal)
      }
      const primary = opts.sttProvider === 'auto' ? stt.providerId : opts.sttProvider
      if (primary === QWEN_PROVIDER_ID) {
        void sttProviders?.prewarm?.(capture.controller.signal)
      }
    }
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
  function listening(job) {
    return capture === job && ['listening', 'dictating'].includes(job.state)
  }
  function route(job, context) {
    const live = privateContext(context, settings().screenContext)
    const dictating = !job.decisionHold && (job.mode === 'dictation' || (job.mode === 'smart' && !live.isDshFrontmost &&
      (live.isEditableText === true || live.selectedText.length > 0)))
    return { live, dictating }
  }
  function submitDirectiveAudio(id, pcmBytes) {
    const job = capture
    if (!job || job.id !== id || job.decisionHold || !listening(job) || !pcmBytes?.length) return
    const opts = settings()
    const primary = opts.sttProvider === 'auto' ? readiness().providerId : opts.sttProvider
    const { signal } = job.controller
    const wavBytes = wave(Buffer.from(pcmBytes), 'pcm')
    job.directivePromise = (async () => {
      try {
        let audioToTranscribe = wavBytes
        if ((opts.noiseSuppression || opts.speakerLock) && audioCore?.audioFilterReady?.() && wavBytes.length >= 44 + 3200) {
          const pre = await audioCore.preprocessAudio(wavBytes, { ...filterOptions(opts), signal }).catch(() => null)
          if (signal.aborted || capture !== job) return ''
          if (pre?.filtered) {
            if (opts.cancelEmptyDirective !== false) {
              discard(id)
              publish()
              ctx.emit('voice-enhance/directive', { captureId: id, text: '', cancelled: true })
            } else {
              ctx.emit('voice-enhance/directive', { captureId: id, text: '', cancelled: false })
            }
            return ''
          }
          if (pre?.wavBytes?.length) audioToTranscribe = pre.wavBytes
        }
        let res
        if (sttProviders?.has(primary)) {
          res = await sttProviders.transcribe(primary, audioToTranscribe, {
            context: '英文输入, 更口语化, 正式书面, 精简, 列表, 翻译成英文, 翻译成中文',
            signal,
            alreadyFiltered: audioToTranscribe !== wavBytes,
          })
        } else {
          res = await ctx.speechController.transcribe({ audioBase64: audioToTranscribe.toString('base64'), providerId: primary }, signal)
        }
        if (signal.aborted || capture !== job) return ''
        const cleaned = String(res?.text ?? '').trim().replace(/^[，,。\.!！?？\s]+|[，,。\.!！?？\s]+$/gu, '')
        if (!cleaned && opts.cancelEmptyDirective !== false) {
          discard(id)
          publish()
          ctx.emit('voice-enhance/directive', { captureId: id, text: '', cancelled: true })
          return ''
        }
        job.directiveText = cleaned
        ctx.emit('voice-enhance/directive', { captureId: id, text: cleaned, cancelled: false })
        return cleaned
      } catch {
        if (!signal.aborted && capture === job) {
          ctx.emit('voice-enhance/directive', { captureId: id, text: '', cancelled: false })
        }
        return ''
      }
    })()
    return job.directivePromise
  }
  function pushChunk(id, pcmBytes, context) {
    const job = capture
    if (!job || job.id !== id || job.decisionHold || !listening(job) || !pcmBytes?.length) return
    if (!job.primary) {
      const opts = settings()
      const primary = job.primary = opts.sttProvider === 'auto' ? readiness().providerId : opts.sttProvider
      const { signal } = job.controller
      if ((opts.noiseSuppression || opts.speakerLock || opts.autoStopOnPause || opts.autoVoiceprint) && audioCore?.audioFilterReady?.()) {
        job.clean = []
        job.audioStream = audioCore.openStream({
          ...filterOptions(opts), autoStopOnPause: opts.autoStopOnPause, pauseStopMs: Number(opts.pauseStopMs), signal,
          onEndpoint() {
            if (!listening(job) || job.endpointFired || job.decisionHold || !settings().autoStopOnPause) return
            job.endpointFired = true
            ctx.emit('voice-enhance/auto-release', { captureId: id })
          },
        })
      }
      if (primary === QWEN_PROVIDER_ID && sttProviders?.openStream) {
        const { live, dictating } = route(job, context)
        const memory = imeMemory?.contextFor?.(live, { enabled: settings().adaptiveMemory !== false })
        const prompt = buildContextPrompt(recognitionContext(live, dictating ? undefined : corrector?.contextFor?.(job.agent), memory), primary)
        job.stream = sttProviders.openStream(primary, { context: prompt, signal, alreadyFiltered: !!job.audioStream })
      }
    }
    const onPartial = text => {
      if (listening(job) && text) {
        job.latestPartial = text
        ctx.emit('voice-enhance/partial', { captureId: id, text })
      }
    }
    const maybeSpeculate = meta => {
      const opts = settings()
      if (!opts.dictationPolish || !job.stream || job.decisionHold || job.directivePromise || job.directiveText) return
      if (!meta || meta.speechDetected !== true || meta.isSpeaking !== false || (meta.trailingSilenceMs ?? 0) < 400) return
      const partial = String(job.latestPartial ?? '').trim()
      if (partial.length < 4 || (job.speculativeCount ?? 0) >= 2 || job.speculative?.source === partial) return
      const { live, dictating } = route(job, context)
      if (!dictating || live.selectedText.trim()) return
      job.speculative?.controller.abort()
      const specController = new AbortController()
      const specSignal = AbortSignal.any([job.controller.signal, specController.signal])
      const memory = imeMemory?.contextFor?.(live, { enabled: opts.adaptiveMemory !== false, utterance: partial })
      const preReplaced = imeMemory?.applyReplacements?.(partial) ?? partial
      job.speculativeCount = (job.speculativeCount ?? 0) + 1
      job.speculative = {
        source: partial,
        controller: specController,
        promise: dictate(ctx, preReplaced, live, opts, specSignal, memory).catch(() => null),
      }
    }
    if (!job.audioStream) return job.stream?.feed(pcmBytes, onPartial)
    job.audioStream.feed(pcmBytes, (clean, meta) => {
      // A manual release stops previews, not the last in-flight audio feeds.
      if (job.controller.signal.aborted) return
      job.clean.push(clean)
      maybeSpeculate(meta)
      // Gate only leading silence and genuinely dead >2.6s pauses out of live ASR streaming
      // so softer speech or natural thinking pauses are never dropped mid-sentence.
      if (meta && meta.speechDetected === false) {
        job.preSpeech = clean
        return
      }
      if (meta && meta.isSpeaking === false && (meta.trailingSilenceMs ?? 0) >= 2600) {
        job.preSpeech = clean
        return
      }
      if (job.preSpeech) {
        const merged = Buffer.concat([job.preSpeech, clean])
        job.preSpeech = undefined
        job.streamFed = true
        return job.stream?.feed(merged, onPartial)
      }
      job.streamFed = true
      return job.stream?.feed(clean, onPartial)
    })
  }

  async function recognize(job, primary, bytes, format, tailBytes, context) {
    const { signal } = job.controller
    let af, wavBytes
    if (job.audioStream) {
      af = await job.audioStream.finish(tailBytes)
      signal.throwIfAborted()
      if (af.filtered || !af.allSegmentsKept) {
        job.stream?.cancel()
        if (af.filtered) return af
        if (!af.ownerWavBytes?.length) throw new Error('Missing verified owner audio')
        wavBytes = af.ownerWavBytes
      }
    }
    if (job.stream && !wavBytes) {
      try {
        let finalTail = af ? af.tailPcmBytes : tailBytes
        if (af && !job.streamFed && job.clean?.length) {
          // Short single-word utterance (e.g. "release") never crossed live 300ms speechDetected
          // before release; flush the full denoised buffer so zero syllables are dropped.
          finalTail = Buffer.concat([...job.clean, ...(finalTail?.length ? [finalTail] : [])])
          job.preSpeech = undefined
        } else if (job.preSpeech) {
          finalTail = finalTail?.length ? Buffer.concat([job.preSpeech, finalTail]) : job.preSpeech
          job.preSpeech = undefined
        }
        const res = await job.stream.finish(finalTail)
        return af ? { ...res, speakerScore: af.speakerScore } : res
      } catch {
        signal.throwIfAborted()
        // Retry the existing one-shot ASR path with the same verified PCM.
        job.stream.cancel()
      }
    }
    if (af) {
      wavBytes ??= wave(Buffer.concat([...job.clean, af.tailPcmBytes]), 'pcm')
    } else {
      wavBytes = wave(Buffer.from(bytes), format)
      // Skip tiny/incomplete holds before touching either resident worker.
      const filterable = wavBytes.length >= 44 + 3200 && wavBytes.subarray(0, 4).equals(Buffer.from('RIFF'))
      if (filterable && (settings().noiseSuppression || settings().speakerLock) &&
          (primary !== QWEN_PROVIDER_ID || audioCore?.audioFilterReady?.()) && sttProviders?.audioFilterReady?.()) {
        af = await sttProviders.preprocessAudio(wavBytes, { signal })
        signal.throwIfAborted()
        if (af.filtered) return af
        wavBytes = af.wavBytes
      }
    }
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
  async function submitAudioBuffer(id, bytes, format = 'wav', context, paste, tailBytes, options = {}) {
    const job = capture
    if (!job || job.id !== id || !listening(job)) return
    if (job.decisionHold && format !== 'pcm') throw new Error('Approval audio must come from the native PTT hold')
    job.state = 'transcribing'
    const { signal } = job.controller
    function interrupted() {
      const now = approvals?.snapshot()
      return signal.aborted || (now && (now.waiting || now.id || now.revision !== job.binding.revision))
    }
    try {
      const { live, dictating } = route(job, context)
      if (!dictating && !job.decisionHold) sessions.target(job.agent ?? null)
      const providerId = settings().sttProvider
      const primary = job.primary ?? (providerId === 'auto' ? readiness().providerId : providerId)
      const memory = job.decisionHold ? undefined : imeMemory?.contextFor?.(live, { enabled: settings().adaptiveMemory !== false })
      const contextPrompt = job.decisionHold
        ? '允许, 拒绝, 不要允许, 始终允许, 本次会话允许, allow, deny'
        : buildContextPrompt(recognitionContext(live, dictating ? undefined : corrector?.contextFor?.(job.agent), memory), primary)
      const result = await recognize(job, primary, bytes, format, tailBytes, contextPrompt)
      const { text, speakerScore = null } = result
      if (signal.aborted) return
      if (result.filtered) {
        last = { ...last, lastFiltered: result.filtered, lastSpeakerScore: speakerScore }
        return
      }
      if (job.decisionHold) {
        await approvals.speak(job.binding, text)
        if (!signal.aborted) last = { lastMode: 'approval', lastTargetApp: 'DeepSeek Harness', lastSpeakerScore: speakerScore }
        return
      }
      // Do not let normal dictation cross an intervening approval (even one already cleared).
      if (interrupted() || !text.trim()) return
      if (dictating) {
        if (job.directivePromise) {
          await job.directivePromise.catch(() => {})
          if (interrupted()) return
        }
        const selectionDirect = Boolean(options?.selectionDirect && live.selectedText.trim())
        const readOnlyDisplay = selectionDirect && live.isEditableText === false
        const directive = selectionDirect ? '' : String(job.directiveText ?? '').trim()
        const rawSpoken = text.trim()
        const snippetText = (directive || selectionDirect) ? null : imeMemory?.matchSnippet?.(rawSpoken)
        let dictated
        if (snippetText != null) {
          dictated = { text: snippetText, mode: 'snippet' }
        } else {
          const preReplaced = imeMemory?.applyReplacements?.(rawSpoken) ?? rawSpoken
          if (selectionDirect || directive || settings().dictationPolish || (settings().selectionRewrite && live.selectedText.trim())) {
            job.state = 'polishing'
            publish()
          }
          const normEq = (a, b) => String(a ?? '').trim().replace(/[，,。\.!！?？\s]+$/gu, '') === String(b ?? '').trim().replace(/[，,。\.!！?？\s]+$/gu, '')
          let polished
          if (!selectionDirect && !directive && job.speculative && normEq(job.speculative.source, rawSpoken)) {
            // Reuse already in-flight / completed speculative polish!
            polished = await job.speculative.promise
          } else {
            job.speculative?.controller.abort()
          }
          if (!polished) {
            const polishMemory = imeMemory?.contextFor?.(live, { enabled: settings().adaptiveMemory !== false, utterance: preReplaced }) ?? memory
            polished = await dictate(ctx, preReplaced, live, settings(), signal, polishMemory, {
              directive,
              selectionDirect,
              readOnlyDisplay,
              ...(readOnlyDisplay ? {
                onDelta: partial => {
                  if (!interrupted()) ctx.emit('voice-enhance/island-result', { title: rawSpoken, text: partial, streaming: true })
                },
              } : {}),
            })
          }
          if (polished.failed) throw new Error(readOnlyDisplay ? '划词处理失败，请重试' : '选中改写失败，已保留原文')
          const finalText = imeMemory?.applyReplacements?.(polished.text) ?? polished.text
          dictated = { ...polished, text: finalText }
        }
        if (interrupted()) return
        last = {
          lastTranscript: dictated.text,
          lastTranscriptAt: Date.now(),
          lastMode: dictated.mode,
          lastTargetApp: live.appName,
          lastSpeakerScore: speakerScore,
          lastFiltered: undefined,
        }
        imeMemory?.record?.({
          text: dictated.text,
          rawText: rawSpoken,
          mode: dictated.mode,
          live,
          speakerScore,
          learn: dictated.mode !== 'snippet' && !directive && !selectionDirect && settings().adaptiveMemory !== false,
        })
        if (readOnlyDisplay) {
          ctx.emit('voice-enhance/island-result', { title: rawSpoken, text: dictated.text, streaming: false })
          return
        }
        const pasteRes = await paste(dictated.text, live.pid)
        if (!signal.aborted) {
          pastedMode = pasteRes?.mode === 'clipboard' ? 'copied' : 'pasted'
          pasted = setTimeout(() => { pasted = undefined; pastedMode = 'pasted'; publish() }, pastedMode === 'copied' ? 2400 : 1200).unref()
        }
        return
      }
      sessions.target(job.agent)
      const preAgent = imeMemory?.applyReplacements?.(text.trim()) ?? text.trim()
      const corrected = corrector ? await corrector.correct(job.agent, preAgent, signal) : preAgent
      const finalAgent = imeMemory?.applyReplacements?.(corrected.trim()) ?? corrected.trim()
      if (interrupted() || !finalAgent) return
      last = {
        lastTranscript: finalAgent,
        lastTranscriptAt: Date.now(),
        lastMode: 'agent',
        lastTargetApp: 'DeepSeek Harness',
        lastSpeakerScore: speakerScore,
        lastFiltered: undefined,
      }
      imeMemory?.record?.({
        text: last.lastTranscript,
        rawText: text.trim(),
        mode: 'agent',
        live: { appName: 'DeepSeek Harness', bundleId: 'com.deepseek.harness' },
        speakerScore,
        learn: settings().adaptiveMemory !== false,
      })
      corrector?.record(job.agent, last.lastTranscript)
      if (settings().autoSendVoice) await dispatch(job.agent, last.lastTranscript, job.controller)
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
    await dispatch(agent, last.lastTranscript, new AbortController())
  }
  function stop() {
    discard()
    steering?.controller.abort()
    steering = undefined
    return sessions.stop()
  }
  return { snapshot, liveStatus, begin, fail, pushChunk, submitDirectiveAudio, submitAudioBuffer, sendReview, discard, stop }
}
