import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { createAsrCorrector } from '../lib/asr-correct.js'
import { createWorker } from '../lib/ndjson-worker.js'
import { makeFakeWorker } from './fixtures/audio-worker.js'
import { decision } from '../lib/approval-decision.js'
import { buildContextPrompt, QWEN_PROVIDER_ID, CUSTOM_PROVIDER_ID } from '../lib/stt-providers.js'
import { createVoice } from '../lib/voice.js'
import { defaults } from '../lib/settings.js'

function mockCtx(llm) {
  const listeners = new Map()
  const agents = new Map()
  return {
    agents,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    get(key) {
      if (key === 'llm') return llm
    },
  }
}

test('ASR corrector collects app, OCR terms and recent transcripts, picks off effort and fixes homophones', async () => {
  const seen = []
  const llm = {
    async isModelInCatalog(provider, model) { return provider === 'deepseek-official' && model === 'deepseek-flash' },
    async prepareCall(route, _signal, adjust) {
      const config = adjust({ ...route }, { reasoning: { efforts: [{ id: 'low' }, { id: 'off' }] } })
      seen.push({ route, config })
      return {
        config,
        async *stream(options) {
          seen.push({ payload: JSON.parse(options.messages[0].content[0].text), purpose: options.purpose })
          yield { type: 'text-delta', text: '把那个心形' }
          yield { type: 'text-delta', text: '改成蓝色' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const ctx = mockCtx(llm)
  const agent = {
    id: 's1',
    session: {
      seq: 12,
      async readEvents() {
        return [
          { type: 'session/title', data: { title: '无边记画画' } },
          { type: 'user/message', data: { content: [{ type: 'text', text: '打开Zed写点东西' }] } },
          { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已打开 Zed 并写入内容。' }] } } },
        ]
      },
    },
  }
  ctx.agents.set('s1', agent)
  const corrector = createAsrCorrector(ctx, () => ({ ...defaults, voiceCorrection: true }))
  ctx.emit('cua/operation-submit', { sessionId: 's1', target: { appId: 'dev.zed.Zed' } })
  ctx.emit('cua/operation-submit', { sessionId: 's1', target: { appId: 'com.apple.freeform', windowTitle: '画板 1' } })
  ctx.emit('tools/result', { agent, name: 'cua_ocr' }, { value: { items: [{ text: '蓝色' }, { text: '心形' }] } })
  corrector.record(agent, '画一个心形')

  const result = await corrector.correct(agent, '把 那 个 新 型 改 成 篮 色', new AbortController().signal)
  assert.equal(result, '把那个心形改成蓝色')
  assert.equal(seen[0].config.reasoningEffort, 'off')
  assert.equal(seen[1].purpose, 'asr-correction')
  assert.deepEqual(seen[1].payload, {
    raw: '把那个新型改成篮色',
    apps: ['Zed', '无边记 (Freeform)'],
    window: '画板 1',
    session: '无边记画画',
    recentUser: ['画一个心形', '打开Zed写点东西'],
    recentAssistant: ['已打开 Zed 并写入内容。'],
    screenTerms: ['蓝色', '心形'],
  })
})

test('ASR corrector falls back silently on timeout, hallucination or disabled setting', async () => {
  // Timeout fallback
  const slowLlm = {
    async isModelInCatalog() { return true },
    async prepareCall(route) {
      return {
        config: route,
        async *stream(options) {
          await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)))
        },
      }
    },
  }
  const slow = createAsrCorrector(mockCtx(slowLlm), () => ({ ...defaults, voiceCorrection: true }), { timeoutMs: 30 })
  assert.equal(await slow.correct({ id: 's1' }, '打开非书', new AbortController().signal), '打开非书')

  // Conversational / bloated output rejected
  const chattyLlm = {
    async isModelInCatalog() { return true },
    async prepareCall(route) {
      return {
        config: route,
        async *stream() {
          yield { type: 'text-delta', text: '好的，我马上帮你打开飞书并且查看最新消息。' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const chatty = createAsrCorrector(mockCtx(chattyLlm), () => ({ ...defaults, voiceCorrection: true }))
  assert.equal(await chatty.correct({ id: 's1' }, '打开非书', new AbortController().signal), '打开非书')

  // Disabled setting skips LLM
  let called = 0
  const unusedLlm = { async prepareCall() { called++; throw new Error('should not call') } }
  const off = createAsrCorrector(mockCtx(unusedLlm), () => ({ ...defaults, voiceCorrection: false }))
  assert.equal(await off.correct({ id: 's1' }, '打开非书', new AbortController().signal), '打开非书')
  assert.equal(called, 0)
})

test('ASR correction rejects multiline answers instead of taking the first line', async () => {
  let text
  const ctx = mockCtx({
    isModelInCatalog: () => true,
    prepareCall: () => ({ stream: () => [{ type: 'text-delta', text }, { type: 'finish', reason: { kind: 'stop' } }] }),
  })
  const corrector = createAsrCorrector(ctx, () => defaults)
  for (const separator of ['\n', '\r\n', '\r', '\u2028', '\u2029']) {
    text = `打开飞书${separator}说明`
    assert.equal(await corrector.correct({}, '打开非书'), '打开非书')
  }
  text = '  “打开飞书”\n'
  assert.equal(await corrector.correct({}, '打开非书'), '打开飞书')
})

test('one ASR deadline covers catalog, session and completion even if they ignore cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const stall of ['catalog', 'session', 'model']) {
    const catalog = Promise.withResolvers(), session = Promise.withResolvers()
    let modelSignal
    const ctx = mockCtx({
      isModelInCatalog: () => catalog.promise,
      prepareCall(_, signal) { modelSignal = signal; return new Promise(() => {}) },
    })
    const corrector = createAsrCorrector(ctx, () => defaults, { timeoutMs: 100 })
    const agent = { session: { readEvents: () => session.promise } }
    const result = corrector.correct(agent, '打开非书')
    t.mock.timers.tick(40)
    if (stall !== 'catalog') catalog.resolve(true)
    await tick()
    t.mock.timers.tick(40)
    if (stall === 'model') session.resolve([])
    await tick()
    if (stall === 'model') assert.equal(modelSignal.aborted, false)
    t.mock.timers.tick(20)
    assert.equal(await result, '打开非书')
    catalog.resolve(true)
    session.resolve([{ type: 'session/title', data: { title: 'too late' } }])
    await tick()
    assert.equal(modelSignal?.aborted, stall === 'model' ? true : undefined)
    assert.deepEqual(corrector.contextFor(agent), {})
  }
})

test('external ASR cancellation propagates during route lookup without a cooldown', async () => {
  let attempts = 0
  const ctx = mockCtx({
    isModelInCatalog: () => ++attempts === 1 ? new Promise(() => {}) : true,
    prepareCall: () => ({ stream: () => [{ type: 'text-delta', text: '打开飞书' }] }),
  })
  const corrector = createAsrCorrector(ctx, () => defaults)
  const controller = new AbortController()
  const result = corrector.correct({}, '打开非书', controller.signal)
  controller.abort(new Error('discarded'))
  await assert.rejects(result, /discarded/)
  assert.equal(await corrector.correct({}, '打开非书'), '打开飞书')
})

test('ASR corrector circuit-breaks after operational error and skips LLM during cooldown', async () => {
  let calls = 0
  const failingLlm = {
    async isModelInCatalog() { return true },
    async prepareCall() { calls++; throw new Error('network down') },
  }
  const corrector = createAsrCorrector(mockCtx(failingLlm), () => ({ ...defaults, voiceCorrection: true }), { cooldownMs: 60000 })
  assert.equal(await corrector.correct({ id: 's1' }, '打开非书', new AbortController().signal), '打开非书')
  assert.equal(await corrector.correct({ id: 's1' }, '关闭计算器', new AbortController().signal), '关闭计算器')
  assert.equal(calls, 1)
})

test('approval decision supports conservative Chinese ASR homophones with strict negation precedence', () => {
  assert.equal(decision('允需'), 'allow')
  assert.equal(decision('运许'), 'allow')
  assert.equal(decision('同义'), 'allow')
  assert.equal(decision('始终运许'), 'allow_persistent')
  assert.equal(decision('本次绘画允许'), 'session')
  assert.equal(decision('具绝'), 'deny')
  assert.equal(decision('不允需'), 'deny')
  assert.equal(decision('不要运许'), 'deny')
  assert.equal(decision('为什么允需？'), undefined)
  assert.equal(decision('我想问下能不能运许这个'), undefined)
})

test('voice pipeline corrects normal dictation but never runs LLM correction on approval holds', async () => {
  const sent = [], spoken = []
  let correctCalls = 0
  const agent = { id: 's1', status: 'idle' }
  const ctx = {
    on() {},
    speechController: {
      catalog: () => ({ providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }], selection: { providerId: 'sensevoice-local' } }),
      async transcribe() { return { text: spoken.length === 0 ? '允需' : '打开非书' } },
    },
  }
  let pending = { id: 'req-1', revision: 1, waiting: false }
  const approvals = {
    snapshot: () => pending,
    forSidebar: () => pending.id ? pending : null,
    async speak(_b, text) { spoken.push(text) },
  }
  const sessions = {
    current: () => agent,
    target: () => agent,
    async send(_a, text) { sent.push(text) },
    stop() {},
  }
  const corrector = {
    async correct(_a, raw) { correctCalls++; return raw.replace('非书', '飞书') },
    record() {},
  }
  const voice = createVoice(ctx, sessions, () => ({ ...defaults, sttProvider: 'sensevoice-local' }), approvals, corrector)

  // 1. Approval hold: NEVER calls LLM corrector
  const id1 = voice.begin('req-1')
  await voice.submitAudioBuffer(id1, Buffer.alloc(6400), 'pcm')
  assert.deepEqual(spoken, ['允需'])
  assert.equal(correctCalls, 0)

  // 2. Normal dictation after approval clears: uses corrector
  pending = { id: undefined, revision: 2, waiting: false }
  const id2 = voice.begin()
  await voice.submitAudioBuffer(id2, Buffer.alloc(6400), 'pcm')
  assert.equal(correctCalls, 1)
  assert.deepEqual(sent, ['打开飞书'])
})

test('ASR corrector expires stale apps after TTL and drops explicitly quit apps', () => {
  let clock = 10_000
  const ctx = mockCtx(undefined)
  const agent = { id: 's1' }
  ctx.agents.set('s1', agent)
  const corrector = createAsrCorrector(ctx, () => ({ ...defaults, voiceCorrection: true }), {
    appTtlMs: 180_000,
    now: () => clock,
  })
  ctx.emit('cua/operation-submit', { sessionId: 's1', method: 'activate', target: { appId: 'dev.zed.Zed' } })
  assert.deepEqual(corrector.contextFor(agent).apps, ['Zed'])

  // Quit drops the closed app immediately.
  ctx.emit('cua/operation-submit', { sessionId: 's1', method: 'quitApp', target: { appId: 'dev.zed.Zed' } })
  assert.equal(corrector.contextFor(agent).apps, undefined)

  // TTL drops apps untouched for > 3 minutes while preserving recent ones.
  ctx.emit('cua/operation-submit', { sessionId: 's1', method: 'activate', target: { appId: 'dev.zed.Zed' } })
  clock += 200_000
  ctx.emit('cua/operation-submit', { sessionId: 's1', method: 'activate', target: { appId: 'com.google.Chrome' } })
  assert.deepEqual(corrector.contextFor(agent).apps, ['Chrome'])
})

test('coding session events feed local hotwords and correction without CUA or cross-session leakage', async () => {
  let payload
  const ctx = mockCtx({
    isModelInCatalog: () => true,
    prepareCall: async () => ({ config: {}, async *stream(options) {
      payload = JSON.parse(options.messages[0].content[0].text)
      yield { type: 'text-delta', text: 'Run Vitest' }
    } }),
  })
  const agent = { id: 'dev' }, other = { id: 'chat' }
  for (const a of [agent, other]) ctx.agents.set(a.id, a)
  const corrector = createAsrCorrector(ctx, () => defaults)
  ctx.emit('session/event', agent, { type: 'session/title', data: { title: 'Vite migration' } })
  ctx.emit('session/event', agent, { type: 'user/message', data: { content: 'Use Vitest' } })
  ctx.emit('session/event', agent, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Check pnpm' }] } } })
  ctx.emit('session/event', other, { type: 'user/message', data: { content: 'Unrelated' } })
  const context = corrector.contextFor(agent)
  assert.equal(buildContextPrompt(context, QWEN_PROVIDER_ID), 'Session: Vite migration')
  assert.equal(buildContextPrompt(context, CUSTOM_PROVIDER_ID), '')
  assert.equal(await corrector.correct(agent, 'Run V test'), 'Run Vitest')
  assert.deepEqual(payload, { raw: 'Run V test', ...context })
  ctx.emit('tools/result', { agent, name: 'cua_run_plan' }, { value: { ocr: [{ text: 'Rebuild' }] } })
  assert.match(buildContextPrompt(corrector.contextFor(agent), QWEN_PROVIDER_ID), /UI: Rebuild/)
})

function asrWorker(handler, { ready, exitDelayMs } = {}) {
  const fake = makeFakeWorker(handler, ready, { exitDelayMs })
  const worker = createWorker({}, { name: 'ASR', command: 'asr', available: () => true, spawnImpl: fake.spawnImpl })
  return { worker, ...fake }
}

test('worker timeout rejects immediately but new requests and streams wait for physical exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { worker, starts, sent } = asrWorker(msg => msg.cmd === 'hang' ? new Promise(() => {}) : {}, { exitDelayMs: 50 })
  const oldStream = worker.openStream({})
  const timedOut = assert.rejects(worker.send('hang', {}, 10), /hang timed out/)
  await tick()
  t.mock.timers.tick(10)
  await timedOut
  assert.equal(starts[0].child.killed, true)
  assert.equal(worker.running, true)
  assert.equal(worker.idle, false)
  const next = worker.send('ping')
  const stream = worker.openStream({})
  const finish = stream.finish(Buffer.from([1]))
  const controller = new AbortController()
  const cancelled = worker.send('cancelled', {}, 10, controller.signal)
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  t.mock.timers.tick(49)
  await tick()
  assert.equal(starts.length, 1)
  t.mock.timers.tick(1)
  await Promise.all([next, finish])
  assert.equal(starts.length, 2)
  await assert.rejects(oldStream.finish(), /timed out/)
  assert.deepEqual(sent.map(msg => msg.cmd), ['stream_start', 'hang', 'ping', 'stream_start', 'stream_finish'])
  assert.equal(sent.at(-1).streamId, stream.id)
  let disposals = 0
  const done = Promise.all([worker.dispose(), worker.dispose()].map(p => p.then(() => disposals++)))
  t.mock.timers.tick(49)
  await tick()
  assert.equal(disposals, 0)
  t.mock.timers.tick(1)
  await done
  assert.equal(worker.running, false)
})

test('retirement escalates SIGTERM to SIGKILL and dispose waits for the child', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { worker, starts } = asrWorker(() => ({}), { exitDelayMs: 5000 })
  await worker.send('ping')
  const { child } = starts[0]
  const kill = t.mock.method(child, 'kill')
  child.stdout.write('{broken\n')
  const done = worker.dispose()
  t.mock.timers.tick(999)
  assert.equal(worker.running, true)
  assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), ['SIGTERM'])
  t.mock.timers.tick(1)
  await done
  assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), ['SIGTERM', 'SIGKILL'])
  assert.equal(worker.running, false)
})

test('a startup error waits for close even when there is no exit event', async t => {
  const { worker, starts } = asrWorker(() => ({}), { ready: new Promise(() => {}) })
  const boot = worker.send('ping')
  const { child } = starts[0]
  t.mock.method(child, 'kill', () => false)
  child.emit('error', new Error('spawn failed'))
  await assert.rejects(boot, /spawn failed/)
  let disposed = false
  const done = worker.dispose().then(() => { disposed = true })
  await tick()
  assert.equal(disposed, false)
  child.emit('close', 1, null)
  await done
  assert.equal(worker.running, false)
})

test('worker rejects overlong fragmented NDJSON before a newline and decodes split UTF-8 frames', async () => {
  const { worker, starts, sent } = asrWorker(() => new Promise(() => {}))
  const first = worker.send('first')
  const second = worker.send('second')
  await tick()
  const { stdout } = starts[0].child
  const reply = Buffer.from(`\r\n${JSON.stringify({ id: sent[0].id, ok: true, text: '你好' })}\r\n`)
  const split = reply.indexOf('你') + 1
  stdout.write(reply.subarray(0, split))
  stdout.write(reply.subarray(split))
  assert.equal((await first).text, '你好')
  const block = Buffer.alloc(1024 * 1024, 65)
  for (let i = 0; i < 17; i++) stdout.write(block)
  await assert.rejects(second, /frame too large/)
  assert.equal(worker.running, false)
  await worker.dispose()
})

test('stdin backpressure gates concurrent writes and closing the pipe rejects pending requests', async () => {
  const { worker, starts, sent } = asrWorker(() => ({}))
  await worker.send('ping')
  const { stdin } = starts[0].child
  stdin.pause()
  const large = worker.send('large', { data: 'x'.repeat(2 * stdin.writableHighWaterMark) })
  await tick()
  assert.equal(stdin.writableNeedDrain, true)
  const buffered = stdin.writableLength
  const next = worker.send('next')
  await tick()
  assert.equal(stdin.writableLength, buffered)
  stdin.resume()
  await Promise.all([large, next])
  assert.deepEqual(sent.map(msg => msg.cmd), ['ping', 'large', 'next'])
  stdin.pause()
  const pending = worker.send('pending')
  await tick()
  stdin.destroy()
  await assert.rejects(pending, /stdin closed/)
  assert.equal(worker.running, false)
  await worker.dispose()
})

test('finish merges only unsent ASR previews, preserving byte order and the in-flight consumer', async () => {
  const reply = Promise.withResolvers(), consumed = Promise.withResolvers()
  const { worker, sent } = asrWorker(msg => msg.cmd === 'stream_chunk' ? reply.promise : {})
  const stream = worker.openStream({})
  const pcm = [Buffer.from([1, 2]), Buffer.from([3, 4, 5, 6]), Buffer.from([7, 8]), Buffer.from([9, 10])]
  const feeds = [stream.feed(pcm[0], () => consumed.promise)]
  await tick()
  feeds.push(stream.feed(pcm[1], assert.fail), stream.feed(pcm[2], assert.fail))
  const finish = stream.finish(pcm[3])
  assert.equal(stream.feed(Buffer.from([11]), assert.fail), undefined)
  reply.resolve({ text: 'partial' })
  await tick()
  assert.deepEqual(sent.map(msg => msg.cmd), ['stream_start', 'stream_chunk'])
  consumed.resolve()
  await Promise.all([...feeds, finish])
  assert.deepEqual(sent.map(msg => msg.cmd), ['stream_start', 'stream_chunk', 'stream_finish'])
  assert.deepEqual(Buffer.concat(sent.slice(1).map(msg => Buffer.from(msg.pcmBase64, 'base64'))), Buffer.concat(pcm))
  assert.deepEqual(Buffer.from(sent.at(-1).pcmBase64, 'base64'), Buffer.concat(pcm.slice(1)))
  await worker.dispose()
})

test('a cold ASR backlog includes the unsent head and cannot absorb another stream', async () => {
  const cold = Promise.withResolvers()
  const { worker, sent } = asrWorker(() => ({}), { ready: cold.promise })
  const first = worker.openStream({}), other = worker.openStream({})
  for (const n of [1, 2, 3]) first.feed(Buffer.from([n, 0]), assert.fail)
  other.feed(Buffer.from([5, 0]), () => {})
  const done = Promise.all([first.finish(Buffer.from([4, 0])), other.finish()])
  cold.resolve()
  await done
  const messages = sent.filter(msg => msg.streamId === first.id)
  assert.deepEqual(messages.map(msg => msg.cmd), ['stream_start', 'stream_finish'])
  assert.deepEqual(Buffer.from(messages[1].pcmBase64, 'base64'), Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]))
  assert.deepEqual(sent.filter(msg => msg.streamId === other.id).map(msg => msg.cmd), ['stream_start', 'stream_chunk', 'stream_finish'])
  await worker.dispose()
})

test('a preview waiting on stdin drain still belongs to the final PCM payload', async () => {
  const { worker, starts, sent } = asrWorker(() => ({}))
  const stream = worker.openStream({})
  await tick()
  const { stdin } = starts[0].child
  stdin.pause()
  const large = worker.send('large', { data: 'x'.repeat(2 * stdin.writableHighWaterMark) })
  stream.feed(Buffer.from([1, 0]), assert.fail)
  await tick()
  assert.equal(stdin.writableNeedDrain, true)
  stream.feed(Buffer.from([2, 0]), assert.fail)
  const finish = stream.finish()
  stdin.resume()
  await Promise.all([large, finish])
  assert.deepEqual(sent.map(msg => msg.cmd), ['stream_start', 'large', 'stream_finish'])
  assert.deepEqual(Buffer.from(sent.at(-1).pcmBase64, 'base64'), Buffer.from([1, 0, 2, 0]))
  await worker.dispose()
})
