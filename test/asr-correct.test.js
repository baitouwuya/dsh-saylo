import test from 'node:test'
import assert from 'node:assert/strict'
import { createAsrCorrector } from '../lib/asr-correct.js'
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
  assert.equal(buildContextPrompt(context, QWEN_PROVIDER_ID), 'Session: Vite migration; User: Use Vitest; Assistant: Check pnpm')
  assert.equal(buildContextPrompt(context, CUSTOM_PROVIDER_ID), '')
  assert.equal(await corrector.correct(agent, 'Run V test'), 'Run Vitest')
  assert.deepEqual(payload, { raw: 'Run V test', ...context })
  ctx.emit('tools/result', { agent, name: 'cua_run_plan' }, { value: { ocr: [{ text: 'Rebuild' }] } })
  assert.match(buildContextPrompt(corrector.contextFor(agent), QWEN_PROVIDER_ID), /UI: Rebuild/)
})
