import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessions } from '../lib/sessions.js'

function fixture() {
  const calls = [], agents = new Map(), listeners = {}
  const add = (id, preset = 'cua') => {
    const agent = { id, ctx: { preset }, status: 'idle' }
    agents.set(id, agent)
    return agent
  }
  const guard = { isPaused: () => false }
  const services = { memoryGuard: guard }, events = []
  const sessions = createSessions({
    agents, get: k => services[k], emit: (...args) => events.push(args),
    on: (name, fn) => { listeners[name] = fn },
    sessionController: {
      prompt: async (req, signal) => { calls.push({ ...req, signal }); return { accepted: true } },
      cancel: req => calls.push(req),
    },
  })
  return { sessions, calls, add, guard, listeners, events, services }
}

test('all presets can be selected; leaving for a sidebar page preserves the live pin', () => {
  const { sessions: s, add } = fixture()
  for (const preset of ['code', 'chat', 'cua', 'custom']) {
    const agent = add(preset, preset)
    s.pin(agent.id)
    assert.equal(s.focused(), agent)
    s.pin(null)
    assert.equal(s.focused(), undefined)
    assert.equal(s.target(), agent)
  }
})

test('controller receives user prompts with unique ids, steer only while running; Stop keeps inbox semantics', async () => {
  const { sessions: s, calls, add } = fixture()
  const a = s.pin(add('a').id), signal = new AbortController().signal
  await s.stop()
  await s.send(a, 'go', signal)
  a.status = 'running'
  await s.send(a, 'change', signal)
  await s.stop()
  assert.deepEqual(calls.map(c => c.mode), ['queue', 'steer', undefined])
  assert.notEqual(calls[0].requestId, calls[1].requestId)
  assert.equal(calls[0].signal, signal)
  assert.deepEqual(calls[1].content, [{ type: 'text', text: 'change' }])
  assert.deepEqual(calls[2], { sessionId: 'a' })
})

test('rejects paused, replaced, disposed, switched and cancelled targets without dispatch', async () => {
  const { sessions: s, calls, add, guard, listeners } = fixture()
  const a = s.pin(add('a').id), signal = new AbortController().signal
  guard.isPaused = () => true
  await assert.rejects(s.send(a, 'x', signal), /Memory Guard/)
  guard.isPaused = () => false
  await assert.rejects(s.send(a, 'x', AbortSignal.abort()), /abort/i)
  add('a')
  await assert.rejects(s.send(a, 'x', signal), /live/)
  const b = s.pin('a')
  s.pin(add('c').id)
  await assert.rejects(s.send(b, 'x', signal), /live/)
  listeners['agent/disposed']({ agent: s.current() })
  assert.equal(s.current(), undefined)
  assert.deepEqual(calls, [])
})

test('main-view selection can precede activation; superseded activations never steal the pin', () => {
  const { sessions: s, add, listeners } = fixture()
  s.pin('cold')
  s.pin(null)
  const a = add('cold')
  listeners['agent/created']({ agent: a })
  assert.equal(s.current(), a)
  assert.equal(s.focused(), undefined)
  s.pin('slow')
  assert.equal(s.current(), undefined)
  const b = add('blank', 'default')
  s.pin(b.id)
  listeners['agent/created']({ agent: add('slow') })
  assert.equal(s.current(), b)
})

test('steer awaits optional owner plan cancellation, rechecks selection and emits both notifications', async () => {
  const { sessions: s, calls, add, events, services } = fixture()
  const agent = s.pin(add('a').id), signal = new AbortController().signal
  agent.status = 'running'
  const pending = Promise.withResolvers(), stopped = []
  services.cuaPlans = { stop(owner) { stopped.push(owner); return pending.promise } }
  const sending = s.send(agent, 'change', signal)
  assert.deepEqual(events, [['voice-enhance/before-steer', { agent }]])
  assert.deepEqual(stopped, [agent]); assert.deepEqual(calls, [])
  pending.resolve(); await sending
  assert.equal(calls[0].mode, 'steer')
  await s.stop()
  assert.deepEqual(events.at(-1), ['voice-enhance/stop', { agent }])
  assert.deepEqual(stopped, [agent, agent])
  assert.deepEqual(calls[1], { sessionId: agent.id })
  const stale = s.send(agent, 'other', signal)
  s.pin(add('chat').id)
  await assert.rejects(stale, /live/)
  assert.equal(calls.length, 2)
})
