import { randomUUID } from 'node:crypto'

export function live(ctx, agent) {
  return !!agent && ctx.agents.get(agent.id) === agent
}

export function paused(ctx, agent) {
  return ctx.get('memoryGuard')?.isPaused(agent.id) === true
}

export function createSessions(ctx) {
  let pinned, selected, inView
  function current() {
    if (!live(ctx, pinned)) pinned = undefined
    return pinned
  }
  function pin(id) {
    inView = id != null
    // A sidebar page has no session. A different, still activating conversation
    // must not send its dictation to the previous conversation.
    if (inView) {
      selected = id
      pinned = ctx.agents.get(id)
    }
    return current()
  }
  ctx.on('agent/disposed', ({ agent }) => { if (pinned === agent) pinned = undefined })
  ctx.on('agent/created', ({ agent }) => { if (agent.id === selected) pinned = agent })

  function target(agent = current()) {
    if (!agent || agent !== current()) throw new Error('Select a live session first')
    if (paused(ctx, agent)) throw new Error('Memory Guard paused this session')
    return agent
  }
  async function send(agent, text, signal, requestId = randomUUID()) {
    signal.throwIfAborted()
    target(agent)
    if (!text.trim()) throw new Error('Empty transcript')
    if (agent.status === 'running') {
      ctx.emit('voice-enhance/before-steer', { agent })
      await ctx.get('cuaPlans')?.stop?.(agent)
      signal.throwIfAborted()
      target(agent)
    }
    return ctx.sessionController.prompt({
      sessionId: agent.id, requestId, mode: agent.status === 'running' ? 'steer' : 'queue',
      content: [{ type: 'text', text }],
    }, signal)
  }
  async function stop() {
    const agent = current()
    ctx.emit('voice-enhance/stop', { agent })
    const settled = ctx.get('cuaPlans')?.stop?.(agent)
    const cancelled = agent?.status === 'running' && ctx.sessionController.cancel({ sessionId: agent.id })
    await Promise.all([settled, cancelled])
  }
  return { current, focused: () => inView ? current() : undefined, pin, target, send, stop }
}
