import { randomUUID } from 'node:crypto'
import { dictate, polishClause, privateContext, recognitionContext } from './dictation.js'
import { buildContextPrompt, QWEN_PROVIDER_ID } from './stt-providers.js'
import { filterOptions } from './audio-core.js'
import { createRecognitionCoordinator, wave } from './recognition-turn.js'

// ASR may change punctuation or whitespace at release. Map the prefix back to
// the actual offset in this transcript, without tolerating a changed word.
function prefixEnd(text, prefix) {
  if (text.startsWith(prefix)) return prefix.length
  const expected = prefix.replace(/[\p{P}\s]/gu, '')
  let offset = 0
  for (const { 0: char, index } of text.matchAll(/[^\p{P}\s]/gu)) {
    if (offset === expected.length) return index
    if (!expected.startsWith(char, offset)) return -1
    offset += char.length
  }
  return offset === expected.length ? text.length : -1
}

function createLivePolish(ctx, job, settings, imeMemory, listening) {
  const controller = new AbortController()
  const { signal } = controller
  let text = '', stableText = '', vad, speculative, attempts = 0, inputKey
  // Reserve raw text when queued, but only hide it from the preview after the
  // corresponding result is ready. Later clauses may still be waiting.
  let queuedRaw = '', polishedRaw = '', polishedCommitted = '', lastCommittedPolished = ''
  let queue = Promise.resolve()

  function eligible() {
    if (signal.aborted) return false
    const opts = settings()
    return opts.dictationPolish && job.dictating &&
      !job.directivePromise && !job.directiveText && !job.live.selectedText.trim() && !job.live.selectionTruncated &&
      (!opts.speakerLock || (vad?.speechDetected === true && !vad.filtered))
  }
  function key() {
    const { polishLevel, customPolishPrompt, polishModel, adaptiveMemory } = settings()
    const { appName, bundleId, windowTitle, surroundingText, screenLines } = job.live
    return JSON.stringify([appName, bundleId, windowTitle, surroundingText, screenLines, polishLevel, customPolishPrompt, polishModel, adaptiveMemory])
  }
  function memory(utterance) {
    return imeMemory?.contextFor?.(job.live, { enabled: settings().adaptiveMemory !== false, utterance })
  }
  function retire() {
    controller.abort()
    speculative?.controller.abort()
  }
  function preview() {
    if (!listening(job) || !text) return
    const end = polishedRaw && eligible() && inputKey === key() ? prefixEnd(text, polishedRaw) : -1
    ctx.emit('voice-enhance/partial', { captureId: job.id, text: end < 0 ? text : polishedCommitted + text.slice(end) })
  }
  async function append(clause) {
    if (!eligible() || key() !== inputKey) return retire()
    const isCorrection = !!lastCommittedPolished && /不对|说错了|改成|改为|不是那个|重新说|算了/u.test(clause)
    const committedPrefix = isCorrection ? lastCommittedPolished : polishedCommitted.slice(-180)
    const result = await polishClause(ctx, clause, job.live, settings(), signal, memory(clause), { committedPrefix, isCorrection })
    if (!result || signal.aborted) return retire()
    if (isCorrection) polishedCommitted = polishedCommitted.slice(0, -lastCommittedPolished.length)
    polishedCommitted += result
    lastCommittedPolished = result
    return true
  }
  function advance() {
    if (!listening(job) || !text || !eligible()) return
    if (inputKey && key() !== inputKey) return retire()
    const pauseMs = vad?.trailingSilenceMs ?? 0
    if (text.length < 18 && !queuedRaw) {
      if (text.length < 4 || attempts >= 2 || speculative?.source === text) return
      if (vad?.speechDetected !== true || vad.isSpeaking !== false || pauseMs < 400) return
      speculative?.controller.abort()
      const specController = new AbortController()
      attempts++
      inputKey = key()
      speculative = {
        source: text, controller: specController,
        promise: dictate(ctx, text, job.live, settings(), specController.signal, memory(text)).catch(() => null),
      }
      return
    }
    speculative?.controller.abort()
    let rawCommittedLen = prefixEnd(stableText, queuedRaw)
    if (rawCommittedLen < 0) return
    for (const match of stableText.matchAll(/[。！？!?]/gu)) {
      const end = match.index + 1
      if (end - rawCommittedLen < 18) continue
      const prefix = stableText.slice(0, end)
      const offset = prefixEnd(text, prefix)
      if (offset < 0 || (text.length - offset < 8 && pauseMs < 450)) break
      const clause = stableText.slice(rawCommittedLen, end)
      rawCommittedLen = end
      queuedRaw = prefix
      inputKey ??= key()
      queue = queue.then(async () => {
        if (await append(clause)) {
          polishedRaw = prefix
          preview()
        }
      })
    }
  }
  function partial(value, meta) {
    if (!listening(job) || !value) return
    text = value.trim()
    stableText = meta?.stableText || ''
    preview()
    advance()
  }
  function onVad(meta) {
    vad = meta
    advance()
  }
  async function finish(spoken) {
    if (!eligible() || inputKey !== key()) return
    if (queuedRaw) {
      const end = prefixEnd(spoken, queuedRaw)
      if (end < 0) return
      await queue
      if (!eligible() || inputKey !== key()) return
      const tail = spoken.slice(end)
      if (/[^\p{P}\s]/u.test(tail) && !await append(tail)) return
      return { text: polishedCommitted, mode: 'dictation' }
    }
    const normalize = value => value.replace(/[，,。.!！?？\s]+$/gu, '')
    if (speculative && normalize(speculative.source) === normalize(spoken)) return speculative.promise
  }
  return { partial, onVad, finish, retire }
}

export function createVoice(ctx, sessions, settings, approvals, corrector, sttProviders, publish = () => {}, audioCore, imeMemory, {
  autoPrewarm = !process.env.NODE_TEST_CONTEXT,
  recognition = createRecognitionCoordinator(ctx, settings, sttProviders, audioCore),
} = {}) {
  let capture, review, steering, error, pasted, pastedMode = 'pasted'
  let last = {}
  function liveStatus() {
    const agent = sessions.current()
    const state = error ? 'error' : capture ? capture.state : pasted ? pastedMode : agent?.status !== 'running' ? 'idle'
      : steering?.agent === agent ? 'steering' : 'executing'
    return { state, error, ...last }
  }
  function snapshot() {
    return { ...liveStatus(), awaitingSend: !!review && review === sessions.current(), stt: recognition.readiness() }
  }
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && steering?.agent === agent) steering = undefined
  })
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    if (steering?.agent === agent && message.source.rpcId === steering.id) steering = undefined
  })
  function islandResult(job, status, text = '') {
    if (!job.cardTitle) return
    const title = job.cardTitle
    if (status !== 'streaming') job.cardTitle = undefined
    ctx.emit('voice-enhance/island-result', { captureId: job.id, status, title, text, streaming: status === 'streaming' })
  }
  function discard(id) {
    if (id !== undefined && id !== capture?.id) return
    clearTimeout(pasted)
    pasted = undefined
    pastedMode = 'pasted'
    if (capture) {
      islandResult(capture, 'cancelled')
      capture.polish?.retire()
      capture.controller.abort()
    }
    capture = review = error = undefined
  }
  function begin(displayedId, intent = 'auto', context) {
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
    const state = !decisionHold && mode === 'dictation' ? 'dictating' : 'listening'
    const job = { id: randomUUID(), agent, binding, decisionHold, mode, state, controller: new AbortController() }
    route(job, context)
    if (!decisionHold && mode !== 'agent') job.polish = createLivePolish(ctx, job, settings, imeMemory, listening)
    job.turn = recognition.begin({
      signal: job.controller.signal,
      onPartial: job.polish?.partial ?? (text => {
        if (text && listening(job)) ctx.emit('voice-enhance/partial', { captureId: job.id, text })
      }),
      onVad: job.polish?.onVad,
      onEndpoint() {
        if (!listening(job) || job.endpointFired || job.decisionHold || !settings().autoStopOnPause) return
        job.endpointFired = true
        ctx.emit('voice-enhance/auto-release', { captureId: job.id })
      },
    })
    discard()
    capture = job
    if (autoPrewarm && !decisionHold) {
      const opts = settings()
      if (opts.noiseSuppression || opts.speakerLock || opts.autoStopOnPause) {
        void audioCore?.prewarm?.(opts, capture.controller.signal)
      }
      if (job.turn.primary === QWEN_PROVIDER_ID) {
        void sttProviders?.prewarm?.(capture.controller.signal)
      }
    }
    return capture.id
  }
  function fail(id, reason) {
    if (!capture || capture.id !== id) return
    islandResult(capture, 'error')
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
    if (context || !job.live) job.live = privateContext({ ...job.live, ...context }, settings().screenContext)
    const { live } = job
    job.dictating = !job.decisionHold && (job.mode === 'dictation' || (job.mode === 'smart' && !live.isDshFrontmost &&
      (live.isEditableText === true || live.selectedText.length > 0 || live.selectionTruncated)))
  }
  function recognitionPrompt(job) {
    if (job.decisionHold) return '允许, 拒绝, 不要允许, 始终允许, 本次会话允许, allow, deny'
    const memory = imeMemory?.contextFor?.(job.live, { enabled: settings().adaptiveMemory !== false })
    return buildContextPrompt(recognitionContext(job.live, job.dictating ? undefined : corrector?.contextFor?.(job.agent), memory), job.turn.primary)
  }
  function submitDirectiveAudio(id, pcmBytes) {
    const job = capture
    if (!job || job.id !== id || job.decisionHold || !listening(job) || !pcmBytes?.length) return
    const opts = settings()
    job.polish?.retire()
    const primary = job.turn.primary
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
            context: 'Terms: 译制腔, 英文输入, 翻译成英文, 翻译成中文, 口语化, 正式书面, 精简, 分点',
            signal,
            alreadyFiltered: audioToTranscribe !== wavBytes,
          })
        } else {
          res = await ctx.speechController.transcribe({ audioBase64: audioToTranscribe.toString('base64'), providerId: primary }, signal)
        }
        if (signal.aborted || capture !== job) return ''
        const rawCleaned = String(res?.text ?? '').trim().replace(/^[，,。\.!！?？\s]+|[，,。\.!！?？\s]+$/gu, '')
        const cleaned = imeMemory?.applyReplacements?.(rawCleaned) ?? rawCleaned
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
    route(job, context)
    job.livePrompt ??= recognitionPrompt(job)
    return job.turn.feed(pcmBytes, job.livePrompt)
  }

  async function transformDictation(job, rawSpoken, options, reranOffline, interrupted) {
    const { live } = job
    const { signal } = job.controller
    const selectionDirect = Boolean(options.selectionDirect && live.selectedText.trim())
    const readOnlyDisplay = selectionDirect && live.isEditableText === false
    const directive = selectionDirect ? '' : String(job.directiveText ?? '').trim()
    if (!directive && !selectionDirect && !live.selectionTruncated) {
      const snippet = imeMemory?.matchSnippet?.(rawSpoken)
      if (snippet != null) {
        job.polish?.retire()
        return { text: snippet, mode: 'snippet' }
      }
    }
    if (readOnlyDisplay) job.cardTitle = rawSpoken
    const opts = settings()
    if (selectionDirect || directive || opts.dictationPolish || (opts.selectionRewrite && live.selectedText.trim())) {
      job.state = 'polishing'
      publish()
    }
    let polished
    if (!reranOffline && !options.selectionDirect && !directive) polished = await job.polish?.finish(rawSpoken)
    job.polish?.retire()
    if (interrupted()) return
    if (!polished) {
      const memory = imeMemory?.contextFor?.(live, { enabled: opts.adaptiveMemory !== false, utterance: rawSpoken })
      polished = await dictate(ctx, rawSpoken, live, opts, signal, memory, {
        directive, selectionDirect, readOnlyDisplay,
        onDelta: partial => { if (!interrupted()) islandResult(job, 'streaming', partial) },
      })
    }
    if (polished.failed) {
      if (polished.truncated) throw new Error('选中文本过长，已跳过改写并保留原文')
      throw new Error(readOnlyDisplay ? '划词处理失败，请重试' : '选中改写失败，已保留原文')
    }
    return { ...polished, text: imeMemory?.applyReplacements?.(polished.text) ?? polished.text }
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
      route(job, context)
      const { live, dictating } = job
      if (!dictating && !job.decisionHold) sessions.target(job.agent ?? null)
      const start = performance.now()
      const result = await job.turn.finish({ bytes, format, tailBytes, context: recognitionPrompt(job) })
      const { text, speakerScore = null, reranOffline = false } = result
      if (signal.aborted) return
      const timing = { lastAsrMs: Math.round(performance.now() - start), lastPolishMs: 0, lastReranOffline: reranOffline }
      last = { ...last, ...timing }
      if (result.filtered) {
        last = { ...last, lastFiltered: result.filtered, lastSpeakerScore: speakerScore }
        return
      }
      if (job.decisionHold) {
        await approvals.speak(job.binding, text)
        if (!signal.aborted) last = { ...timing, lastMode: 'approval', lastTargetApp: 'DeepSeek Harness', lastSpeakerScore: speakerScore }
        return
      }
      // Do not let normal dictation cross an intervening approval (even one already cleared).
      if (interrupted() || !text.trim()) return
      if (dictating) {
        if (job.directivePromise) {
          await job.directivePromise.catch(() => {})
          if (interrupted()) return
        }
        const rawSpoken = text.trim()
        const polishStart = performance.now()
        const dictated = await transformDictation(job, rawSpoken, options, reranOffline, interrupted)
        if (!dictated || interrupted()) return
        last = {
          ...timing, lastPolishMs: Math.round(performance.now() - polishStart),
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
          learn: dictated.mode !== 'snippet' && !job.directiveText && !options.selectionDirect && settings().adaptiveMemory !== false,
        })
        if (job.cardTitle) {
          islandResult(job, 'final', dictated.text)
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
      const corrected = corrector ? await corrector.correct(job.agent, text.trim(), signal) : text
      const finalAgent = imeMemory?.applyReplacements?.(corrected.trim()) ?? corrected.trim()
      if (interrupted() || !finalAgent) return
      last = {
        ...timing,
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
    } finally {
      islandResult(job, 'cancelled')
      job.polish?.retire()
      if (capture === job) capture = undefined
    }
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
