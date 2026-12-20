import test from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { apply } from '../lib/service.js'
import { apply as installSettings, defaults, defaultSettingsForPlatform, validateSettings } from '../lib/settings.js'

function host(transcript = 'test') {
  const services = {}, effects = [], prompts = [], listeners = {}, agents = new Map(), emitted = []
  const entry = { options: { id: 'voice-enhance-settings', config: { sttProvider: 'auto' } } }
  const agent = { id: 'A', ctx: {}, status: 'idle', inbox: { nextStep: [], nextTurn: [] },
    session: { seq: 0, readEvents: async () => [] } }
  const ctx = {
    emit(...args) { emitted.push(args) },
    provide(k, v) { services[k] = v }, get: k => services[k], on(k, fn) { listeners[k] = fn },
    effect(fn) { effects.push(fn()) }, agents,
    configEditor: { entries: () => [entry], async edit(row, change) {
      assert.equal(row, entry); row.options.config = change(row.options.config); installSettings(ctx, row.options.config)
    } },
    sessionController: {
      async prompt(req) { prompts.push(req); agent.status = 'running' },
      cancel() { agent.status = 'idle' },
    },
    speechController: {
      catalog: () => ({ providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }], maxAudioBytes: 64 }),
      transcribe: async () => ({ text: transcript }),
    },
    webServer: { register(route) { services.route = route; return () => { delete services.route } } },
  }
  agents.set(agent.id, agent)
  installSettings(ctx, { sttProvider: 'auto' })
  apply(ctx)
  async function request(data, opts = {}) {
    const req = Readable.from([Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data ?? {}))])
    req.method = opts.method ?? (data ? 'POST' : 'GET')
    req.socket = { remoteAddress: opts.address ?? '::1' }
    req.headers = { host: 'localhost:123', 'content-type': 'application/json', ...opts.headers }
    const res = { writeHead(code) { this.code = code }, end(body) { this.data = JSON.parse(body) } }
    await services.route.handler(req, res, { principal: { kind: opts.role ?? 'owner' } })
    return res
  }
  return { request, services, agent, prompts, entry, emitted, dispose: () => effects.reverse().forEach(fn => fn()) }
}

test('settings reject invalid types, unknown providers and unknown fields before persistence', () => {
  assert.deepEqual(validateSettings({}), defaults)
  assert.equal(validateSettings({ pttHotkey: 'off' }).pttHotkey, 'off')
  for (const patch of [{ voiceApproval: 1 }, { enabled: 1 }, { micWarmMode: 'sometimes' }, { sttProvider: 'invalid-asr' }, { floatingWidget: 1 },
    { pttHotkey: 'x' }, { other: 1 }]) assert.throws(() => validateSettings(patch), TypeError)
})

test('exact owner-only poll/control route permits desktop forwarding and same origin, refuses foreign requests', async () => {
  const { request, services } = host()
  assert.equal(services.route.kind, 'exact'); assert.equal(services.route.auth, 'required')
  assert.equal((await request()).data.settings.enabled, true)
  assert.equal((await request({ action: 'pin', sessionId: 'A' }, { headers: { origin: 'http://localhost:123' } })).code, 200)
  for (const opts of [{ role: 'guest' }, { address: '192.168.0.1' }, { headers: { origin: 'https://foreign.example' } }]) {
    assert.equal((await request({ action: 'stop' }, opts)).code, 403)
  }
  assert.equal((await request({}, { method: 'DELETE' })).code, 405)
  assert.equal((await request({}, { headers: { 'content-type': 'text/plain' } })).code, 415)
  assert.equal((await request({ action: 'x' })).code, 400)
  assert.equal((await request(Buffer.from('{'))).code, 400)
  assert.equal((await request(Buffer.alloc(65), { headers: { 'content-type': 'audio/wav' } })).code, 413)
})

test('WAV upload, native PCM and Stop use the same coordinator; disabling invalidates capture', async t => {
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn', () => assert.fail('Unexpected audio subprocess'))
  const { request, services, prompts, emitted, dispose } = host()
  const c = services.voiceEnhance
  await request({ action: 'pin', sessionId: 'A' })
  assert.equal((await request()).data.sessionId, 'A')
  const { captureId } = (await request({ action: 'listen' })).data
  await request(Buffer.from('wav'), { headers: { 'content-type': 'audio/wav', 'x-voice-enhance-capture': captureId } })
  assert.equal(prompts[0].mode, 'queue')
  const id = c.setHelperState('listening')
  c.setHelperState('idle', captureId)
  await c.submitAudioBuffer(id, Buffer.alloc(2), 'pcm')
  assert.equal(prompts[1].mode, 'steer')
  await request({ action: 'stop' })
  const status = await c.getStatus()
  assert.equal(status.state, 'idle')
  const late = c.setHelperState('listening')
  await request({ action: 'settings', settings: { enabled: false } })
  await c.submitAudioBuffer(late, Buffer.alloc(2), 'pcm')
  assert.equal(prompts.length, 2)
  const updates = emitted.filter(([name]) => name === 'voice-enhance/status').map(([, status]) => status)
  assert.deepEqual(updates.map(s => s.state), ['listening', 'transcribing', 'executing', 'listening',
    'transcribing', 'steering', 'idle', 'listening', 'idle'])
  assert.equal(updates[2].lastTranscript, 'test')
  const controls = emitted.filter(([name]) => name !== 'voice-enhance/status')
  assert.deepEqual(controls.map(e => e[0]), ['voice-enhance/ready', 'voice-enhance/before-steer', 'voice-enhance/stop', 'voice-enhance/settings'])
  assert.equal(controls[3][1].enabled, false)
  assert.equal(spawn.mock.callCount(), 0)
  assert.equal((await request({ action: 'listen' })).code, 409)
  dispose(); assert.equal(services.route, undefined)
})

test('settings edits preserve pin; widget focus reveals that session, without creating one', async () => {
  const { request, services, entry, dispose } = host()
  const opened = []
  const unsubscribe = services.voiceEnhance.onFocus(id => opened.push(id))
  await request({ action: 'pin', sessionId: 'A' })
  await request({ action: 'pin', sessionId: null })
  const settings = { voiceApproval: false, micWarmMode: 'off' }
  assert.equal((await request({ action: 'settings', settings })).code, 200)
  assert.equal(entry.options.config.micWarmMode, 'off')
  assert.equal(entry.options.config.voiceApproval, false)
  assert.equal((await request()).data.sessionId, 'A')
  services.voiceEnhance.focusSession()
  unsubscribe(); services.voiceEnhance.focusSession()
  assert.deepEqual(opened, ['A'])
  dispose()
})

test('the owner focus stream opens only the pinned session and detaches on close', async () => {
  const { services, dispose } = host()
  const frames = [], res = new EventEmitter()
  res.writeHead = (code, headers) => { assert.equal(code, 200); assert.equal(headers['content-type'], 'text/event-stream') }
  res.flushHeaders = () => {}
  res.write = data => frames.push(data)
  await services.route.handler({ method: 'GET', headers: { accept: 'text/event-stream' }, socket: { remoteAddress: '::1' } },
    res, { principal: { kind: 'owner' } })
  services.voiceEnhance.focusSession()
  services.voiceEnhance.pin('A')
  services.voiceEnhance.focusSession()
  res.emit('close')
  services.voiceEnhance.focusSession()
  assert.deepEqual(frames, ['data: "A"\n\n'])
  dispose()
})

test('emergency Stop prevents a reviewed transcript from being queued after a pending plan drains', async () => {
  const { services, request, prompts, agent, dispose } = host()
  const service = services.voiceEnhance
  service.pin('A')
  await service.configure({ autoSendVoice: false })
  await service.submitAudioBuffer(service.beginWidgetCapture(), Buffer.alloc(2), 'pcm')
  agent.status = 'running'
  const gate = Promise.withResolvers()
  services.cuaPlans = { stop: () => gate.promise }
  const sending = service.sendReview()
  const stopped = service.triggerStop()
  gate.resolve()
  await assert.rejects(sending, /abort/i)
  await stopped
  assert.deepEqual(prompts, [])
  assert.equal((await request()).data.state, 'idle')
  dispose()
})

test('voice IME settings validate bindings, privacy fields and gracefully ignore legacy routing keys', () => {
  assert.deepEqual(validateSettings({}), {
    ...defaults, pttHotkey: 'f5', triggerMode: 'toggle', holdDirective: true, cancelEmptyDirective: true, historyHotkey: 'double_f5',
    screenContext: true, dictationPolish: true, selectionRewrite: true,
  })
  // Legacy keys from older cordis.patch.yml files are silently ignored on upgrade.
  assert.deepEqual(validateSettings({ inputMode: 'dictation', secondaryHotkey: 'off', secondaryAction: 'agent' }), defaults)
  assert.equal(defaultSettingsForPlatform('darwin').pttHotkey, 'f5')
  assert.equal(defaultSettingsForPlatform('darwin').historyHotkey, 'double_f5')
  assert.equal(defaultSettingsForPlatform('darwin').sttProvider, 'qwen3-asr-local')
  assert.equal(defaultSettingsForPlatform('darwin').qwenAsrModel, 'mlx-community/Qwen3-ASR-1.7B-8bit')
  assert.equal(defaultSettingsForPlatform('linux').pttHotkey, 'right_control')
  assert.equal(defaultSettingsForPlatform('linux').historyHotkey, 'double_right_control')
  assert.equal(defaultSettingsForPlatform('linux').sttProvider, 'qwen3-asr-local')
  assert.equal(defaultSettingsForPlatform('linux').qwenAsrModel, 'Qwen/Qwen3-ASR-1.7B')
  assert.equal(defaultSettingsForPlatform('win32').pttHotkey, 'right_control')
  assert.equal(validateSettings({}, 'linux').pttHotkey, 'right_control')
  assert.equal(validateSettings({ pttHotkey: 'right_option' }, 'linux').pttHotkey, 'right_option')
  // Custom recorded hotkeys (single modifier, function/special key, chord, and double-tap history)
  for (const good of ['custom:F8', 'custom:ShiftRight', 'custom:CapsLock', 'custom:Insert', 'custom:Ctrl+Shift+Space', 'custom:Alt+KeyK']) {
    assert.equal(validateSettings({ pttHotkey: good }).pttHotkey, good)
  }
  for (const goodHist of ['custom:F9', 'custom:Alt+KeyH', 'double:custom:ShiftRight', 'double:custom:F8']) {
    assert.equal(validateSettings({ historyHotkey: goodHist }).historyHotkey, goodHist)
  }
  for (const bad of ['custom:', 'custom:KeyA', 'custom:Escape', 'custom:Alt+Ctrl+KeyA', 'double:custom:Ctrl+KeyA']) {
    assert.throws(() => validateSettings({ pttHotkey: bad }), TypeError)
  }
  assert.throws(() => validateSettings({ historyHotkey: 'double:custom:Ctrl+KeyK' }), TypeError)
  for (const patch of [{ historyHotkey: 'x' }, { holdDirective: 'yes' },
    { screenContext: 1 }, { dictationPolish: null }, { selectionRewrite: 'false' }]) {
    assert.throws(() => validateSettings(patch), TypeError)
  }
})

test('intent routing cleanly separates default global dictation from explicit agent invocations', async () => {
  for (const pinned of [false, true]) {
    for (const intent of ['auto', 'agent', 'dictation']) {
      const { services, prompts, dispose } = host()
      const c = services.voiceEnhance, pasted = []
      if (pinned) c.pin('A')
      const mode = intent === 'agent' ? 'agent' : 'dictation'
      const submit = async () => c.submitAudioBuffer(c.beginWidgetCapture(undefined, intent), Buffer.alloc(2), 'pcm',
        { appName: 'Notes', pid: 432, isEditableText: true }, (...args) => pasted.push(args))
      if (!pinned && mode === 'agent') await assert.rejects(submit(), /live session/)
      else {
        await submit()
        const status = await c.getStatus()
        assert.equal(status.lastMode, mode)
        assert.equal(status.lastTranscript, 'test')
        assert.equal(status.lastTargetApp, mode === 'agent' ? 'DeepSeek Harness' : 'Notes')
        assert.equal(status.state, mode === 'agent' ? 'executing' : 'pasted')
      }
      assert.equal(prompts.length, Number(pinned && mode === 'agent'))
      assert.deepEqual(pasted, mode === 'dictation' ? [['test', 432]] : [])
      dispose()
    }
  }
})

test('dictation publishes polish and transient pasted states; errors keep the transcript without sending to chat', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { services, emitted, prompts, dispose } = host()
  const c = services.voiceEnhance
  const submit = paste => c.submitAudioBuffer(c.beginWidgetCapture(undefined, 'dictation'), Buffer.alloc(2), 'pcm', { appName: 'Slack' }, paste)
  await submit(() => {})
  assert.deepEqual(emitted.filter(([k]) => k === 'voice-enhance/status').map(([, s]) => s.state),
    ['dictating', 'transcribing', 'polishing', 'pasted'])
  t.mock.timers.tick(1199); assert.equal(c.liveStatus().state, 'pasted')
  t.mock.timers.tick(1); assert.equal(c.liveStatus().state, 'idle')
  await assert.rejects(submit(() => { throw new Error('Paste target changed') }), /target changed/)
  assert.equal(c.liveStatus().state, 'error')
  assert.equal(c.liveStatus().lastTranscript, 'test')
  assert.deepEqual(prompts, [])
  dispose()
})

test('rewrite is sessionless and records the transformed result; Stop during polishing prevents delivery', async () => {
  const { services, prompts, dispose } = host('翻译成中文')
  const c = services.voiceEnhance, pasted = []
  const context = { appName: 'Mail', pid: 24, selectedText: 'Hello, world!' }
  services.llm = { async prepareCall(route) {
    return { config: route, async *stream(options) {
      const payload = JSON.parse(options.messages[0].content[0].text)
      assert.equal(payload.selectedText, context.selectedText)
      yield { type: 'text-delta', text: '你好，世界！' }
    } }
  } }
  const start = () => c.submitAudioBuffer(c.beginWidgetCapture(), Buffer.alloc(2), 'pcm', context, text => pasted.push(text))
  await c.configure({ inputMode: 'dictation', dictationPolish: false })
  await start()
  assert.deepEqual(pasted, ['你好，世界！'])
  assert.equal((await c.getStatus()).lastMode, 'rewrite')
  assert.equal((await c.getStatus()).lastTranscript, '你好，世界！')
  assert.throws(() => c.setHelperState('listening'), /live session/)
  const started = Promise.withResolvers()
  services.llm.prepareCall = () => { started.resolve(); return new Promise(() => {}) }
  await c.configure({ dictationPolish: true })
  const pending = start()
  await started.promise
  await c.triggerStop()
  await pending
  assert.deepEqual(pasted, ['你好，世界！'])
  assert.deepEqual(prompts, [])
  dispose()
})

test('voiceEnhance exposes generic registerHotkey API with validation and clean unregister', async () => {
  const { services, emitted, dispose } = host()
  const c = services.voiceEnhance
  assert.deepEqual(c.registeredHotkeys(), [])
  const off = c.registerHotkey({ id: 'ext-plugin', label: 'External', hotkey: 'right_option', triggerMode: 'hold', action: 'agent' })
  assert.deepEqual(c.registeredHotkeys(), [{ id: 'ext-plugin', label: 'External', hotkey: 'right_option', triggerMode: 'hold', action: 'agent' }])
  assert.equal((await c.getStatus()).externalHotkeys.length, 1)
  assert.throws(() => c.registerHotkey({ id: '', hotkey: 'f5' }), TypeError)
  assert.throws(() => c.registerHotkey({ id: 'x', hotkey: 'cmd+z' }), TypeError)
  off()
  assert.deepEqual(c.registeredHotkeys(), [])
  assert.ok(emitted.some(([ev]) => ev === 'voice-enhance/hotkeys'))
  dispose()
})

test('replaceDshStt registers voice-enhance-stt, switches DSH default STT, restores on off and lists LLM models', async () => {
  const { services, dispose } = host()
  const registered = [], configured = []
  let activePref = 'sensevoice-local'
  services.speechToText = {
    register(provider) { registered.push(provider); return () => {} },
    async configure(patch) { configured.push(patch); activePref = patch.providerId },
  }
  services.llm = {
    listProviders: () => [{ id: 'google', displayName: 'Gemini' }],
    listModels: async () => [{ provider: 'google', id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
  }
  // Re-apply service with speechToText and llm present
  dispose()
  const ctx2 = (() => {
    const map = { ...services }
    const effects = []
    const entry = { options: { id: 'voice-enhance-settings', config: {} } }
    const ctx = {
      emit() {}, provide(k, v) { map[k] = v }, get: k => map[k], on() {}, effect(fn) { effects.push(fn()) },
      agents: new Map(),
      configEditor: { entries: () => [entry], async edit(row, change) { row.options.config = change(row.options.config); installSettings(ctx, row.options.config) } },
      sessionController: { async prompt() {}, cancel() {} },
      speechController: { catalog: () => ({ providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }], selection: { preference: activePref, providerId: activePref }, maxAudioBytes: 64 }), transcribe: async () => ({ text: 'ok' }) },
      webServer: { register: () => () => {} },
    }
    installSettings(ctx, {})
    apply(ctx)
    return { map, dispose: () => effects.reverse().forEach(fn => fn()) }
  })()

  assert.ok(registered.some(p => p.info.id === 'voice-enhance-stt'))
  const status = await ctx2.map.voiceEnhance.getStatus()
  assert.deepEqual(status.availableModels, [{ value: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash (Gemini)' }])

  await ctx2.map.voiceEnhance.configure({ replaceDshStt: true })
  assert.deepEqual(configured.at(-1), { providerId: 'voice-enhance-stt' })

  await ctx2.map.voiceEnhance.configure({ replaceDshStt: false })
  assert.deepEqual(configured.at(-1), { providerId: 'sensevoice-local' })
  ctx2.dispose()
})
