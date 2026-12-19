import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DEFAULT_MEMORY_PATH = join(homedir(), '.dsh', 'voice-enhance', 'ime-memory.json')
const MAX_HISTORY = 80
const MAX_LEXICON = 300
const MAX_CORRECTIONS = 120
const RECENT_TTL_MS = 10 * 60 * 1000

const ENGLISH_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have', 'has', 'had', 'your', 'just',
  'will', 'not', 'are', 'was', 'were', 'can', 'you', 'but', 'all', 'one', 'two', 'out', 'use',
  'how', 'now', 'get', 'got', 'let', 'too', 'yes', 'hey', 'its', 'our', 'their', 'them', 'then',
  'than', 'into', 'onto', 'over', 'some', 'more', 'very', 'what', 'when', 'where', 'which', 'who',
  'why', 'been', 'being', 'does', 'did', 'done', 'here', 'there', 'only', 'also', 'well', 'much',
  'like', 'make', 'made', 'need', 'want', 'know', 'think', 'good', 'okay', 'sure', 'please', 'thanks',
])

const FILLER_ONLY = /^[\s，,。\.!！?？;；:：、\-—~嗯呃啊哦呀呢吧哈嘛哎那个就是然后其实所以因为的话]+$/u

function appKeyOf(live = {}) {
  const key = String(live.bundleId || live.appName || '').trim().toLowerCase()
  return key || 'global'
}

function cleanTerm(raw) {
  return String(raw ?? '').trim().replace(/^[\s"'`“”‘’()（）[\]【】,，.。:：;；!?！？]+|[\s"'`“”‘’()（）[\]【】,，.。:：;；!?！？]+$/g, '')
}

export function extractTerms(text, live = {}) {
  const found = new Map()
  const add = term => {
    const cleaned = cleanTerm(term)
    if (!cleaned || cleaned.length < 2 || cleaned.length > 36) return
    const lower = cleaned.toLowerCase()
    if (/^[a-z]+$/.test(lower) && (lower.length < 3 || ENGLISH_STOPWORDS.has(lower))) return
    if (/^\d+$/.test(cleaned)) return
    if (!found.has(lower)) found.set(lower, cleaned)
  }

  // 1. Technical / English / mixed identifiers (DeepSeek, Qwen3-ASR, VoiceCapture, sherpa-onnx, etc.)
  for (const m of String(text ?? '').matchAll(/[A-Za-z][A-Za-z0-9._/+:-]{1,31}|[\u4e00-\u9fff]{1,4}[A-Za-z0-9]{1,12}|[A-Za-z]{1,12}[\u4e00-\u9fff]{1,4}/g)) {
    add(m[0])
  }

  // 2. CJK terms confirmed by both visible screen/window text and the dictated output (names, projects, UI nouns)
  const contextText = [live.windowTitle, ...(live.screenLines ?? [])].filter(Boolean).join('\n')
  if (contextText && text) {
    const cjkCandidates = new Set()
    for (const m of contextText.matchAll(/[\u4e00-\u9fff]{2,6}/g)) cjkCandidates.add(m[0])
    for (const cand of cjkCandidates) {
      if (text.includes(cand) && !FILLER_ONLY.test(cand)) add(cand)
    }
  }

  return [...found.values()].slice(0, 12)
}

export function extractCorrectionPair(rawText, finalText) {
  const raw = String(rawText ?? '').trim()
  const fin = String(finalText ?? '').trim()
  if (!raw || !fin || raw === fin) return null

  const stripPunct = s => s.replace(/[\s，,。\.!！?？;；:：、]+$/u, '')
  const a = stripPunct(raw)
  const b = stripPunct(fin)
  if (!a || !b || a === b) return null

  let start = 0
  const minLen = Math.min(a.length, b.length)
  while (start < minLen && a[start] === b[start]) start++

  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }

  const wrong = cleanTerm(a.slice(start, endA))
  const right = cleanTerm(b.slice(start, endB))
  if (!wrong || !right || wrong === right) return null
  if (wrong.length > 10 || right.length > 16) return null
  if (FILLER_ONLY.test(wrong) || FILLER_ONLY.test(right)) return null
  // Skip pure filler deletion or huge rewrites; keep compact homophone / proper-noun / casing fixes.
  if (right.length > wrong.length * 4 + 4 || wrong.length > right.length * 4 + 4) return null
  return { wrong, right }
}

function scoreRecency(ts, now) {
  const ageHours = Math.max(0, (now - (ts || 0)) / 3600000)
  return 12 / (1 + ageHours / 24)
}

export function createImeMemory({
  memoryPath = process.env.VOICE_ENHANCE_IME_MEMORY_PATH ?? DEFAULT_MEMORY_PATH,
  persist = true,
  now = () => Date.now(),
} = {}) {
  let state = { version: 1, history: [], lexicon: [], corrections: [] }

  function load() {
    if (!persist || !memoryPath || !existsSync(memoryPath)) return
    try {
      const parsed = JSON.parse(readFileSync(memoryPath, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        state = {
          version: 1,
          history: Array.isArray(parsed.history) ? parsed.history.slice(-MAX_HISTORY) : [],
          lexicon: Array.isArray(parsed.lexicon) ? parsed.lexicon.slice(0, MAX_LEXICON) : [],
          corrections: Array.isArray(parsed.corrections) ? parsed.corrections.slice(0, MAX_CORRECTIONS) : [],
        }
      }
    } catch {}
  }

  function save() {
    if (!persist || !memoryPath) return
    try {
      mkdirSync(dirname(memoryPath), { recursive: true })
      const tmp = `${memoryPath}.tmp`
      writeFileSync(tmp, JSON.stringify(state), 'utf8')
      renameSync(tmp, memoryPath)
    } catch {}
  }

  load()

  function upsertTerm(term, appKey, ts, { pinned = false, weight = 1 } = {}) {
    const cleaned = cleanTerm(term)
    if (!cleaned || cleaned.length < 2 || cleaned.length > 36) return null
    const lower = cleaned.toLowerCase()
    let entry = state.lexicon.find(x => x.term.toLowerCase() === lower)
    if (entry) {
      entry.term = cleaned // Keep latest capitalization (e.g. DeepSeek, Qwen3)
      entry.count = (entry.count || 0) + weight
      entry.lastUsedAt = ts
      if (pinned) entry.pinned = true
      entry.apps = entry.apps || {}
      if (appKey) entry.apps[appKey] = (entry.apps[appKey] || 0) + weight
    } else {
      entry = {
        term: cleaned,
        count: pinned ? Math.max(5, weight) : weight,
        pinned: Boolean(pinned),
        lastUsedAt: ts,
        apps: appKey ? { [appKey]: weight } : {},
      }
      state.lexicon.push(entry)
    }
    if (state.lexicon.length > MAX_LEXICON) {
      state.lexicon.sort((a, b) =>
        ((b.pinned ? 1000 : 0) + b.count * 3 + scoreRecency(b.lastUsedAt, ts))
        - ((a.pinned ? 1000 : 0) + a.count * 3 + scoreRecency(a.lastUsedAt, ts)),
      )
      state.lexicon.length = MAX_LEXICON
    }
    return entry
  }

  function record({ text, rawText = '', mode = 'dictation', live = {}, speakerScore = null, learn = true } = {}) {
    const clean = String(text ?? '').trim()
    if (!clean || live?.isSecureField) return
    const ts = now()
    const appName = String(live?.appName || (mode === 'agent' ? 'DeepSeek Harness' : '')).trim()
    const bundleId = String(live?.bundleId || '').trim()
    const appKey = appKeyOf({ appName, bundleId })

    state.history.push({
      id: randomUUID().slice(0, 8),
      text: clean,
      rawText: String(rawText ?? '').trim(),
      mode,
      appName,
      bundleId,
      createdAt: ts,
      ...(speakerScore != null && { speakerScore }),
    })
    if (state.history.length > MAX_HISTORY) state.history = state.history.slice(-MAX_HISTORY)

    if (learn) {
      for (const term of extractTerms(clean, live)) {
        upsertTerm(term, appKey, ts)
      }
      if (mode === 'dictation' && rawText) {
        const pair = extractCorrectionPair(rawText, clean)
        if (pair) {
          let existing = state.corrections.find(c => c.wrong.toLowerCase() === pair.wrong.toLowerCase())
          if (existing) {
            existing.right = pair.right
            existing.count = (existing.count || 0) + 1
            existing.lastUsedAt = ts
          } else {
            state.corrections.push({ wrong: pair.wrong, right: pair.right, count: 1, lastUsedAt: ts })
          }
          upsertTerm(pair.right, appKey, ts, { weight: 2 })
          if (state.corrections.length > MAX_CORRECTIONS) {
            state.corrections.sort((a, b) =>
              (b.count * 4 + scoreRecency(b.lastUsedAt, ts)) - (a.count * 4 + scoreRecency(a.lastUsedAt, ts)),
            )
            state.corrections.length = MAX_CORRECTIONS
          }
        }
      }
    }
    save()
  }

  function contextFor(live = {}, { enabled = true } = {}) {
    if (!enabled || live?.isSecureField) {
      return { recentHistory: [], personalTerms: [], knownFixes: [] }
    }
    const ts = now()
    const appKey = appKeyOf(live)

    // 1. Short-term same-app rolling history (last 4 entries within 10 minutes, capped ~280 chars)
    const sameApp = state.history.filter(h =>
      h.mode !== 'rewrite'
      && (ts - h.createdAt) <= RECENT_TTL_MS
      && appKeyOf(h) === appKey,
    )
    const recentHistory = []
    let chars = 0
    for (let i = sameApp.length - 1; i >= 0 && recentHistory.length < 4; i--) {
      const snippet = sameApp[i].text.slice(0, 120)
      if (chars + snippet.length > 280 && recentHistory.length > 0) break
      recentHistory.unshift(snippet)
      chars += snippet.length
    }

    // 2. Ranked personal terms blending pinned + current-app affinity + global frequency + recency
    const personalTerms = [...state.lexicon]
      .sort((a, b) => {
        const scoreA = (a.pinned ? 100 : 0) + (a.apps?.[appKey] || 0) * 6 + a.count * 2 + scoreRecency(a.lastUsedAt, ts)
        const scoreB = (b.pinned ? 100 : 0) + (b.apps?.[appKey] || 0) * 6 + b.count * 2 + scoreRecency(b.lastUsedAt, ts)
        return scoreB - scoreA
      })
      .slice(0, 18)
      .map(x => x.term)

    // 3. Top recurring ASR misrecognition -> correction pairs
    const knownFixes = [...state.corrections]
      .sort((a, b) => (b.count * 4 + scoreRecency(b.lastUsedAt, ts)) - (a.count * 4 + scoreRecency(a.lastUsedAt, ts)))
      .slice(0, 10)
      .map(c => `${c.wrong}→${c.right}`)

    return { recentHistory, personalTerms, knownFixes }
  }

  function addTerm(term) {
    const entry = upsertTerm(term, 'global', now(), { pinned: true, weight: 5 })
    if (!entry) throw new TypeError('Invalid vocabulary term (2–36 chars)')
    save()
    return snapshot()
  }

  function removeTerm(term) {
    const lower = String(term ?? '').trim().toLowerCase()
    state.lexicon = state.lexicon.filter(x => x.term.toLowerCase() !== lower)
    save()
    return snapshot()
  }

  function clearHistory() {
    state.history = []
    save()
    return snapshot()
  }

  function clearMemory() {
    state = { version: 1, history: [], lexicon: [], corrections: [] }
    save()
    return snapshot()
  }

  function snapshot() {
    const ts = now()
    const topTerms = [...state.lexicon]
      .sort((a, b) => ((b.pinned ? 100 : 0) + b.count * 2 + scoreRecency(b.lastUsedAt, ts))
        - ((a.pinned ? 100 : 0) + a.count * 2 + scoreRecency(a.lastUsedAt, ts)))
      .slice(0, 24)
      .map(x => ({ term: x.term, count: x.count, pinned: Boolean(x.pinned) }))
    return {
      history: state.history.slice(-20).reverse(),
      totalHistory: state.history.length,
      termCount: state.lexicon.length,
      correctionCount: state.corrections.length,
      topTerms,
    }
  }

  return { record, contextFor, addTerm, removeTerm, clearHistory, clearMemory, snapshot }
}
