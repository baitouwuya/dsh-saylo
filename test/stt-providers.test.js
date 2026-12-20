import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { makeFakeWorker } from './fixtures/audio-worker.js'
import { createSttProviders, QWEN_PROVIDER_ID, CUSTOM_PROVIDER_ID, buildContextPrompt } from '../lib/stt-providers.js'
import { defaults, validateSettings } from '../lib/settings.js'
import { createVoice } from '../lib/voice.js'

function mockWave(bytes = 6400) {
  const header = Buffer.alloc(44)
  header.write('RIFF'); header.writeUInt32LE(bytes + 36, 4)
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28)
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(bytes, 40)
  return Buffer.concat([header, Buffer.alloc(bytes)])
}

test('settings validate qwen3-asr-local, custom-openai-stt and customSttUrl', () => {
  const qwen = validateSettings({ sttProvider: 'qwen3-asr-local', qwenAsrModel: 'Qwen/Qwen3-ASR-0.6B' })
  assert.equal(qwen.sttProvider, 'qwen3-asr-local')
  assert.equal(qwen.qwenAsrModel, 'Qwen/Qwen3-ASR-0.6B')

  const custom = validateSettings({
    sttProvider: 'custom-openai-stt',
    customSttUrl: 'http://127.0.0.1:8000/v1/audio/transcriptions',
    customSttModel: 'whisper-large-v3-turbo',
    customSttApiKey: 'sk-test',
  })
  assert.equal(custom.customSttUrl, 'http://127.0.0.1:8000/v1/audio/transcriptions')

  assert.throws(() => validateSettings({ customSttUrl: 'ftp://invalid.local/stt' }), /customSttUrl/)
  assert.throws(() => validateSettings({ qwenAsrModel: '   ' }), /qwenAsrModel/)
})

test('custom-openai-stt sends multipart WAV with Authorization and context prompt', async () => {
  const calls = []
  const stt = createSttProviders({}, () => ({
    ...defaults,
    sttProvider: CUSTOM_PROVIDER_ID,
    customSttUrl: 'http://127.0.0.1:8000/v1/audio/transcriptions',
    customSttModel: 'qwen3-asr',
    customSttApiKey: 'secret-key',
  }), {
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers, body: Buffer.from(init.body).toString('utf8') })
      return { ok: true, status: 200, async text() { return JSON.stringify({ text: '关闭 Zed 弹窗' }) } }
    },
  })

  assert.equal(stt.readiness(CUSTOM_PROVIDER_ID).ready, true)
  const res = await stt.transcribe(CUSTOM_PROVIDER_ID, mockWave(), { context: 'Apps: Zed' })
  assert.equal(res.text, '关闭 Zed 弹窗')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:8000/v1/audio/transcriptions')
  assert.equal(calls[0].headers.authorization, 'Bearer secret-key')
  assert.match(calls[0].body, /name="model"\r\n\r\nqwen3-asr/)
  assert.match(calls[0].body, /name="prompt"\r\n\r\nApps: Zed/)
  assert.match(calls[0].body, /filename="recording\.wav"/)
})

test('qwen3-asr-local manages NDJSON worker lifecycle, passes context and registers with host speechToText', async () => {
  const registered = []
  const { sent, starts, spawnImpl } = makeFakeWorker(() => ({
    text: '打开 Zed 编辑器', audioSeconds: 0.2, inferenceSeconds: 0.15,
  }))
  let currentSettings = { customSttUrl: '' }
  const hostStt = {
    register(provider) {
      registered.push(provider)
      return () => {}
    },
  }
  const stt = createSttProviders(
    { get: k => (k === 'speechToText' ? hostStt : undefined) },
    () => currentSettings,
    { pythonPath: process.execPath, workerPath: import.meta.filename, spawnImpl, idleUnloadMs: 0 },
  )

  const unregister = stt.registerWithHost()
  assert.deepEqual(registered.map(p => p.info.id), [QWEN_PROVIDER_ID, CUSTOM_PROVIDER_ID])
  assert.equal(registered[0].preparation.snapshot().phase, 'ready')
  assert.equal(registered[1].preparation.snapshot().phase, 'unavailable')

  let notified = 0
  registered[1].preparation.subscribe(() => { notified++ })
  currentSettings = { ...currentSettings, customSttUrl: 'http://127.0.0.1:9000/v1/audio/transcriptions' }
  stt.notify()
  assert.equal(notified, 1)
  assert.equal(registered[1].preparation.snapshot().phase, 'ready')

  const res = await stt.transcribe(QWEN_PROVIDER_ID, mockWave(), { context: buildContextPrompt({ apps: ['Zed'], screenTerms: ['Markdown'] }) })
  assert.equal(res.text, '打开 Zed 编辑器')
  assert.equal(sent[0].cmd, 'transcribe')
  assert.equal(sent[0].model, defaults.qwenAsrModel)
  assert.equal(sent[0].context, 'UI: Markdown; Apps: Zed')

  await stt.dispose()
  await unregister()
  assert.equal(sent.at(-1).cmd, 'quit')
  assert.equal(starts[0].options.cwd, import.meta.dirname)
})

test('ASR context reserves the 240-character budget for personal and screen terms first', () => {
  for (const id of [QWEN_PROVIDER_ID, CUSTOM_PROVIDER_ID]) {
    const prompt = buildContextPrompt({
      apps: ['App'.repeat(100)], window: 'Window'.repeat(60),
      personalTerms: ['VoiceCapture', 'DeepSeek'], screenTerms: ['ScreenKit', 'DocumentId'],
    }, id)
    assert.equal(prompt.length, 240)
    assert.match(prompt, /Terms: VoiceCapture, DeepSeek; UI: ScreenKit, DocumentId/)
  }
})

test('Qwen partials expose stable text independently of the changing caption', async t => {
  const replies = [{ text: ' stable tail ', stableText: ' stable ' }, { text: ' another ' }]
  const { spawnImpl } = makeFakeWorker(({ cmd }) => cmd === 'stream_chunk' ? replies.shift() : {})
  const stt = createSttProviders({}, () => defaults, { pythonPath: process.execPath, spawnImpl })
  t.after(() => stt.dispose())
  const stream = stt.openStream(QWEN_PROVIDER_ID)
  const partials = []
  for (let i = 0; i < 2; i++) stream.feed(Buffer.alloc(2), (text, meta) => partials.push([text, meta]))
  await stream.finish()
  assert.deepEqual(partials, [['stable tail', { stableText: 'stable' }], ['another', { stableText: '' }]])
})

test('warmup, transcription and closing one stream cannot unload another idle live stream', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { sent, spawnImpl } = makeFakeWorker(() => ({}))
  const stt = createSttProviders({}, () => defaults, { pythonPath: process.execPath, spawnImpl, idleUnloadMs: 100 })
  t.after(() => stt.dispose())
  const abort = new AbortController()
  const first = stt.openStream(QWEN_PROVIDER_ID, { signal: abort.signal })
  const second = stt.openStream(QWEN_PROVIDER_ID)
  const unloads = () => sent.filter(m => m.cmd === 'unload').length
  await stt.prewarm()
  t.mock.timers.tick(100); await tick()
  assert.equal(unloads(), 0)
  await stt.transcribe(QWEN_PROVIDER_ID, mockWave())
  await second.finish()
  second.cancel()
  await tick()
  t.mock.timers.tick(100); await tick()
  assert.equal(unloads(), 0)
  abort.abort()
  first.cancel()
  await tick()
  t.mock.timers.tick(100); await tick()
  assert.equal(unloads(), 1)
})

test('a failed chunk cancels the worker stream and releases the idle unload guard', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { sent, spawnImpl } = makeFakeWorker(({ cmd }) => cmd === 'stream_chunk' ? { ok: false, error: 'decode failed' } : {})
  const stt = createSttProviders({}, () => defaults, { pythonPath: process.execPath, spawnImpl, idleUnloadMs: 100 })
  t.after(() => stt.dispose())
  const stream = stt.openStream(QWEN_PROVIDER_ID)
  stream.feed(Buffer.alloc(2))
  await assert.rejects(stream.finish(), /decode failed/)
  await tick()
  t.mock.timers.tick(100); await tick()
  assert.deepEqual(sent.map(m => m.cmd), ['stream_start', 'stream_chunk', 'stream_cancel', 'unload'])
})

test('createVoice routes qwen3-asr-local and custom-openai-stt with live context hotwords', async () => {
  const dispatched = [], calls = []
  const agent = { id: 's1', status: 'idle' }
  const ctx = {
    on() {}, get() {},
    speechController: {
      catalog: () => ({
        providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }],
        selection: { providerId: 'sensevoice-local' },
      }),
      async transcribe() { throw new Error('should not call host controller for custom providers') },
    },
  }
  const sttProviders = {
    has: id => id === QWEN_PROVIDER_ID || id === CUSTOM_PROVIDER_ID,
    readiness: id => ({ phase: 'ready', ready: true, providerId: id }),
    async transcribe(id, _wav, { context }) {
      calls.push({ id, context })
      return { text: id === QWEN_PROVIDER_ID ? '关闭 Zed 弹窗' : '打开 Markdown 预览' }
    },
  }
  const corrector = {
    contextFor: () => ({ apps: ['Zed'], window: 'untitled' }),
    async correct(_a, text) { return text },
    record() {},
  }
  const sessions = {
    current: () => agent,
    target: () => agent,
    async send(_a, text) { dispatched.push(text) },
    stop() {},
  }
  let currentProvider = QWEN_PROVIDER_ID
  const voice = createVoice(ctx, sessions, () => ({ ...defaults, sttProvider: currentProvider }), undefined, corrector, sttProviders)
  assert.equal(voice.snapshot().stt.providerId, QWEN_PROVIDER_ID)

  const id1 = voice.begin()
  await voice.submitAudioBuffer(id1, Buffer.alloc(6400), 'pcm')
  assert.deepEqual(dispatched, ['关闭 Zed 弹窗'])
  assert.equal(calls[0].id, QWEN_PROVIDER_ID)
  assert.match(calls[0].context, /Apps: Zed/)

  currentProvider = CUSTOM_PROVIDER_ID
  const id2 = voice.begin()
  await voice.submitAudioBuffer(id2, Buffer.alloc(6400), 'pcm')
  assert.equal(calls[1].id, CUSTOM_PROVIDER_ID)
  assert.equal(dispatched[1], '打开 Markdown 预览')

  const live = { appName: 'Mail', windowTitle: 'Draft', surroundingText: 'WidgetBridge', selectedText: 'documentId', screenLines: ['ScreenKit'] }
  for (currentProvider of [QWEN_PROVIDER_ID, CUSTOM_PROVIDER_ID]) {
    await voice.submitAudioBuffer(voice.begin(undefined, 'agent'), Buffer.alloc(6400), 'pcm', live)
    assert.match(calls.at(-1).context, /UI: documentId, WidgetBridge, ScreenKit; Apps: Mail, Zed; Window: Draft/)
    const pasted = []
    await voice.submitAudioBuffer(voice.begin(), Buffer.alloc(6400), 'pcm', live, text => pasted.push(text))
    assert.equal(pasted.length, 1)
    assert.equal(calls.at(-1).context, 'UI: documentId, WidgetBridge, ScreenKit; Apps: Mail; Window: Draft')
  }
})

test('qwen3-asr-local streams partial transcripts during speech and finishes via stream_finish before polishing', async () => {
  const partials = [], pasted = []
  const { sent, spawnImpl } = makeFakeWorker(({ cmd }) => {
    if (cmd === 'stream_chunk') return { text: '明天三点不对' }
    if (cmd === 'stream_finish') return { text: '明天三点不对四点开会', inferenceSeconds: 0.14 }
    return {}
  })
  const stt = createSttProviders({}, () => ({ ...defaults, sttProvider: QWEN_PROVIDER_ID }), {
    pythonPath: process.execPath, workerPath: import.meta.filename, spawnImpl, idleUnloadMs: 0,
  })
  const ctx = {
    on() {},
    emit(event, payload) { if (event === 'voice-enhance/partial') partials.push(payload) },
    get() {},
    speechController: { catalog: () => ({ providers: [], selection: {} }) },
  }
  const sessions = { current: () => undefined, target: () => undefined, async send() {}, stop() {} }
  const voice = createVoice(ctx, sessions, () => ({ ...defaults, inputMode: 'dictation', sttProvider: QWEN_PROVIDER_ID, dictationPolish: false }), undefined, undefined, stt)

  const id = voice.begin()
  const live = { appName: 'Feishu', pid: 42, isDshFrontmost: false, isEditableText: true }
  voice.pushChunk(id, Buffer.alloc(19200), live)
  await tick()
  assert.deepEqual(partials, [{ captureId: id, text: '明天三点不对' }])

  await voice.submitAudioBuffer(id, Buffer.alloc(24000), 'pcm', live, (text, pid) => pasted.push({ text, pid }), Buffer.alloc(4800))
  assert.deepEqual(sent.map(m => m.cmd), ['stream_start', 'stream_chunk', 'stream_finish'])
  assert.deepEqual(pasted, [{ text: '明天三点不对四点开会', pid: 42 }])
  await stt.dispose()
})
