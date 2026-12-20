function selectFastestEffort(modelInfo) {
  const efforts = modelInfo?.reasoning?.efforts ?? []
  const off = efforts.find(e => e.id === 'off' || e.id === 'none')
  return (off ?? efforts[0])?.id
}

export async function voiceCompletion(llm, route, system, payload, signal, sessionId, onDelta) {
  const call = await llm.prepareCall(route, signal, (controls, modelInfo) => {
    const effort = selectFastestEffort(modelInfo)
    return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
  })
  signal.throwIfAborted()
  const options = {
    ...call.config, system, signal, purpose: 'asr-correction', ...sessionId && { sessionId },
    messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(payload) }] }],
  }
  let out = ''
  for await (const chunk of call.stream(options)) {
    signal.throwIfAborted()
    if (chunk.type === 'text-delta') {
      out += chunk.text
      onDelta?.(out)
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !out) {
      out = chunk.block.text
      onDelta?.(out)
    } else if (chunk.type === 'finish' && chunk.reason?.kind !== 'stop') return ''
  }
  return out
}
