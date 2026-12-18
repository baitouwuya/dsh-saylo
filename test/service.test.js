import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { apply } from '../lib/service.js'
import { apply as installSettings, defaults, validateSettings } from '../lib/settings.js'

function host() {
  const services = {}, effects = [], prompts = [], listeners = {}, agents = new Map(), emitted = []
  const entry = { options: { id: 'voice-enhance-settings', config: {} } }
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
      transcribe: async () => ({ text: 'test' }),
    },
    webServer: { register(route) { services.route = route; return () => { delete services.route } } },
  }
  agents.set(agent.id, agent)
  installSettings(ctx, {})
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

test('WAV upload, native PCM and Stop use the same coordinator; disabling invalidates capture', async () => {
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
  assert.deepEqual(controls.map(e => e[0]), ['voice-enhance/before-steer', 'voice-enhance/stop', 'voice-enhance/settings'])
  assert.equal(controls[2][1].enabled, false)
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
