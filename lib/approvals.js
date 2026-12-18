import { randomUUID } from 'node:crypto'
import { live } from './sessions.js'
import { decision, normalize } from './approval-decision.js'

// A second delivery of the SAME forwarded event; never race an independent grant
// against next(). The gateway owns external settlement, deadlines and GUI dismissal.
export function createApprovals(ctx, sessions, settings, lifetime) {
  const rows = new Map(), observed = new Map()
  let widgetReady = false, connection, visible = null, revision = 0
  function selected(source = rows) {
    if (lifetime.aborted || !source.size || !settings()?.enabled) return
    const focused = sessions.focused()
    let oldest
    for (const row of source.values()) {
      if (row.signal?.aborted || !live(ctx, row.agent)) continue
      if (row.agent === focused) return row
      oldest ??= row
    }
    return oldest
  }
  function publish() {
    const next = selected()?.card ?? null
    if (next === visible) return
    visible = next; revision++
    ctx.emit('voice-enhance/approval', next)
  }
  function pending() {
    return ctx.typertGateway?.getPendingRemoteEvents().some(({ event, agentId }) =>
      ['user-questions/request', 'approval/request'].includes(event) && live(ctx, ctx.agents.get(agentId)))
  }
  function close() {
    const previous = connection, retiring = [...rows.values()]
    connection = undefined
    rows.clear(); publish()
    if (!previous) return
    // Removing the last gateway delivery is NOT delegation. Explicitly pass an
    // unanswered request on; never synthesize a denial on settings change/unload.
    if (!retiring.length) return previous.abort()
    void Promise.allSettled(retiring.filter(row => !row.busy).map(row => row.reply({ kind: 'next' }))).finally(() => previous.abort())
  }
  function prune() { if (!observed.size && !rows.size) close() }
  async function feed(controller) {
    const { signal } = controller
    const peer = ctx.connection.browserPeer // DSH-owned, trusted in-process UI peer. Never mint a principal.
    const handler = ctx.connection.createSharedFetchHandler('/api')
    const frames = await ctx.typertGateway.wireStream.open('$events', { args: {} }, (async function* () {})(), peer, signal)
    let clientId
    for await (const f of frames) {
      if (signal.aborted || connection !== controller) break
      if (f.type === 'ready') { clientId = f.clientId; continue }
      if (f.type === 'cancel') { rows.delete(f.eventId); publish(); prune(); continue }
      if (f.type !== 'waterfall') continue
      async function reply(outcome) {
        const method = '$events/result'
        const response = await handler.fetch(new Request('http://localhost/api/' + method, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal,
          body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method,
            payload: { args: { clientId, eventId: f.eventId, outcome } } }),
        }), peer)
        if (!response.ok) throw new Error('Approval gateway HTTP ' + response.status)
        const { result } = await response.json()
        if (!result.ok) throw new Error(result.error.message)
      }
      const agent = ctx.agents.get(f.agentId)
      const normalized = live(ctx, agent) && normalize(f.event, f.request)
      if (!normalized || !settings()?.enabled) { await reply({ kind: 'next' }); setImmediate(prune); continue }
      const { answer, ...view } = normalized
      rows.set(f.eventId, { agent, card: { id: f.eventId, ...view }, reply, answer })
      publish()
    }
  }
  function open() {
    if (connection || lifetime.aborted || !settings()?.enabled || !widgetReady) return
    const controller = connection = new AbortController()
    feed(controller).catch(e => { if (!controller.signal.aborted) ctx.logger.warn('Voice Enhance approvals: ' + e.message) })
      .finally(() => { if (controller === connection) close() })
  }
  for (const event of ['approval/request', 'user-questions/request']) {
    ctx.on(event, async (req, next) => {
      if (!live(ctx, req.agent) || !settings()?.enabled || req.signal?.aborted) return next()
      const normalized = normalize(event, req)
      if (!normalized) return next()
      // Passive sidebar inventory never parks next(), even with the widget disabled.
      // Only a gateway-delivered id below can be answered. Block unbound dictation
      // as soon as the Host asks, including the interval before the frame arrives.
      const { answer: _answer, ...view } = normalized
      observed.set(req, { agent: req.agent, signal: req.signal, card: { id: randomUUID(), ...view } })
      if (!visible && selected(observed)) revision++
      try { open(); return await next() } finally { observed.delete(req); prune() }
    }, { prepend: true })
  }
  ctx.on('voice-enhance/widget-ready', ready => {
    widgetReady = ready
    if (!ready) close()
    else if (observed.size || pending()) open()
  })
  lifetime.addEventListener('abort', close, { once: true })
  function refresh(rescan = false) {
    if (!settings()?.enabled) close()
    else { publish(); if (rescan && pending()) open() }
  }
  async function answer(id, option) {
    const row = selected()
    if (!row || row.busy || row.card.id !== id || !row.card.options.some(o => o.id === option)) return false
    row.busy = true
    try {
      await row.reply({ kind: 'result', value: row.answer(option) })
      return rows.get(id) === row
    } finally { if (rows.get(id) === row) rows.delete(id); publish(); prune() }
  }
  function snapshot() { return { id: selected()?.card.id, waiting: !!selected(observed), revision } }
  async function speak(binding, text) {
    const row = selected()
    if (!row || row.card.id !== binding.id || revision !== binding.revision || !settings()?.voiceApproval) return
    const role = decision(text)
    const options = row.card.options
    const opt = options.find(o => o.role === (role === 'session' ? 'allow' : role))
      ?? (role === 'allow_persistent' && options.find(o => o.role === 'allow'))
    if (!opt) {
      ctx.emit('voice-enhance/approval-feedback', { requestId: binding.id, message: '未识别授权指令，请说「允许」或「拒绝」，或直接点击' })
    } else if (await answer(binding.id, opt.id)) {
      ctx.emit('voice-enhance/approval-feedback', { message: opt.role === 'deny' ? '已语音拒绝' : '已语音允许 · ' + opt.label })
    }
  }
  return { current: () => selected()?.card ?? null, forSidebar: () => (selected() ?? selected(observed))?.card ?? null,
    snapshot, refresh, answer, speak }
}
