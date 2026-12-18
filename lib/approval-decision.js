// Match the entire utterance. A question mark is meaningful, not ASR decoration.
export function decision(text) {
  const phrase = text.normalize('NFKC').trim().toLowerCase().replace(/’/g, "'")
    .replace(/[.!。！,，]+$/u, '').trim().replace(/\s+/g, ' ').replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '')
  const clauses = phrase.split(/\s*[,，、]\s*/u)
  if (clauses.length === 2 && clauses.every(s => s && simple(s)) && clauses.some(s => simple(s) === 'deny')) return 'deny'
  return simple(phrase)
}

function simple(phrase) {
  if (/^(?:拒绝|具绝|据绝|聚绝|居绝|不行|不要|不药|取消|算了|不给|别给|否|不|(?:不要|不药|别|不)(?:始终|一直|总是|永久|失终|世终|一职)?(?:允许|允需|运许|云许|永许|同意|同义|同译|批准|批转|放行|放型|通过|准许|给)|(?:don'?t|do not) (?:always )?(?:allow|approve)|deny|reject|cancel|no)$/.test(phrase)) return 'deny'
  if (/^(?:本次(?:会话|绘画|对话)(?:允许|允需|运许|云许)|这次都(?:允许|允需|运许|云许)|allow session)$/.test(phrase)) return 'session'
  if (/^(?:(?:始终|一直|总是|永久|失终|世终|一职)(?:允许|允需|运许|云许|永许)|always allow|allow always)$/.test(phrase)) return 'allow_persistent'
  if (/^(?:允许|允需|运许|云许|永许|同意|同义|同译|批准|批转|通过|放行|放型|可以|好的|好|确认|行|准许|allow|approve|yes|ok|confirm)$/.test(phrase)) return 'allow'
}

export function normalize(event, request) {
  if (event === 'approval/request') return {
    kind: 'tool', title: request.toolName, detail: request.displayReason?.zh ?? request.reason ?? request.toolName,
    options: [{ id: 'allowed-once', label: '允许一次', role: 'allow' }, { id: 'rejected', label: '拒绝', role: 'deny' }],
    answer: id => id,
  }
  if (event !== 'user-questions/request' || request.questions?.length !== 1 || request.wait) return
  const [q] = request.questions, i = q.intent
  if (i?.kind !== 'approval' || q.multiSelect) return
  const labels = new Map([[i.approve, [i.display?.approve?.zh ?? i.approve, 'allow']], [i.reject, ['拒绝', 'deny']]])
  if (i.remember) {
    labels.set(i.remember.approve, ['始终允许', 'allow_persistent'])
    labels.set(i.remember.reject, ['始终拒绝', 'other']) // click only; never widen a spoken denial
  }
  if (labels.size !== q.options.length || !q.options.every(o => labels.has(o.label))) return
  return {
    kind: q.id, title: i.display?.question?.zh ?? q.question, detail: i.display?.detail?.zh ?? q.detail ?? '',
    target: i.subject?.name,
    options: q.options.map(({ label: id }) => ({ id, label: labels.get(id)[0], role: labels.get(id)[1] })),
    answer: id => ({ answers: [{ id: q.id, selected: [id] }] }),
  }
}
