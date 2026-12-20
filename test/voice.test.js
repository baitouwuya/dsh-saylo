import test from 'node:test'
import assert from 'node:assert/strict'
import { createVoice } from '../lib/voice.js'

function fixture(approvals) {
  const settings = { enabled: true, autoSendVoice: true, sttProvider: 'sensevoice-local' }
  const agent = { status: 'idle' }, listeners = {}, calls = [], sent = [], emitted = []
  const provider = { id: 'sensevoice-local', preparation: { phase: 'standby' } }
  const result = Promise.withResolvers()
  const speechController = {
    catalog: () => ({ providers: [{ id: 'deepseek-asr', preparation: { phase: 'ready' } }, provider] }),
    transcribe: (...args) => { calls.push(args); return result.promise },
  }
  const sessions = {
    current: () => agent,
    target(a = agent) { if (a !== this.current()) throw new Error('changed'); return a },
    send: (...args) => { sent.push(args); agent.status = 'running' },
    stop: () => { agent.status = 'idle' },
  }
  const ctx = { speechController, on: (k, fn) => { listeners[k] = fn }, emit: (k, data) => { emitted.push([k, data]) } }
  const v = createVoice(ctx, sessions, () => settings, approvals)
  return { v, ctx, agent, settings, provider, speechController, sessions, listeners, calls, sent, result, emitted }
}

test('local-only readiness, PCM WAV header, release dispatch, timestamps and executing state', async () => {
  const { v, provider, settings, calls, sent, result } = fixture()
  provider.preparation.phase = 'unprepared'
  assert.throws(v.begin, /unprepared/)
  provider.preparation.phase = 'ready'
  settings.enabled = false
  assert.throws(v.begin, /disabled/)
  settings.enabled = true
  const id = v.begin()
  assert.equal(v.snapshot().state, 'listening')
  assert.throws(v.begin, /already/)
  const job = v.submitAudioBuffer(id, [1, 2], 'pcm')
  assert.equal(v.snapshot().state, 'transcribing')
  assert.equal(calls[0][0].providerId, 'sensevoice-local')
  const wav = Buffer.from(calls[0][0].audioBase64, 'base64')
  assert.equal(wav.length, 46)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(wav.readUInt32LE(40), 2)
  result.resolve({ text: '  你好 ' })
  await job
  assert.equal(sent[0][1], '你好')
  assert.equal(v.snapshot().state, 'executing')
  assert.equal(v.snapshot().lastTranscript, '你好')
  assert.ok(v.snapshot().lastTranscriptAt > 0)
  v.stop()
  assert.equal(v.snapshot().state, 'idle')
})

test('WAV passthrough, review once, steering remains until matching claim', async () => {
  const { v, settings, calls, agent, listeners, sent, result } = fixture()
  settings.autoSendVoice = false
  agent.status = 'running'
  result.resolve({ text: 'change' })
  await v.submitAudioBuffer(v.begin(), Buffer.from('wav'))
  assert.equal(calls[0][0].audioBase64, 'd2F2')
  assert.equal(sent.length, 0)
  assert.ok(v.snapshot().awaitingSend)
  await v.sendReview()
  await assert.rejects(v.sendReview(), /pending/)
  const claim = rpcId => listeners['agent/inbox/claimed']({ agent, message: { source: { rpcId } } })
  claim('other')
  assert.equal(v.snapshot().state, 'steering')
  claim(sent[0][3])
  assert.equal(v.snapshot().state, 'executing')
})

test('Stop invalidates late capture, duplicate release and even an STT worker ignoring abort', async () => {
  const { v, calls, sent, result } = fixture()
  const old = v.begin()
  v.stop()
  const id = v.begin()
  await v.submitAudioBuffer(old, [1])
  const job = v.submitAudioBuffer(id, [1])
  await v.submitAudioBuffer(id, [1])
  assert.equal(calls.length, 1)
  v.stop()
  assert.ok(calls[0][1].aborted)
  v.begin()
  result.resolve({ text: 'too late' })
  await job
  assert.equal(v.snapshot().state, 'listening')
  assert.equal(v.snapshot().lastTranscript, undefined)
  assert.equal(sent.length, 0)
})

test('refuses retargeted or malformed recordings and surfaces transcription errors', async () => {
  const { v, sessions, result, sent } = fixture()
  await assert.rejects(v.submitAudioBuffer(v.begin(), [1], 'pcm'), /PCM16/)
  assert.equal(v.snapshot().state, 'error')
  const job = v.submitAudioBuffer(v.begin(), [1])
  sessions.current = () => ({})
  result.resolve({ text: 'wrong session' })
  await assert.rejects(job, /changed/)
  assert.equal(sent.length, 0)
  const f = fixture()
  f.result.reject(new Error('worker failed'))
  await assert.rejects(f.v.submitAudioBuffer(f.v.begin(), [1]), /worker failed/)
  assert.equal(f.v.snapshot().error, 'worker failed')
})

test('silent or empty transcription cancels quietly without entering error state', async () => {
  const { v, result, sent, agent } = fixture()
  result.resolve({ text: '   ' })
  await v.submitAudioBuffer(v.begin(), Buffer.from('wav'))
  assert.equal(sent.length, 0)
  assert.equal(v.snapshot().state, 'idle')
  assert.equal(v.snapshot().error, undefined)
  assert.equal(v.snapshot().lastTranscript, undefined)

  const f2 = fixture()
  f2.agent.status = 'running'
  f2.result.resolve({ text: '' })
  await f2.v.submitAudioBuffer(f2.v.begin(), Buffer.from('wav'))
  assert.equal(f2.sent.length, 0)
  assert.equal(f2.v.snapshot().state, 'executing')
  assert.equal(f2.v.snapshot().error, undefined)
})

test('auto sttProvider follows DSH default (pins the selected provider) and supports deepseek-asr override', async () => {
  const f = fixture()
  f.settings.sttProvider = 'auto'
  f.result.resolve({ text: '向左移' })
  await f.v.submitAudioBuffer(f.v.begin(), Buffer.from('wav'))
  assert.equal(f.calls[0][0].providerId, 'deepseek-asr')
  assert.equal(f.sent[0][1], '向左移')

  const f2 = fixture()
  f2.settings.sttProvider = 'deepseek-asr'
  f2.result.resolve({ text: '点确定' })
  await f2.v.submitAudioBuffer(f2.v.begin(), Buffer.from('wav'))
  assert.equal(f2.calls[0][0].providerId, 'deepseek-asr')
})

test('auto retries the identical WAV locally, skips cloud for ten minutes, then probes once', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 })
  const { v, speechController, settings, provider, sent } = fixture()
  settings.sttProvider = 'auto'
  const calls = []
  speechController.transcribe = async req => {
    calls.push(req)
    if (req.providerId === 'deepseek-asr') throw Object.assign(new Error('Cloud recognition failed'), {
      code: 'speech/transcription-failed', details: { code: 'service-unavailable' },
    })
    return { text: 'local transcript' }
  }
  const submit = () => v.submitAudioBuffer(v.begin(), Buffer.from([0, 1]), 'pcm')
  await submit()
  assert.equal(v.snapshot().stt.providerId, 'sensevoice-local')
  assert.equal(v.snapshot().error, undefined)
  t.mock.timers.tick(599999); await submit()
  t.mock.timers.tick(1); await submit()
  assert.deepEqual(calls.map(r => r.providerId), ['deepseek-asr', 'sensevoice-local', 'sensevoice-local', 'deepseek-asr', 'sensevoice-local'])
  assert.equal(new Set(calls.map(r => r.audioBase64)).size, 1)
  assert.equal(sent.length, 3)
  provider.preparation.phase = 'unprepared'
  settings.sttProvider = 'deepseek-asr'
  await assert.rejects(submit(), /Cloud recognition/)
  assert.equal(calls.at(-1).providerId, 'deepseek-asr')
})

test('invalid audio, unavailable local model and Stop do not start a second transcription', async () => {
  for (const mode of ['validation', 'unavailable', 'stop']) {
    const { v, speechController, settings, provider, sent } = fixture()
    settings.sttProvider = 'auto'
    const calls = [], gate = Promise.withResolvers()
    speechController.transcribe = req => { calls.push(req); return gate.promise }
    if (mode === 'unavailable') provider.preparation.phase = 'unprepared'
    const utterance = v.submitAudioBuffer(v.begin(), Buffer.from('wave'))
    if (mode === 'stop') v.stop()
    gate.reject(new Error(mode === 'validation' ? 'invalid audio' : 'request failed: fetch failed ()'))
    if (mode === 'stop') { await utterance; assert.equal(v.snapshot().state, 'idle') }
    else await assert.rejects(utterance)
    assert.deepEqual(calls.map(r => r.providerId), ['deepseek-asr'])
    assert.equal(sent.length, 0)
  }
})

test('approval PTT is consumed before chat/review; displayed id, native capture and enabled setting are required', async () => {
  let current = { id: 'request-A', revision: 1 }
  const attempts = []
  const f = fixture({ snapshot: () => ({ ...current }), current: () => current, speak(binding, text) {
    attempts.push({ binding, text })
  } })
  f.settings.voiceApproval = true
  assert.throws(() => f.v.begin(), /悬浮/)
  assert.throws(() => f.v.begin('stale'), /悬浮/)
  f.settings.voiceApproval = false
  assert.throws(() => f.v.begin(current.id), /悬浮/)
  f.settings.voiceApproval = true
  const id = f.v.begin(current.id)
  await assert.rejects(f.v.submitAudioBuffer(id, Buffer.alloc(44), 'wav'), /native PTT/)
  const job = f.v.submitAudioBuffer(id, [0, 0], 'pcm')
  current = { id: 'request-B', revision: 2 }
  f.result.resolve({ text: '等等我看看再决定' }); await job
  assert.deepEqual(attempts, [{ binding: { id: 'request-A', revision: 1 }, text: '等等我看看再决定' }])
  assert.equal(f.sent.length, 0)
  assert.equal(f.v.snapshot().awaitingSend, false)
  assert.equal(f.v.snapshot().lastTranscript, undefined)
})

test('ordinary dictation never steers or approves across a permission appearing during ASR', async () => {
  let binding = { revision: 0 }
  const f = fixture({ snapshot: () => binding, speak: () => assert.fail('unbound decision') })
  const job = f.v.submitAudioBuffer(f.v.begin(), [0, 0], 'pcm')
  binding = { id: 'new', revision: 1 }
  f.result.resolve({ text: 'allow' }); await job
  assert.equal(f.sent.length, 0)
  assert.equal(f.v.snapshot().awaitingSend, false)
})

test('visible approvals override every hotkey intent, never paste or invoke the dictation LLM', async () => {
  for (const intent of ['auto', 'dictation', 'agent']) {
    const spoken = []
    const f = fixture({ snapshot: () => ({ id: 'card', revision: 1 }), speak: (_, text) => spoken.push(text) })
    Object.assign(f.settings, { voiceApproval: true, dictationPolish: true })
    f.sessions.current = () => undefined
    f.result.resolve({ text: '允许' })
    await f.v.submitAudioBuffer(f.v.begin('card', intent), [0, 0], 'pcm', { isEditableText: true }, assert.fail)
    assert.deepEqual(spoken, ['允许'])
    assert.equal(f.v.liveStatus().lastMode, 'approval')
    assert.deepEqual(f.sent, [])
  }
})

test('an intervening approval cancels dictation paste, and agent holds require a bound session', async () => {
  let revision = 0
  const f = fixture({ snapshot: () => ({ revision }) })
  f.sessions.current = () => undefined
  const start = () => f.v.begin(undefined, 'auto')
  const job = f.v.submitAudioBuffer(start(), [0, 0], 'pcm', { isEditableText: true }, assert.fail)
  revision++
  f.result.resolve({ text: 'allow' })
  await job
  const id = f.v.begin(undefined, 'auto')
  f.sessions.current = () => f.agent
  assert.throws(() => f.v.begin(undefined, 'agent'), /already active/)
  f.v.discard(id)
  assert.deepEqual(f.sent, [])
})

test('submitDirectiveAudio cancels silent holds when cancelEmptyDirective is true, or falls back when false', async () => {
  const f1 = fixture()
  f1.settings.cancelEmptyDirective = true
  const id1 = f1.v.begin(undefined, 'dictation')
  f1.result.resolve({ text: '   ' })
  await f1.v.submitDirectiveAudio(id1, Buffer.alloc(6400))
  assert.deepEqual(f1.emitted, [['voice-enhance/directive', { captureId: id1, text: '', cancelled: true }]])
  assert.equal(f1.v.liveStatus().state, 'idle')

  const f2 = fixture()
  f2.settings.cancelEmptyDirective = false
  const id2 = f2.v.begin(undefined, 'dictation')
  f2.result.resolve({ text: '   ' })
  await f2.v.submitDirectiveAudio(id2, Buffer.alloc(6400))
  assert.deepEqual(f2.emitted, [['voice-enhance/directive', { captureId: id2, text: '', cancelled: false }]])
  assert.equal(f2.v.liveStatus().state, 'dictating')
  f2.v.discard(id2)
})

test('truncated direct and keyword selection rewrites keep the original and report the specific error', async () => {
  for (const selectionDirect of [true, false]) {
    const { v, result, sent } = fixture()
    const live = { selectedText: '原文', selectionTruncated: true, isEditableText: true }
    const id = v.begin(undefined, 'dictation', live)
    result.resolve({ text: '翻译成中文' })
    await assert.rejects(v.submitAudioBuffer(id, [0, 0], 'pcm', undefined, assert.fail, undefined, { selectionDirect }),
      /选中文本过长，已跳过改写并保留原文/)
    assert.equal(v.liveStatus().state, 'error')
    assert.deepEqual(sent, [])
  }
})

test('read-only island cards have one capture-scoped terminal event on success, streaming failure and cancellation', async () => {
  for (const outcome of ['final', 'error', 'cancelled']) {
    const { ctx, v, result, emitted } = fixture()
    const partial = Promise.withResolvers(), resume = Promise.withResolvers()
    ctx.get = () => ({ prepareCall: () => ({ async *stream() {
      yield { type: 'text-delta', text: '正在处理' }
      partial.resolve()
      await resume.promise
      if (outcome === 'error') throw new Error('stream failed')
      yield { type: 'text-delta', text: '完成' }
    } }) })
    const live = { selectedText: '选中的内容', isEditableText: false }
    const id = v.begin(undefined, 'dictation')
    result.resolve({ text: '总结' })
    const pending = v.submitAudioBuffer(id, [0, 0], 'pcm', live, assert.fail, undefined, { selectionDirect: true })
    await partial.promise
    if (outcome === 'cancelled') v.discard(id)
    resume.resolve()
    if (outcome === 'error') await assert.rejects(pending, /划词处理失败/)
    else await pending
    const cards = emitted.filter(([name]) => name === 'voice-enhance/island-result').map(([, value]) => value)
    assert.deepEqual(cards[0], { captureId: id, status: 'streaming', title: '总结', text: '正在处理', streaming: true })
    assert.deepEqual(cards.filter(c => !c.streaming), [{
      captureId: id, status: outcome, title: '总结', text: outcome === 'final' ? '正在处理完成' : '', streaming: false,
    }])
  }
})
