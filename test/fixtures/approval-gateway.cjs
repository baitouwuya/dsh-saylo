// Runs in a fresh Cordis context in Electron's Node mode, not the running DSH.
const assert = require('node:assert/strict')
const path = require('node:path')
const root = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai'
const installed = pkg => require(path.join(root, pkg, 'lib/index.js'))
const deadline = setTimeout(() => { console.error('Gateway fixture timed out'); process.exit(1) }, 6000)
;(async () => {
  const { createApprovals } = await import('../../lib/approvals.js')
  const { createScope, scopeTarget } = installed('dsh-scope')
  const ctx = new (installed('cordis').Context)()
  ctx.provide('typert', {}); ctx.provide('remoteAccess', {})
  await ctx.plugin(installed('dsh-client-connection'))
  await ctx.plugin(installed('dsh-api-gateway').default)
  await ctx.plugin(installed('dsh-api-remotes'))
  const agents = new Map()
  for (const id of ['A', 'B', 'other']) {
    const agent = { id }; agent.ctx = createScope(ctx, agent).ctx; agents.set(id, agent)
  }
  ctx.provide('agents', agents)
  const guiPeer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const lifetime = new AbortController()
  const gui = await ctx.typertGateway.wireStream.open('$events', { args: {} }, (async function* () {})(), guiPeer, lifetime.signal)
  const next = async () => (await gui.next()).value
  const { clientId } = await next()
  const lives = []
  const ask = (agent, event, req) => {
    const ctrl = new AbortController(); lives.push(ctrl)
    return ctx.waterfall(scopeTarget(agent, agent), event, { ...req, signal: ctrl.signal, agent }, () => 'unavailable')
  }
  const q = { id: 'cua-system-input', question: 'Control keyboard and mouse?', detail: 'Session only',
    intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
    options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }
  const first = ask(agents.get('A'), 'user-questions/request', { questions: [q] })
  const req1 = await next()
  let pin, notices = [], updates = []
  ctx.on('voice-enhance/approval-feedback', f => notices.push(f))
  ctx.on('voice-enhance/approval', f => updates.push(f))
  const settings = { enabled: true, voiceApproval: true }
  const c = createApprovals(ctx, { focused: () => pin }, () => settings, lifetime.signal)
  ctx.emit('voice-enhance/widget-ready', true)
  const wait = async check => { while (!check()) await new Promise(r => setImmediate(r)) }
  await wait(() => c.current()?.id === req1.eventId)
  assert.equal(c.current().kind, 'cua-system-input')
  assert.equal(await c.answer(req1.eventId, 'Always allow'), false)
  await c.speak(c.snapshot(), '为什么要允许这个')
  assert.match(notices.pop().message, /未识别/)
  await c.speak(c.snapshot(), '始终允许')
  assert.deepEqual(await first, { answers: [{ id: q.id, selected: ['Allow for this session'] }] })
  assert.match(notices.pop().message, /已语音/)
  assert.deepEqual(await next(), { type: 'cancel', eventId: req1.eventId })
  assert.equal(await c.answer(req1.eventId, 'Deny'), false)

  pin = agents.get('A')
  const second = ask(agents.get('B'), 'approval/request', { toolName: 'command', reason: 'Needs escalation' })
  const req2 = await next()
  // A focused session with no pending approval must not mask another session.
  await wait(() => c.current()?.id === req2.eventId)
  const old = c.snapshot()
  const generic = { ...q, id: 'workspace-write' }
  const priority = ask(pin, 'user-questions/request', { questions: [generic] })
  const priorityFrame = await next()
  await wait(() => c.current()?.id === priorityFrame.eventId)
  assert.equal(c.current().kind, 'workspace-write')
  pin = undefined; c.refresh()
  assert.equal(c.current().id, req2.eventId)
  await c.speak(old, '同意')
  assert.equal(c.current().id, req2.eventId)
  pin = agents.get('A'); c.refresh()
  assert.equal(await c.answer(priorityFrame.eventId, 'Deny'), true)
  assert.deepEqual(await priority, { answers: [{ id: generic.id, selected: ['Deny'] }] })
  assert.deepEqual(await next(), { type: 'cancel', eventId: priorityFrame.eventId })
  pin = undefined; c.refresh()
  assert.equal(c.current().id, req2.eventId)
  // The real GUI peer wins. The other delivery must be cancelled by the gateway.
  const response = await ctx.connection.createSharedFetchHandler('/api').fetch(new Request('http://localhost/api/$events/result', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'ui', method: '$events/result',
      payload: { args: { clientId, eventId: req2.eventId, outcome: { kind: 'result', value: 'rejected' } } } }),
  }), guiPeer)
  assert.equal((await response.json()).result.ok, true)
  assert.equal(await second, 'rejected')
  await wait(() => !c.current())
  assert.equal(await c.answer(req2.eventId, 'allowed-once'), false)
  const oldBinding = { id: req2.eventId, revision: c.snapshot().revision }

  const third = ask(agents.get('A'), 'approval/request', { toolName: 'test' })
  const req3 = await next()
  await wait(() => c.current()?.id === req3.eventId)
  await c.speak(oldBinding, '允许')
  assert.equal(c.current().id, req3.eventId)
  const rejected = assert.rejects(third, /deadline/)
  lives.at(-1).abort(new Error('deadline'))
  await rejected; await wait(() => !c.current())
  assert.equal(await c.answer(req3.eventId, 'allowed-once'), false)
  assert.deepEqual(await next(), { type: 'cancel', eventId: req3.eventId })

  const final = ask(agents.get('A'), 'approval/request', { toolName: 'test' })
  const req4 = await next(); await wait(() => c.current()?.id === req4.eventId)
  assert.deepEqual(await Promise.all([c.answer(req4.eventId, 'allowed-once'), c.answer(req4.eventId, 'rejected')]), [true, false])
  assert.equal(await final, 'allowed-once')
  assert.equal(ctx.typertGateway.getPendingRemoteEvents().length, 0)
  assert.equal(updates.at(-1), null)
  assert.deepEqual(await next(), { type: 'cancel', eventId: req4.eventId })
  ctx.emit('voice-enhance/widget-ready', false)
  const passive = ask(agents.get('B'), 'user-questions/request', { questions: [q] })
  const passiveFrame = await next()
  assert.equal(c.current(), null)
  assert.equal(c.forSidebar().kind, q.id)
  assert.equal(c.snapshot().waiting, true)
  assert.equal(await c.answer(c.forSidebar().id, 'Deny'), false)
  const passiveRejection = assert.rejects(passive, /cancelled/)
  lives.at(-1).abort(new Error('cancelled')); await passiveRejection
  assert.equal(c.forSidebar(), null)
  assert.deepEqual(await next(), { type: 'cancel', eventId: passiveFrame.eventId })
  await gui.return()
  // No main window is needed when the actual local native widget has handshaken.
  ctx.emit('voice-enhance/widget-ready', true)
  const app = { ...q, id: 'cua-app-access', options: [...q.options, { label: 'Always allow' }, { label: 'Always deny' }],
    intent: { ...q.intent, remember: { approve: 'Always allow', reject: 'Always deny' } } }
  for (const [phrase, expected] of [['允许', 'Allow for this session'], ['allow session', 'Allow for this session'],
    ['始终允许', 'Always allow'], ['别允许', 'Deny']]) {
    const outcome = ask(agents.get('A'), 'user-questions/request', { questions: [app] })
    await wait(() => c.current()?.kind === app.id)
    await c.speak(c.snapshot(), phrase)
    assert.deepEqual(await outcome, { answers: [{ id: app.id, selected: [expected] }] })
  }
  const withdrawn = ask(agents.get('A'), 'approval/request', { toolName: 'test' })
  await wait(() => c.current())
  ctx.emit('voice-enhance/widget-ready', false)
  assert.equal(await withdrawn, 'unavailable')
  assert.equal(c.current(), null)
  lifetime.abort()
})().then(() => { clearTimeout(deadline); console.log('verified gateway settlements') }, e => { console.error(e); process.exit(1) })
