// Context-aware ASR post-correction for dictation across DSH sessions.
// Collects real-time session context (active app IDs/display names, window titles,
// recent screen OCR terms, session title, and recent user/assistant turns) and runs
// a fast low-effort DSH LLM pass with a strict timeout and anti-hallucination guard.
// Never used for approval decisions.

const SYSTEM_PROMPT = [
  '你是编程、聊天与桌面操控场景的语音识别（ASR）实时纠错器。请结合当前活跃应用、窗口、屏幕词与最近对话，仅修正输入语音转写中明显的同音错字、近音错词、中英混说误识以及专有名词和界面术语。',
  '规则：',
  '1. 严格保持说话人的原意、语气和语序，绝不扩写、绝不回答、绝不解释、绝不添加新指令。',
  '2. 若原文已经是通顺合理的表达（例如「直接看一下视频」），严禁强行替换成历史或无关应用名。',
  '3. 只有在当前实时上下文明确支撑时才替换应用名或近音词；若原文已正确或无法确定，原样返回。',
  '4. 只输出修正后的纯文本一行，不要加引号、前缀、Markdown 或任何说明。',
].join('\n')

const KNOWN_APPS = new Map([
  ['dev.zed.zed', 'Zed'],
  ['com.apple.freeform', '无边记 (Freeform)'],
  ['com.apple.calculator', '计算器 (Calculator)'],
  ['com.apple.notes', '备忘录 (Notes)'],
  ['com.apple.safari', 'Safari'],
  ['com.google.chrome', 'Chrome'],
  ['com.electron.lark', '飞书 (Feishu)'],
  ['com.bytedance.lark', '飞书 (Feishu)'],
  ['com.microsoft.vscode', 'VS Code'],
  ['com.apple.finder', 'Finder'],
])

export function friendlyAppName(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  const known = KNOWN_APPS.get(value.toLowerCase())
  if (known) return known
  if (value.includes('.') && !value.includes(' ')) {
    const tail = value.split('.').filter(Boolean).at(-1)
    if (tail) return tail
  }
  return value.slice(0, 60)
}

export function normalizeSpeech(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '')
}

function sanitizeOutput(raw, candidate) {
  if (typeof candidate !== 'string') return raw
  const line = candidate.split(/\r?\n/u).map(s => s.trim()).find(Boolean) ?? ''
  const unwrapped = line.replace(/^[「“"'`]+|[」”"'`]+$/gu, '').trim()
  const clean = normalizeSpeech(unwrapped)
  if (!clean) return raw
  // Reject explanatory/conversational hallucinations that balloon beyond a correction.
  if (clean.length > Math.max(Math.ceil(raw.length * 1.8) + 8, 40)) return raw
  if (/^(?:好的|明白|收到|当然|请问|修正后|纠正后|输出)[:：，, ]/u.test(clean) && !/^(?:好的|明白|收到|当然|请问)/u.test(raw)) {
    return raw
  }
  return clean
}

function selectFastestEffort(modelInfo) {
  const efforts = modelInfo?.reasoning?.efforts ?? []
  const off = efforts.find(e => e.id === 'off' || e.id === 'none')
  return (off ?? efforts[0])?.id
}

async function resolveRoute(ctx, agent) {
  const llm = ctx.get('llm')
  if (!llm?.prepareCall) return
  if (typeof llm.isModelInCatalog === 'function') {
    try {
      if (await llm.isModelInCatalog('deepseek-official', 'deepseek-flash')) {
        return { provider: 'deepseek-official', model: 'deepseek-flash' }
      }
    } catch {}
  }
  const current = agent?.model?.current?.()
  if (current?.provider && current?.model) return { provider: current.provider, model: current.model }
  const defaults = ctx.get('agentDefaultModel')?.currentSelection?.()
  if (defaults?.provider && defaults?.model) return { provider: defaults.provider, model: defaults.model }
}

function extractTerms(result) {
  const items = result?.value?.items ?? result?.value?.ocr
  if (!Array.isArray(items)) return []
  const seen = new Set(), out = []
  for (const item of items) {
    const t = typeof item?.text === 'string' ? item.text.trim() : ''
    if (!t || t.length > 24 || seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (out.length >= 16) break
  }
  return out
}

function pushUniqueApp(list, name, now, max) {
  const clean = String(name ?? '').trim()
  if (!clean) return
  const idx = list.findIndex(item => item.name === clean)
  if (idx >= 0) list.splice(idx, 1)
  list.push({ name: clean, at: now })
  if (list.length > max) list.shift()
}

function pushLimited(list, value, max, maxChars) {
  const clean = normalizeSpeech(value)
  if (!clean) return
  const clipped = clean.slice(0, maxChars)
  if (list.at(-1) === clipped) return
  list.push(clipped)
  if (list.length > max) list.shift()
}

function extractMessageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join(' ')
}

function foldSessionEvent(entry, event) {
  if (!entry || !event) return
  const { type, data } = event
  if (type === 'session/title' && typeof data?.title === 'string' && data.title.trim()) {
    entry.sessionTitle = data.title.trim().slice(0, 80)
  } else if (type === 'user/message') {
    if (data?.source?.kind === 'runtime-context') return
    const text = extractMessageText(data?.content ?? event.text)
    if (!text || text.includes('<system-reminder>')) return
    pushLimited(entry.recentUser, text, 4, 80)
  } else if (type === 'assistant/message') {
    const text = extractMessageText(data?.message?.content ?? data?.content)
    if (text) pushLimited(entry.recentAssistant, text, 2, 100)
  }
}

export function createAsrCorrector(ctx, settings, { timeoutMs = 2200, cooldownMs = 120000, appTtlMs = 180000, now = () => Date.now() } = {}) {
  const memory = new WeakMap()
  let retryAt = 0

  function stateFor(agent) {
    if (!agent) return
    let entry = memory.get(agent)
    if (!entry) {
      entry = { apps: [], window: undefined, sessionTitle: undefined, recentUser: [], recentAssistant: [], screenTerms: [], seeded: false }
      memory.set(agent, entry)
    }
    return entry
  }

  function noteApp(entry, rawName) {
    const name = friendlyAppName(rawName)
    if (name) pushUniqueApp(entry.apps, name, now(), 3)
  }

  function dropApp(entry, rawName) {
    const name = friendlyAppName(rawName)
    if (!name) return
    const idx = entry.apps.findIndex(item => item.name === name)
    if (idx >= 0) entry.apps.splice(idx, 1)
  }

  ctx.on('cua/operation-submit', event => {
    const agent = event?.sessionId ? ctx.agents?.get?.(event.sessionId) : undefined
    const entry = stateFor(agent)
    if (!entry || !event?.target) return
    const { appName, appId, bundleId, windowTitle, title } = event.target
    const rawApp = appName || appId || bundleId
    if (event.method === 'quitApp' || event.method === 'quit') {
      if (rawApp) dropApp(entry, rawApp)
      return
    }
    if (rawApp) noteApp(entry, rawApp)
    if (windowTitle) entry.window = String(windowTitle).slice(0, 80)
    else if (title) entry.window = String(title).slice(0, 80)
  })

  ctx.on('session/event', (session, event) => {
    const agent = session?.id ? ctx.agents?.get?.(session.id) : undefined
    const entry = stateFor(agent)
    if (entry) foldSessionEvent(entry, event)
  })

  ctx.on('tools/result', (exec, result) => {
    if (!exec?.agent || result?.isError) return
    const entry = stateFor(exec.agent)
    if (!entry) return
    if (exec.name === 'cua') {
      const method = exec.arguments?.method
      if (method === 'getApp' && result.value) {
        noteApp(entry, result.value.displayName || result.value.id || exec.arguments?.params?.selector)
      } else if (method === 'listWindows' && Array.isArray(result.value)) {
        const win = result.value.find(w => w?.isOnScreen && (w.bounds?.height ?? 100) > 40) ?? result.value[0]
        if (win?.appName) noteApp(entry, win.appName)
        if (win?.title) entry.window = String(win.title).slice(0, 80)
      }
      return
    }
    if (['cua_ocr', 'cua_run_plan'].includes(exec.name)) {
      const terms = extractTerms(result)
      if (terms.length) entry.screenTerms = terms
    }
  })

  async function ensureSeeded(agent, entry) {
    if (!entry || entry.seeded) return
    entry.seeded = true
    const session = agent?.session
    if (typeof session?.readEvents !== 'function') return
    try {
      const end = Number.isFinite(session.seq) ? session.seq : undefined
      const start = end !== undefined ? Math.max(0, end - 40) : 0
      const events = await session.readEvents(start, end)
      if (!Array.isArray(events)) return
      for (const event of events) foldSessionEvent(entry, event)
    } catch {}
  }

  function record(agent, text) {
    const entry = stateFor(agent)
    if (entry) pushLimited(entry.recentUser, text, 4, 80)
  }

  function contextFor(agent) {
    const entry = agent ? memory.get(agent) : undefined
    const title = entry?.sessionTitle ?? (typeof agent?.session?.title === 'string' ? agent.session.title.slice(0, 80) : undefined)
    const cutoff = now() - appTtlMs
    const activeApps = entry ? entry.apps.filter(item => item.at >= cutoff).map(item => item.name) : []
    return {
      ...activeApps.length && { apps: activeApps },
      ...entry?.window && { window: entry.window },
      ...title && { session: title },
      ...entry?.recentUser?.length && { recentUser: [...entry.recentUser] },
      ...entry?.recentAssistant?.length && { recentAssistant: [...entry.recentAssistant] },
      ...entry?.screenTerms?.length && { screenTerms: [...entry.screenTerms] },
    }
  }

  async function correct(agent, rawText, signal) {
    const raw = normalizeSpeech(rawText)
    if (!raw || raw.length < 2) return raw
    if (settings().voiceCorrection === false) return raw
    if (retryAt > Date.now()) return raw
    const llm = ctx.get('llm')
    if (!llm?.prepareCall) return raw

    const route = await resolveRoute(ctx, agent)
    if (!route) return raw

    const entry = stateFor(agent)
    await ensureSeeded(agent, entry)

    const deadline = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
    try {
      const payload = { raw, ...contextFor(agent) }
      const call = await llm.prepareCall(
        { ...route, maxTokens: 120 },
        combined,
        (controls, modelInfo) => {
          const effort = selectFastestEffort(modelInfo)
          return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
        },
      )
      const options = {
        ...call.config,
        messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(payload) }] }],
        system: SYSTEM_PROMPT,
        ...agent?.id && { sessionId: agent.id },
        purpose: 'asr-correction',
        signal: combined,
      }
      let out = '', finishedOk = true
      for await (const chunk of call.stream(options)) {
        combined.throwIfAborted()
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
        else if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && !out && typeof chunk.block.text === 'string') {
          out = chunk.block.text
        } else if (chunk?.type === 'finish' && !['stop', 'max-tokens'].includes(chunk.reason?.kind)) {
          finishedOk = false
        }
      }
      if (!finishedOk) return raw
      return sanitizeOutput(raw, out)
    } catch (err) {
      if (signal?.aborted) throw err
      if (!deadline.aborted) retryAt = Date.now() + cooldownMs
      return raw
    }
  }

  return { correct, record, contextFor }
}
