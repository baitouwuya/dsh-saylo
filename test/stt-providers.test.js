import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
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
  const qwen = validateSettings({ sttProvider: 'qwen3-asr-local', qwenAsrModel: 'mlx-community/Qwen3-ASR-0.6B-bf16' })
  assert.equal(qwen.sttProvider, 'qwen3-asr-local')
  assert.equal(qwen.qwenAsrModel, 'mlx-community/Qwen3-ASR-0.6B-bf16')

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
  const sent = [], registered = [], spawnOpts = []
  const fakeSpawn = (_cmd, _args, opts) => {
    spawnOpts.push(opts)
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => { child.killed = true; child.emit('exit', 0, null) }
    queueMicrotask(() => child.stdout.write('{"type":"ready","pid":123}\n'))
    let buf = ''
    child.stdin.on('data', chunk => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, idx))
        buf = buf.slice(idx + 1)
        sent.push(msg)
        if (msg.cmd === 'transcribe') {
          child.stdout.write(JSON.stringify({ id: msg.id, ok: true, text: '打开 Zed 编辑器', audioSeconds: 0.2, inferenceSeconds: 0.15 }) + '\n')
        } else if (msg.cmd === 'quit') {
          child.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + '\n')
          child.emit('exit', 0, null)
        }
      }
    })
    return child
  }

  let currentSettings = { ...defaults, customSttUrl: '' }
  const hostStt = {
    register(provider) {
      registered.push(provider)
      return () => {}
    },
  }
  const stt = createSttProviders(
    { get: k => (k === 'speechToText' ? hostStt : undefined) },
    () => currentSettings,
    { pythonPath: process.execPath, workerPath: import.meta.filename, spawnImpl: fakeSpawn, idleUnloadMs: 0 },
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
  assert.equal(sent[0].model, 'mlx-community/Qwen3-ASR-1.7B-8bit')
  assert.equal(sent[0].context, 'Apps: Zed; UI: Markdown')

  await stt.dispose()
  await unregister()
  assert.equal(sent.at(-1).cmd, 'quit')
  assert.equal(spawnOpts[0].cwd, import.meta.dirname)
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
    assert.match(calls.at(-1).context, /Apps: Mail, Zed; Window: Draft; UI: documentId, WidgetBridge, ScreenKit/)
    const pasted = []
    await voice.submitAudioBuffer(voice.begin(), Buffer.alloc(6400), 'pcm', live, text => pasted.push(text))
    assert.equal(pasted.length, 1)
    assert.equal(calls.at(-1).context, 'Apps: Mail; Window: Draft; UI: documentId, WidgetBridge, ScreenKit')
  }
})

test('qwen3-asr-local streams partial transcripts during speech and finishes via stream_finish before polishing', async () => {
  const sent = [], partials = [], pasted = []
  const fakeSpawn = () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => { child.killed = true; child.emit('exit', 0, null) }
    queueMicrotask(() => child.stdout.write('{"type":"ready","pid":456}\n'))
    let buf = ''
    child.stdin.on('data', chunk => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, idx))
        buf = buf.slice(idx + 1)
        sent.push(msg)
        if (msg.cmd === 'stream_start') child.stdout.write(JSON.stringify({ id: msg.id, ok: true, streamId: msg.streamId }) + '\n')
        else if (msg.cmd === 'stream_chunk') child.stdout.write(JSON.stringify({ id: msg.id, ok: true, text: '明天三点不对' }) + '\n')
        else if (msg.cmd === 'stream_finish') child.stdout.write(JSON.stringify({ id: msg.id, ok: true, text: '明天三点不对四点开会', inferenceSeconds: 0.14 }) + '\n')
        else if (msg.cmd === 'quit') { child.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + '\n'); child.emit('exit', 0, null) }
      }
    })
    return child
  }
  const stt = createSttProviders({}, () => ({ ...defaults, sttProvider: QWEN_PROVIDER_ID }), {
    pythonPath: process.execPath, workerPath: import.meta.filename, spawnImpl: fakeSpawn, idleUnloadMs: 0,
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
  await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(partials, [{ captureId: id, text: '明天三点不对' }])

  await voice.submitAudioBuffer(id, Buffer.alloc(24000), 'pcm', live, (text, pid) => pasted.push({ text, pid }), Buffer.alloc(4800))
  assert.deepEqual(sent.map(m => m.cmd), ['stream_start', 'stream_chunk', 'stream_finish'])
  assert.deepEqual(pasted, [{ text: '明天三点不对四点开会', pid: 42 }])
  await stt.dispose()
})
