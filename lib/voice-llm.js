function selectFastestEffort(modelInfo) {
  const efforts = modelInfo?.reasoning?.efforts ?? []
  const off = efforts.find(e => e.id === 'off' || e.id === 'none')
  return (off ?? efforts[0])?.id
}

// Race the whole operation: catalog, session and model calls may ignore abort.
// An internal timeout means no usable text; caller cancellation stays an error.
export async function withVoiceDeadline(signal, timeoutMs, run) {
  signal?.throwIfAborted()
  const deadline = new AbortController()
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  const timer = setTimeout(() => deadline.abort(), timeoutMs)
  const aborted = Promise.withResolvers()
  const onAbort = () => aborted.reject(combined.reason)
  combined.addEventListener('abort', onAbort)
  try {
    return await Promise.race([run(combined), aborted.promise])
  } catch (error) {
    signal?.throwIfAborted()
    if (deadline.signal.aborted) return ''
    throw error
  } finally {
    clearTimeout(timer)
    combined.removeEventListener('abort', onAbort)
  }
}

export async function voiceCompletion(llm, route, system, payload, signal, sessionId, onDelta) {
  signal.throwIfAborted()
  const call = await llm.prepareCall(route, signal, (controls, modelInfo) => {
    const effort = selectFastestEffort(modelInfo)
    return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
  })
  signal.throwIfAborted()
  const options = {
    ...call.config, system, signal, purpose: 'asr-correction', ...sessionId && { sessionId },
    messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(payload) }] }],
  }
  let out = '', deltaOnly = true, finished = false
  for await (const chunk of call.stream(options)) {
    signal.throwIfAborted()
    if (finished || chunk.type === 'error') return ''
    if (chunk.type !== 'text-delta') deltaOnly = false
    if (chunk.type === 'text-delta') {
      out += chunk.text
      onDelta?.(out)
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !out) {
      out = chunk.block.text
      onDelta?.(out)
    } else if (chunk.type === 'finish') {
      if (chunk.reason?.kind !== 'stop') return ''
      finished = true
    }
  }
  signal.throwIfAborted()
  // Delta-only streams have no framing. Once framed, EOF alone is not success.
  return finished || deltaOnly ? out : ''
}
