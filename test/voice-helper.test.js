import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { defaults } from '../lib/settings.js'
import { createVoiceHelper } from '../lib/voice-helper.js'

// Only the test controls use Node IPC. The bridge sees the real pipe pair and DSH handle contract.
const fake = `
  const lines = require('node:readline').createInterface({ input: process.stdin })
  lines.on('line', line => {
    const msg = JSON.parse(line)
    process.send(msg, () => { if (msg.type === 'quit' && !process.env.STUBBORN) process.exit(0) })
  })
  process.on('message', data => {
    if (data === 'exit') process.exit(7)
    else process.stdout.write(data)
  })
  console.log(JSON.stringify({ type: 'ready', accessibility: true, micStatus: 'authorized', pid: process.pid }))
`
const frame = (type, extra) => JSON.stringify({ type, ...extra }) + '\n'
const audio = frame('ptt_audio', { sampleRate: 16000, pcmBase64: 'AQIDBA==', durationMs: 1 })
const start = frame('ptt_start', { source: 'button' })
async function until(check) {
  for (let i = 0; i < 400; i++) { if (check()) return; await delay(10) }
  assert.fail('Widget event timed out')
}
function fixture(t, { stubborn, overrides, ...options } = {}) {
  const ctx = new EventEmitter(), children = [], warnings = [], calls = []
  let id = 0
  ctx.logger = { warn: detail => warnings.push(detail) }
  ctx.voiceEnhance = {
    settings: () => defaults, liveStatus: () => ({ state: 'idle' }),
    currentApproval: () => null,
    beginWidgetCapture(requestId) { if (requestId) calls.push(['bound', requestId]); return this.setHelperState('listening') },
    answerApproval(...ids) { calls.push(['approval', ...ids]) },
    setHelperState(state, capture, error) {
      calls.push([state, capture, error])
      if (state === 'listening') return ++id
    },
    async submitAudioBuffer(...args) { calls.push(['submit', ...args]) },
    async focusSession() { calls.push(['focus']) },
    triggerStop() { calls.push(['stop']); ctx.emit('voice-enhance/stop') },
    ...overrides,
  }
  const dispose = createVoiceHelper(ctx, { platform: 'darwin', helperBin: process.execPath,
    spawn(spec) {
      assert.deepEqual(spec.argv, [process.execPath])
      assert.deepEqual(spec.stdio, { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
      const p = spawn(process.execPath, ['-e', fake], { stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
        env: stubborn ? { STUBBORN: '1' } : {} })
      p.messages = []
      p.on('message', data => p.messages.push(data))
      p.done = once(p, 'close').then(([exitCode, signal]) => ({ exitCode, signal }))
      children.push(p)
      return { stdin: p.stdin, stdout: p.stdout, done: p.done, terminate: () => p.kill('SIGTERM') }
    }, ...options })
  t.after(async () => { dispose(); await Promise.all(children.map(p => p.done)) })
  return { ctx, children, warnings, calls, dispose }
}

test('native NDJSON handles split/coalesced frames, submits PCM once and forwards status, settings and focus', async t => {
  const { ctx, children: [p], calls } = fixture(t)
  await until(() => p.messages.length === 3)
  assert.deepEqual(p.messages, [{ type: 'settings', enabled: true, floatingWidget: true, soundCues: true, hardwareAec: true, holdDirective: true, cancelEmptyDirective: true, historyHotkey: defaults.historyHotkey, inputMode: 'dictation', pttHotkey: defaults.pttHotkey,
    triggerMode: 'toggle', secondaryHotkey: 'off', secondaryAction: 'agent', screenContext: true, micWarmMode: 'smart', voiceApproval: true },
    { type: 'status', state: 'idle' }, { type: 'approval', approval: null }])
  p.send(start.slice(0, 7))
  p.send(start.slice(7) + audio + audio + frame('focus_session'))
  await until(() => calls.length >= 3)
  assert.equal(typeof calls[1][5], 'function')
  assert.deepEqual(calls.map(c => c.slice(0, 4)), [['listening', undefined, undefined], ['submit', 1, Buffer.from([1, 2, 3, 4]), 'pcm'], ['focus']])
  ctx.emit('voice-enhance/status', { state: 'steering', lastTranscript: '改为\n暂停' })
  ctx.emit('voice-enhance/settings', { ...defaults, pttHotkey: 'off', micWarmMode: 'always' })
  await until(() => p.messages.at(-1)?.pttHotkey === 'off')
  assert.equal(p.messages[3].state, 'idle')
  assert.deepEqual(p.messages.at(-2), { type: 'status', state: 'steering', lastTranscript: '改为\n暂停' })
  assert.equal(p.messages.at(-1).micWarmMode, 'always')
})

test('Escape discards only its capture; widget Stop and Host Stop invalidate late PCM', async t => {
  const { ctx, children: [p], calls } = fixture(t)
  p.send(start + frame('ptt_cancel') + audio + start + frame('stop') + audio + start)
  await until(() => calls.length === 5 && p.messages.at(-1)?.type === 'stop')
  ctx.emit('voice-enhance/stop')
  p.send(audio + frame('focus_session'))
  await until(() => calls.at(-1)?.[0] === 'focus')
  assert.deepEqual(calls.map(c => c[0]), ['listening', 'idle', 'listening', 'stop', 'listening', 'focus'])
  assert.equal(calls[1][1], 1)
})

test('malformed frames, permission denial and bad PCM do not deliver or wedge a capture', async t => {
  const { children: [p], calls, warnings } = fixture(t)
  p.send('not-json\n' + start + frame('error', { code: 'permission_error', message: 'denied' }) + start +
    frame('ptt_audio', { sampleRate: 16000, pcmBase64: 'invalid!' }) + start + audio)
  await until(() => calls.at(-1)?.[0] === 'submit')
  assert.match(warnings.join(' '), /Malformed.*permission_error.*Invalid 16 kHz/)
  assert.deepEqual(calls.filter(c => c[0] === 'error').map(c => c[1]), [1, 2])
  assert.equal(calls.at(-1)[1], 3)
})

test('Stop is not queued behind inference and a late rejection cannot cancel the next hold', async t => {
  const pending = Promise.withResolvers(), submitted = []
  const { children: [p], calls, warnings } = fixture(t, { overrides: {
    submitAudioBuffer(id) { submitted.push(id); if (id === 1) return pending.promise },
  } })
  p.send(start + audio + frame('stop') + start)
  await until(() => calls.length >= 3)
  assert.equal(calls[1][0], 'stop')
  pending.reject(new Error('aborted'))
  p.send(audio + frame('focus_session'))
  await until(() => calls.at(-1)?.[0] === 'focus')
  assert.deepEqual(submitted, [1, 2])
  assert.deepEqual(warnings, [])
})

test('rejected PTT start stops the mic, surfaces the reason and ignores unowned audio', async t => {
  const { children: [p], calls } = fixture(t, { overrides: {
    setHelperState() { throw new Error('Memory Guard paused this session') },
  } })
  p.send(start + audio)
  await until(() => p.messages.some(m => m.state === 'error'))
  assert.equal(p.messages.at(-2).type, 'stop')
  assert.match(p.messages.at(-1).error, /Memory Guard/)
  assert.deepEqual(calls, [])
})

test('visibility tears down capture, re-enable spawns one new helper, dispose quits without restart', async t => {
  const { ctx, children, calls, dispose, warnings } = fixture(t)
  children[0].send(start)
  await until(() => calls.length)
  ctx.emit('voice-enhance/settings', { ...defaults, floatingWidget: false })
  assert.equal((await children[0].done).exitCode, 0)
  assert.equal(children[0].messages.at(-1).type, 'quit')
  assert.equal(calls[1][0], 'idle')
  ctx.emit('voice-enhance/settings', { ...defaults, enabled: false })
  assert.equal(children.length, 1)
  ctx.emit('voice-enhance/settings', defaults)
  await until(() => children[1].messages.length === 3)
  dispose()
  await children[1].done
  assert.deepEqual(warnings, [])
})

test('unexpected exits back off exponentially and disabling cancels scheduled restart', async t => {
  const { children, calls, warnings, ctx } = fixture(t)
  children[0].send(start)
  await until(() => calls.length)
  children[0].send('exit')
  await until(() => warnings.length)
  assert.match(warnings[0], /exit 7; restarting in 500 ms/)
  assert.equal(calls[1][0], 'idle')
  assert.equal(children.length, 1)
  await until(() => children.length === 2)
  children[1].send('exit')
  await until(() => warnings.length === 2)
  assert.match(warnings[1], /1000 ms/)
  ctx.emit('voice-enhance/settings', { ...defaults, enabled: false })
  await delay(1050)
  assert.equal(children.length, 2)
})

test('unresponsive helper is terminated after graceful quit', async t => {
  const { children: [p], dispose } = fixture(t, { stubborn: true })
  await until(() => p.messages.length === 3)
  await dispose()
  assert.equal(p.signalCode, 'SIGTERM')
  assert.equal((await p.done).signal, 'SIGTERM')
  assert.equal(p.messages.at(-1).type, 'quit')
})

test('unsupported platforms and missing binaries log a warning without spawning', t => {
  for (const [options, expected] of [
    [{ platform: 'freebsd' }, /macOS, Linux or Windows/],
    [{ helperBin: '/no/such/helper' }, /Missing/],
    [{ platform: 'linux', helperBin: '/no/such/linux-helper' }, /build:native:linux/],
    [{ platform: 'win32', helperBin: '/no/such/win-helper' }, /build:native:win/],
  ]) {
    const { children, warnings } = fixture(t, options)
    assert.equal(children.length, 0)
    assert.match(warnings[0], expected)
  }
})

test('linux and win32 platforms spawn the native widget helper cleanly', async t => {
  for (const platform of ['linux', 'win32']) {
    const { children: [p], warnings } = fixture(t, { platform })
    await until(() => p.messages.length === 3)
    assert.equal(warnings.length, 0)
    assert.equal(p.messages[0].type, 'settings')
  }
})

test('helper replays current card, forwards bound physical decisions, feedback and external clear', async t => {
  const card = { id: 'real', title: 'System input' }
  const { ctx, children: [p], calls } = fixture(t, { overrides: { currentApproval: () => card } })
  await until(() => p.messages.at(-1)?.approval?.id === card.id)
  p.send(frame('ptt_start', { requestId: card.id }) + frame('approval_action', { requestId: card.id, optionId: 'deny' }))
  await until(() => calls.at(-1)?.[0] === 'approval')
  assert.deepEqual(calls[0], ['bound', 'real'])
  assert.deepEqual(calls.at(-1), ['approval', 'real', 'deny'])
  ctx.emit('voice-enhance/approval', null)
  ctx.emit('voice-enhance/approval-feedback', { message: '已语音拒绝' })
  ctx.emit('voice-enhance/settings', { ...defaults, voiceApproval: false })
  await until(() => p.messages.at(-1)?.voiceApproval === false)
  assert.deepEqual(p.messages.slice(-3, -1), [{ type: 'approval', approval: null }, { type: 'approval_feedback', message: '已语音拒绝' }])
})

test('native context and intent reach the coordinator; paste waits for its own result, reports failures and cancels on exit', async t => {
  const context = { appName: 'Mail', pid: 88, selectedText: 'abc' }
  const attempts = [], completed = []
  const { children: [p], ctx, warnings } = fixture(t, { overrides: {
    beginWidgetCapture(request, intent) { attempts.push(intent); return `hold-${attempts.length}` },
    async submitAudioBuffer(id, pcm, format, live, paste) {
      assert.deepEqual(live, context)
      await paste('new\ntext', live.pid)
      completed.push(id)
    },
  } })
  const hold = frame('ptt_start', { intent: 'dictation' }) + frame('ptt_audio', { sampleRate: 16000, pcmBase64: 'AQI=', context })
  await until(() => p.messages.length === 3)
  ctx.emit('voice-enhance/settings', { ...defaults, historyHotkey: 'option+v', holdDirective: false, screenContext: false })
  p.send(hold)
  await until(() => p.messages.at(-1)?.type === 'paste_text')
  assert.equal(p.messages[3].historyHotkey, 'option+v')
  assert.equal(p.messages[3].holdDirective, false)
  assert.equal(p.messages[3].screenContext, false)
  assert.deepEqual(p.messages.at(-1), { type: 'paste_text', id: 'hold-1', text: 'new\ntext', targetPid: 88 })
  p.send(frame('paste_result', { id: 'ignored', ok: true }) + frame('focus_session'))
  await until(() => p.messages.at(-1)?.type === 'status')
  assert.deepEqual(completed, [])
  p.send(frame('paste_result', { id: 'hold-1', ok: true }))
  await until(() => completed.length === 1)
  p.send(hold)
  await until(() => p.messages.at(-1)?.id === 'hold-2')
  p.send(frame('paste_result', { id: 'hold-2', ok: false, error: 'Accessibility denied' }))
  await until(() => p.messages.at(-1)?.state === 'error')
  assert.match(warnings[0], /Accessibility denied/)
  p.send(hold)
  await until(() => p.messages.at(-1)?.id === 'hold-3')
  ctx.emit('voice-enhance/settings', { ...defaults, enabled: false })
  await p.done
  assert.deepEqual(attempts, Array(3).fill('dictation'))
  assert.deepEqual(completed, ['hold-1'])
})

test('paste_result propagates clipboard fallback mode so caller can show zero-loss copied indicator', async t => {
  const outcomes = []
  const { children: [p] } = fixture(t, { overrides: {
    beginWidgetCapture() { return 'hold-clip' },
    async submitAudioBuffer(id, pcm, format, live, paste) {
      outcomes.push(await paste('keep me safe', 88))
    },
  } })
  await until(() => p.messages.length === 3)
  p.send(frame('ptt_start', { intent: 'dictation' }) + frame('ptt_audio', { sampleRate: 16000, pcmBase64: 'AQI=', context: { pid: 88 } }))
  await until(() => p.messages.at(-1)?.type === 'paste_text')
  p.send(frame('paste_result', { id: 'hold-clip', ok: true, mode: 'clipboard' }))
  await until(() => outcomes.length === 1)
  assert.deepEqual(outcomes, [{ mode: 'clipboard' }])
})

test('ptt_audio forwards selectionDirect flag when user long-presses hotkey with selected text', async t => {
  const received = []
  const { ctx, children: [p] } = fixture(t, { overrides: {
    beginWidgetCapture() { return 'hold-sel' },
    async submitAudioBuffer(id, pcm, format, live, paste, tail, opts) {
      received.push({ id, selectedText: live?.selectedText, opts })
    },
  } })
  await until(() => p.messages.length === 3)
  p.send(frame('ptt_start', { intent: 'dictation' }) + frame('ptt_audio', {
    sampleRate: 16000, pcmBase64: 'AQI=', selectionDirect: true, context: { pid: 88, selectedText: '旧文本' },
  }))
  await until(() => received.length === 1)
  assert.deepEqual(received, [{ id: 'hold-sel', selectedText: '旧文本', opts: { selectionDirect: true } }])
  ctx.emit('voice-enhance/island-result', { title: '翻译成英文', text: 'Old text' })
  await until(() => p.messages.at(-1)?.type === 'island_result')
  assert.deepEqual(p.messages.at(-1), { type: 'island_result', title: '翻译成英文', text: 'Old text' })
})

test('auto-release is bound to the native hold, never submits twice and ignores manual-first release, stale ids and approvals', async t => {
  const submitted = [], finishing = Promise.withResolvers()
  const { ctx, children: [p], calls, warnings } = fixture(t, { overrides: {
    submitAudioBuffer(id) { submitted.push(id); if (id === 2) return finishing.promise },
    pushAudioChunk(captureId) { ctx.emit('voice-enhance/auto-release', { captureId }) },
  } })
  const down = holdId => frame('ptt_start', { holdId, source: defaults.pttHotkey })
  const chunk = frame('ptt_chunk', { sampleRate: 16000, pcmBase64: 'AQI=' })
  const endpoint = captureId => ctx.emit('voice-enhance/auto-release', { captureId })
  const releases = () => p.messages.filter(msg => msg.type === 'auto_release')
  p.send(down('first') + chunk + chunk)
  await until(() => releases().length === 1)
  // The key and VAD both reached the release path during the same tail.
  p.send(audio + audio)
  await until(() => submitted.length === 1)
  p.send(down('second') + audio)
  await until(() => submitted.length === 2)
  endpoint(1)
  endpoint(2)
  finishing.resolve()
  await delay(0)
  p.send(down('third') + frame('focus_session'))
  await until(() => calls.at(-1)?.[0] === 'focus')
  endpoint(2)
  endpoint(3)
  p.send(frame('ptt_cancel') + frame('ptt_start', { holdId: 'approval', requestId: 'card' }) + chunk)
  await until(() => calls.some(([event]) => event === 'bound'))
  endpoint(4)
  ctx.emit('voice-enhance/status', { state: 'executing' })
  await until(() => p.messages.at(-1)?.state === 'executing')
  assert.deepEqual(releases(), [{ type: 'auto_release', holdId: 'first' }, { type: 'auto_release', holdId: 'third' }])
  assert.deepEqual(submitted, [1, 2])
  assert.deepEqual(warnings, [])
})

test('external registerHotkey API binds secondary hotkey generically and guards against conflicts', async t => {
  let external = []
  const { ctx, children: [p], warnings } = fixture(t, {
    overrides: {
      registeredHotkeys: () => external,
    },
  })
  await until(() => p.messages.length === 3)
  assert.equal(p.messages[0].pttHotkey, defaults.pttHotkey)
  assert.equal(p.messages[0].secondaryHotkey, 'off')

  external = [{ id: 'consumer-plugin', label: 'Consumer', hotkey: 'right_control', triggerMode: 'hold', action: 'agent' }]
  ctx.emit('voice-enhance/hotkeys', external)
  await until(() => p.messages.length === 4)
  assert.equal(p.messages[3].pttHotkey, defaults.pttHotkey)
  assert.equal(p.messages[3].secondaryHotkey, 'right_control')
  assert.equal(p.messages[3].secondaryTriggerMode, 'hold')
  assert.equal(p.messages[3].secondaryAction, 'agent')

  // A conflict warns and keeps the platform's primary binding intact.
  external = [{ id: 'consumer-plugin', label: 'Consumer', hotkey: defaults.pttHotkey, triggerMode: 'hold', action: 'agent' }]
  ctx.emit('voice-enhance/hotkeys', external)
  await until(() => p.messages.length === 5)
  assert.equal(p.messages[4].pttHotkey, defaults.pttHotkey)
  assert.equal(p.messages[4].secondaryHotkey, 'off')
  assert.ok(warnings.some(w => /conflicts with primary hotkey/.test(w)))
})

test('stale hold frames are ignored, and both cancellation and agent completion send terminal status', async t => {
  const chunks = []
  const { children: [p], calls, warnings } = fixture(t, { overrides: {
    liveStatus: () => ({ state: 'executing' }),
    pushAudioChunk: (id, bytes) => chunks.push([id, ...bytes]),
  } })
  const data = { sampleRate: 16000, pcmBase64: 'AQI=' }
  await until(() => p.messages.length === 3)
  p.send(frame('ptt_start', { holdId: 'old' }) + frame('ptt_cancel', { holdId: 'old' }) +
    frame('ptt_start', { holdId: 'new' }) + frame('ptt_chunk', { holdId: 'old' }) +
    frame('ptt_audio', { holdId: 'old', ...data }) + frame('ptt_cancel', { holdId: 'old' }) +
    frame('ptt_chunk', { holdId: 'new', ...data }) + frame('ptt_audio', { holdId: 'new', ...data }))
  await until(() => p.messages.filter(m => m.state === 'idle').length === 2)
  assert.deepEqual(chunks, [[2, 1, 2]])
  assert.deepEqual(calls.map(([action, id]) => [action, id]), [['listening', undefined], ['idle', 1], ['listening', undefined], ['submit', 2]])
  assert.deepEqual(warnings, [])
})

test('rapid hide/show waits for widget retirement; history clear and empty card termination reach its replacement', async t => {
  const { ctx, children } = fixture(t, { stubborn: true })
  await until(() => children[0].messages.length === 3)
  ctx.emit('voice-enhance/settings', { ...defaults, floatingWidget: false })
  ctx.emit('voice-enhance/settings', defaults)
  assert.equal(children.length, 1)
  await children[0].done
  await until(() => children[1]?.messages.length === 3)
  ctx.emit('voice-enhance/history', [{ text: 'hello' }])
  ctx.emit('voice-enhance/history', [])
  const terminal = { captureId: 'hold', status: 'cancelled', title: '总结', text: '', streaming: false }
  ctx.emit('voice-enhance/island-result', terminal)
  await until(() => children[1].messages.length === 6)
  assert.deepEqual(children[1].messages.slice(3), [
    { type: 'history_items', items: [{ text: 'hello' }] }, { type: 'history_items', items: [] },
    { type: 'island_result', ...terminal },
  ])
  assert.equal(children.length, 2)
})
