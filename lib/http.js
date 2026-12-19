function reply(res, code, data) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}

async function body(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new RangeError('Payload too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function controlRoute(ctx, service, lifetime) {
  return { kind: 'exact', path: '/voice-enhance', auth: 'required', async handler(req, res, peer) {
    const { origin, host } = req.headers
    // Desktop's dsh-app://app forwarder checks and removes Origin before forwarding.
    if (peer?.principal.kind !== 'owner' || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
        (origin !== undefined && origin !== `http://${host}` && origin !== `https://${host}`)) {
      return reply(res, 403, { error: 'Local owner required' })
    }
    try {
      // Only the desktop client owns uiWorkspace.openSession.
      if (req.method === 'GET' && req.headers.accept === 'text/event-stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
        res.flushHeaders()
        const unsubscribe = service.onFocus(id => res.write(`data: ${JSON.stringify(id)}\n\n`))
        const close = () => res.end()
        lifetime.addEventListener('abort', close, { once: true })
        res.once('close', () => { unsubscribe(); lifetime.removeEventListener('abort', close) })
        return
      }
      if (req.method === 'GET') return reply(res, 200, await service.getStatus())
      if (req.method !== 'POST') return reply(res, 405, { error: 'Expected GET or POST' })
      const type = req.headers['content-type']?.split(';')[0]
      if (type === 'audio/wav') {
        const { maxAudioBytes } = ctx.speechController.catalog()
        if (req.headers['x-voice-enhance-action'] === 'enroll') {
          const voiceprint = await service.enrollVoiceprint(await body(req, maxAudioBytes))
          return reply(res, 200, { voiceprint })
        }
        const id = req.headers['x-voice-enhance-capture']
        await service.submitAudioBuffer(id, await body(req, maxAudioBytes), 'wav')
        return reply(res, 200, {})
      }
      if (type !== 'application/json') return reply(res, 415, { error: 'Expected JSON or WAV' })
      const data = JSON.parse((await body(req, 16384)).toString('utf8'))
      switch (data.action) {
        case 'pin': service.pin(data.sessionId); break
        case 'listen': return reply(res, 200, { captureId: service.setHelperState('listening') })
        case 'discard': service.setHelperState('idle', data.captureId); break
        case 'send': await service.sendReview(); break
        case 'stop': await service.triggerStop(); break
        case 'settings': await service.configure(data.settings); break
        case 'clear_voiceprint': return reply(res, 200, { voiceprint: await service.clearVoiceprint() })
        case 'add_term': return reply(res, 200, { memory: service.addTerm(data.term) })
        case 'remove_term': return reply(res, 200, { memory: service.removeTerm(data.term) })
        case 'add_replacement': return reply(res, 200, { memory: service.addReplacement(data.wrong, data.right) })
        case 'remove_replacement': return reply(res, 200, { memory: service.removeReplacement(data.id ?? data.wrong) })
        case 'add_snippet': return reply(res, 200, { memory: service.addSnippet(data.trigger, data.content) })
        case 'remove_snippet': return reply(res, 200, { memory: service.removeSnippet(data.id ?? data.trigger) })
        case 'repolish': return reply(res, 200, { text: await service.repolish(data.text, data.mode) })
        case 'clear_history': return reply(res, 200, { memory: service.clearHistory() })
        case 'clear_memory': return reply(res, 200, { memory: service.clearMemory() })
        default: return reply(res, 400, { error: 'Unknown voice action' })
      }
      reply(res, 200, {})
    } catch (error) {
      reply(res, error instanceof RangeError ? 413 : error instanceof SyntaxError || error instanceof TypeError ? 400 : 409,
        { error: error.message })
    }
  } }
}
