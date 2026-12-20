import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DEFAULT_MEMORY_PATH = join(homedir(), '.dsh', 'voice-enhance', 'ime-memory.json')
const MAX_HISTORY = 80
const MAX_LEXICON = 300
const MAX_CORRECTIONS = 120
const MAX_REPLACEMENTS = 100
const MAX_SNIPPETS = 60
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
const COMMON_CJK_CHAR = new Set(['的', '了', '是', '在', '有', '和', '与', '我', '你', '他', '她', '它', '这', '那', '不', '人', '一', '个', '上', '下', '中', '大', '小', '来', '去', '要', '会', '可', '以', '就', '都', '也', '把', '给', '到', '说', '看', '做', '用', '好'])

export function fuzzyPinyinSyllable(syl) {
  let s = String(syl ?? '').trim().toLowerCase()
  if (!s) return ''
  if (s.startsWith('zh')) s = `z${s.slice(2)}`
  else if (s.startsWith('ch')) s = `c${s.slice(2)}`
  else if (s.startsWith('sh')) s = `s${s.slice(2)}`
  else if (s.startsWith('l')) s = `n${s.slice(1)}`
  if (s.endsWith('ang')) s = `${s.slice(0, -3)}an`
  else if (s.endsWith('eng')) s = `${s.slice(0, -3)}en`
  else if (s.endsWith('ing')) s = `${s.slice(0, -3)}in`
  return s
}

function asciiBigramsOf(norm) {
  const set = new Set()
  for (let i = 0; i < norm.length - 1; i++) set.add(norm.slice(i, i + 2))
  return set
}

function diceSimilarity(a, b) {
  if (!a.size || !b.size) return 0
  let hit = 0
  for (const bg of a) if (b.has(bg)) hit++
  return (2 * hit) / (a.size + b.size)
}

function indexTermCandidate(term, { weight = 1, reading = '', pinned = false, baseScore = 0 } = {}) {
  const lower = term.toLowerCase()
  const cjkChars = term.match(/[\u4e00-\u9fff]/g) || []
  const asciiNorm = lower.replace(/[^a-z0-9]/g, '')
  const rawSyllables = reading ? reading.split(/\s+/).filter(Boolean) : []
  const fuzzySyllables = rawSyllables.length === cjkChars.length && cjkChars.length >= 2
    ? rawSyllables.map(fuzzyPinyinSyllable)
    : null
  return {
    term,
    lower,
    weight,
    pinned,
    baseScore,
    cjkChars,
    fuzzySyllables,
    asciiNorm,
    asciiBigrams: asciiNorm.length >= 3 ? asciiBigramsOf(asciiNorm) : null,
  }
}

function prepareUtterance(utterance, charPinyinMap) {
  const raw = String(utterance ?? '')
  const lower = raw.toLowerCase()
  const cjkChars = raw.match(/[\u4e00-\u9fff]/g) || []
  const cjkCharSet = new Set(cjkChars)
  const cjkBigrams = new Set()
  for (let i = 0; i < cjkChars.length - 1; i++) cjkBigrams.add(cjkChars[i] + cjkChars[i + 1])
  const cjkFuzzySets = cjkChars.map(ch => charPinyinMap.get(ch) ?? null)
  const asciiTokens = []
  const seenAscii = new Set()
  for (const m of raw.matchAll(/[A-Za-z][A-Za-z0-9._-]{2,31}/g)) {
    const norm = m[0].toLowerCase().replace(/[^a-z0-9]/g, '')
    if (norm.length < 3 || seenAscii.has(norm)) continue
    seenAscii.add(norm)
    asciiTokens.push({ norm, bigrams: asciiBigramsOf(norm) })
  }
  return { lower, cjkChars, cjkCharSet, cjkBigrams, cjkFuzzySets, asciiTokens }
}

function scoreUtteranceRelevance(cand, utt) {
  let score = 0
  if (utt.lower.includes(cand.lower)) score = 12

  // 1. Mandarin fuzzy pinyin window match (catches homophones like 长裤 -> 仓库)
  if (cand.fuzzySyllables && utt.cjkFuzzySets.length >= cand.fuzzySyllables.length) {
    const L = cand.fuzzySyllables.length
    for (let i = 0; i <= utt.cjkFuzzySets.length - L; i++) {
      let matched = 0
      for (let j = 0; j < L; j++) {
        if (utt.cjkFuzzySets[i + j]?.has(cand.fuzzySyllables[j])) matched++
      }
      if (matched === L) {
        score = Math.max(score, 28)
        break
      }
      if (L >= 3 && matched >= L - 1) score = Math.max(score, 16)
    }
  }

  // 2. CJK bigram / character overlap (catches partial homophones like 充电保 -> 充电宝)
  if (cand.cjkChars.length >= 2 && utt.cjkChars.length >= 2) {
    let bigramHit = false
    for (let i = 0; i < cand.cjkChars.length - 1; i++) {
      if (utt.cjkBigrams.has(cand.cjkChars[i] + cand.cjkChars[i + 1])) {
        bigramHit = true
        break
      }
    }
    if (bigramHit) {
      score = Math.max(score, 18)
    } else if (cand.cjkChars.length <= 4) {
      let shared = 0
      for (const ch of cand.cjkChars) {
        if (!COMMON_CJK_CHAR.has(ch) && utt.cjkCharSet.has(ch)) shared++
      }
      if (shared >= 2) score = Math.max(score, 15)
      else if (shared === 1) score = Math.max(score, 7)
    }
  }

  // 3. English / mixed technical term fuzzy match (catches OpenLease -> OpenLess, Qwin -> Qwen3)
  if (cand.asciiBigrams && utt.asciiTokens.length) {
    for (const tok of utt.asciiTokens) {
      if (tok.norm === cand.asciiNorm) {
        score = Math.max(score, 26)
        break
      }
      if (tok.norm.length >= 3 && (cand.asciiNorm.startsWith(tok.norm) || tok.norm.startsWith(cand.asciiNorm))) {
        score = Math.max(score, 20)
      } else {
        const sim = diceSimilarity(tok.bigrams, cand.asciiBigrams)
        if (sim >= 0.5) score = Math.max(score, Math.round(sim * 26))
      }
    }
  }

  return score
}

function appKeyOf(live = {}) {
  const key = String(live.bundleId || live.appName || '').trim().toLowerCase()
  return key || 'global'
}

function cleanTerm(raw) {
  return String(raw ?? '').trim().replace(/^[\s"'`“”‘’()（）[\]【】,，.。:：;；!?！？]+|[\s"'`“”‘’()（）[\]【】,，.。:：;；!?！？]+$/g, '')
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeTrigger(raw) {
  return String(raw ?? '').trim().replace(/^[\s，,。\.!！?？;；:：、]+|[\s，,。\.!！?？;；:：、]+$/gu, '').replace(/\s+/g, ' ').toLowerCase()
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
  let state = { version: 1, history: [], lexicon: [], corrections: [], replacements: [], snippets: [] }
  let externalLexicon = []
  let charPinyinMap = new Map()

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
          replacements: Array.isArray(parsed.replacements) ? parsed.replacements.slice(0, MAX_REPLACEMENTS) : [],
          snippets: Array.isArray(parsed.snippets) ? parsed.snippets.slice(0, MAX_SNIPPETS) : [],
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

  function contextFor(live = {}, { enabled = true, utterance = '' } = {}) {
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

    // 2. Build merged candidate pool (local voice lexicon + synced Rime/Fcitx5 lexicon)
    const pool = new Map()
    for (const x of state.lexicon) {
      const baseScore = (x.pinned ? 100 : 0) + (x.apps?.[appKey] || 0) * 6 + x.count * 2 + scoreRecency(x.lastUsedAt, ts)
      pool.set(x.term.toLowerCase(), indexTermCandidate(x.term, { weight: x.count || 1, pinned: Boolean(x.pinned), baseScore }))
    }
    for (const ext of externalLexicon) {
      const key = ext.lower
      const extScore = Math.min(35, 4 + Math.log2(1 + (ext.weight || 1)) * 6)
      const prev = pool.get(key)
      if (prev) {
        prev.baseScore += extScore * 0.5
        if (!prev.fuzzySyllables && ext.fuzzySyllables) prev.fuzzySyllables = ext.fuzzySyllables
      } else {
        pool.set(key, { ...ext, baseScore: extScore })
      }
    }

    let personalTerms
    const cleanUtt = String(utterance ?? '').trim()
    if (cleanUtt) {
      // Dynamic per-utterance recall (<0.5ms): up to 10 phonetically/lexically matched terms + up to 6 core anchors (<=16 total)
      const utt = prepareUtterance(cleanUtt, charPinyinMap)
      const matched = []
      const anchors = []
      for (const cand of pool.values()) {
        const rel = scoreUtteranceRelevance(cand, utt)
        if (rel >= 7) {
          matched.push({ term: cand.term, score: rel * 2 + Math.min(12, Math.log2(1 + cand.weight) * 3) + (cand.pinned ? 6 : 0) })
        }
        anchors.push(cand)
      }
      matched.sort((a, b) => b.score - a.score)
      anchors.sort((a, b) => b.baseScore - a.baseScore)

      const picked = []
      const seen = new Set()
      for (const m of matched.slice(0, 10)) {
        const k = m.term.toLowerCase()
        if (!seen.has(k)) { seen.add(k); picked.push(m.term) }
      }
      const anchorCap = Math.min(6, 16 - picked.length)
      let addedAnchors = 0
      for (const a of anchors) {
        if (addedAnchors >= anchorCap || picked.length >= 16) break
        const k = a.lower
        if (seen.has(k)) continue
        seen.add(k)
        picked.push(a.term)
        addedAnchors++
      }
      personalTerms = picked
    } else {
      // Pre-ASR compact hotword budget: strictly top 12 (matches buildContextPrompt cap)
      personalTerms = [...pool.values()]
        .sort((a, b) => b.baseScore - a.baseScore)
        .slice(0, 12)
        .map(x => x.term)
    }

    // 3. Top recurring ASR misrecognition -> correction pairs (user hard rules first)
    const explicitFixes = state.replacements.slice(0, 12).map(r => `${r.wrong}→${r.right}`)
    const learnedFixes = [...state.corrections]
      .sort((a, b) => (b.count * 4 + scoreRecency(b.lastUsedAt, ts)) - (a.count * 4 + scoreRecency(a.lastUsedAt, ts)))
      .slice(0, 10)
      .map(c => `${c.wrong}→${c.right}`)
    const knownFixes = [...new Set([...explicitFixes, ...learnedFixes])].slice(0, 14)

    return { recentHistory, personalTerms, knownFixes }
  }

  function applyReplacements(text) {
    let out = String(text ?? '')
    if (!out || !state.replacements.length) return out
    const ordered = [...state.replacements].sort((a, b) => b.wrong.length - a.wrong.length)
    for (const rule of ordered) {
      if (!rule?.wrong || !rule?.right) continue
      const escaped = escapeRegExp(rule.wrong)
      // ASCII word boundaries allow matching inside Chinese sentences ("看下OpenLease项目")
      // while avoiding partial matches inside longer English identifiers ("MyOpenLeaseApp").
      const pattern = /^[A-Za-z0-9_-]+$/.test(rule.wrong)
        ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi')
        : new RegExp(escaped, 'gi')
      out = out.replace(pattern, () => rule.right)
    }
    return out
  }

  function matchSnippet(spoken) {
    const key = normalizeTrigger(spoken)
    if (!key || !state.snippets.length) return null
    const found = state.snippets.find(s => normalizeTrigger(s.trigger) === key)
    return found ? found.content : null
  }

  function addReplacement(wrong, right) {
    const w = String(wrong ?? '').trim()
    const r = String(right ?? '').trim()
    if (!w || w.length > 40) throw new TypeError('Invalid replacement source (1–40 chars)')
    if (!r || r.length > 80) throw new TypeError('Invalid replacement target (1–80 chars)')
    if (w === r) throw new TypeError('Replacement source and target must differ')
    const ts = now()
    const existing = state.replacements.find(x => x.wrong.toLowerCase() === w.toLowerCase())
    if (existing) {
      existing.wrong = w
      existing.right = r
      existing.updatedAt = ts
    } else {
      state.replacements.unshift({ id: randomUUID().slice(0, 8), wrong: w, right: r, createdAt: ts })
      if (state.replacements.length > MAX_REPLACEMENTS) state.replacements.length = MAX_REPLACEMENTS
    }
    upsertTerm(r, 'global', ts, { pinned: true, weight: 5 })
    save()
    return snapshot()
  }

  function removeReplacement(idOrWrong) {
    const needle = String(idOrWrong ?? '').trim().toLowerCase()
    state.replacements = state.replacements.filter(x => x.id.toLowerCase() !== needle && x.wrong.toLowerCase() !== needle)
    save()
    return snapshot()
  }

  function addSnippet(trigger, content) {
    const trig = String(trigger ?? '').trim()
    const body = String(content ?? '').trim()
    const norm = normalizeTrigger(trig)
    if (!norm || trig.length < 2 || trig.length > 30) throw new TypeError('Invalid snippet trigger (2–30 chars)')
    if (!body || body.length > 1000) throw new TypeError('Invalid snippet content (1–1000 chars)')
    const ts = now()
    const existing = state.snippets.find(x => normalizeTrigger(x.trigger) === norm)
    if (existing) {
      existing.trigger = trig
      existing.content = body
      existing.updatedAt = ts
    } else {
      state.snippets.unshift({ id: randomUUID().slice(0, 8), trigger: trig, content: body, createdAt: ts })
      if (state.snippets.length > MAX_SNIPPETS) state.snippets.length = MAX_SNIPPETS
    }
    upsertTerm(trig, 'global', ts, { pinned: true, weight: 3 })
    save()
    return snapshot()
  }

  function removeSnippet(idOrTrigger) {
    const needle = String(idOrTrigger ?? '').trim().toLowerCase()
    const norm = normalizeTrigger(idOrTrigger)
    state.snippets = state.snippets.filter(x => x.id.toLowerCase() !== needle && normalizeTrigger(x.trigger) !== norm)
    save()
    return snapshot()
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
    // Reset auto-learned history, lexicon & corrections while preserving explicit user replacement rules & snippets.
    state = { version: 1, history: [], lexicon: [], corrections: [], replacements: state.replacements, snippets: state.snippets }
    save()
    return snapshot()
  }

  function syncExternalTerms(entries = []) {
    const next = []
    const seen = new Set()
    const nextPinyin = new Map()
    for (const item of Array.isArray(entries) ? entries : []) {
      const cleaned = cleanTerm(item?.term ?? item)
      if (!cleaned || cleaned.length < 2 || cleaned.length > 36) continue
      const low = cleaned.toLowerCase()
      if (seen.has(low)) continue
      seen.add(low)
      const reading = typeof item?.reading === 'string' ? item.reading.trim() : ''
      const indexed = indexTermCandidate(cleaned, { weight: Math.max(1, Number(item?.weight) || 1), reading })
      if (indexed.fuzzySyllables) {
        for (let i = 0; i < indexed.cjkChars.length; i++) {
          const ch = indexed.cjkChars[i]
          let set = nextPinyin.get(ch)
          if (!set) { set = new Set(); nextPinyin.set(ch, set) }
          set.add(indexed.fuzzySyllables[i])
        }
      }
      next.push(indexed)
    }
    externalLexicon = next
    charPinyinMap = nextPinyin
    return externalLexicon.length
  }

  function voiceLearnedTerms() {
    return state.lexicon.map(x => ({ term: x.term, count: x.count || 1, pinned: Boolean(x.pinned) }))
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
      syncedTermCount: externalLexicon.length,
      correctionCount: state.corrections.length,
      topTerms,
      syncedPreview: externalLexicon.slice(0, 12).map(x => x.term),
      replacements: state.replacements.map(r => ({ id: r.id, wrong: r.wrong, right: r.right })),
      snippets: state.snippets.map(s => ({ id: s.id, trigger: s.trigger, content: s.content })),
    }
  }

  return {
    record, contextFor, applyReplacements, matchSnippet,
    addTerm, removeTerm, addReplacement, removeReplacement, addSnippet, removeSnippet,
    syncExternalTerms, voiceLearnedTerms,
    clearHistory, clearMemory, snapshot,
  }
}
