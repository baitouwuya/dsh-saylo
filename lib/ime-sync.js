import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const SKIP_RIME_DBS = new Set(['stats', 'sequence', 'tips', 'replacer', 'radical', 'stroke', 'emoji', 'symbols'])

const CJK_STOPWORDS = new Set([
  '没有', '不知道', '对啊', '不就', '帮你', '不是', '可以', '什么', '这个', '那个', '怎么', '为什么',
  '一下', '一个', '一些', '一点', '一样', '一直', '一起', '已经', '因为', '所以', '但是', '如果',
  '然后', '就是', '还是', '比较', '非常', '应该', '需要', '觉得', '感觉', '其实', '时候', '东西',
  '问题', '现在', '今天', '明天', '昨天', '我们', '你们', '他们', '自己', '大家', '这里', '那里',
  '这样', '那样', '这么', '那么', '不会', '不能', '不要', '不用', '不好', '不错', '好的', '是的',
  '真的', '确实', '可能', '大概', '应该', '希望', '喜欢', '知道', '看见', '看看', '出来', '进去',
  '回来', '过去', '开始', '结束', '完成', '继续', '直接', '马上', '刚才', '之前', '之后', '以后',
  '以前', '里面', '外面', '上面', '下面', '前面', '后面', '旁边', '中间', '所有', '全部', '每个',
  '很多', '太少', '太多', '一点点', '差不多', '有没有', '是不是', '能不能', '要不要', '好不好',
])

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have', 'has', 'had', 'your', 'just',
  'will', 'not', 'are', 'was', 'were', 'can', 'you', 'but', 'all', 'one', 'two', 'out', 'use',
  'how', 'now', 'get', 'got', 'let', 'too', 'yes', 'hey', 'its', 'our', 'their', 'them', 'then',
  'than', 'into', 'onto', 'over', 'some', 'more', 'very', 'what', 'when', 'where', 'which', 'who',
  'why', 'been', 'being', 'does', 'did', 'done', 'here', 'there', 'only', 'also', 'well', 'much',
  'like', 'make', 'made', 'need', 'want', 'know', 'think', 'good', 'okay', 'sure', 'please', 'thanks',
])

const SHARED_EXPORT_PATH = join(homedir(), '.dsh', 'voice-enhance', 'saylo-lexicon.txt')

export function isUsefulImeTerm(raw) {
  const term = String(raw ?? '').trim()
  if (!term || term.length < 2 || term.length > 28) return false
  if (/^[\s\d\p{P}\p{S}]+$/u.test(term)) return false
  // Filter single-char or punctuation-polluted entries
  if (/[<>{}[\]|\\`~^@#$%&*=+\r\n\t]/.test(term)) return false
  const hasCjk = /[\u4e00-\u9fff]/.test(term)
  const hasLatin = /[A-Za-z]/.test(term)
  if (!hasCjk && !hasLatin) return false
  if (hasCjk) {
    // Reject overly long sentence-like fragments or generic function words
    if (term.length > 10) return false
    if (CJK_STOPWORDS.has(term)) return false
    // Must contain at least 2 CJK or mixed CJK+Latin
    const cjkCount = (term.match(/[\u4e00-\u9fff]/g) || []).length
    if (cjkCount < 2 && !hasLatin) return false
    return true
  }
  const low = term.toLowerCase()
  if (low.length < 3 || EN_STOPWORDS.has(low)) return false
  return true
}

export function normalizePinyinReading(raw) {
  const clean = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s']/g, ' ')
    .replace(/'/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clean
}

// Parse both `rime_dict_manager -e` (`word\tcode\tcount`) and Rime sync `*.userdb.txt` (`code\tword\tc=2 d=1.8 t=79`)
// plus `custom_phrase.txt` (`word\tcode\tweight`). Preserves normalized pinyin reading for 0ms phonetic recall!
export function parseRimeText(content) {
  const results = new Map()
  const add = (term, weight, reading = '') => {
    if (!isUsefulImeTerm(term)) return
    const key = term.toLowerCase()
    const prev = results.get(key)
    const w = Math.max(1, Number(weight) || 1)
    const normReading = normalizePinyinReading(reading)
    if (!prev) {
      results.set(key, { term, weight: w, ...(normReading ? { reading: normReading } : {}) })
    } else {
      prev.weight = Math.min(200, Math.max(prev.weight, w) + (prev.weight === w ? 0 : 1))
      if (normReading && !prev.reading) prev.reading = normReading
    }
  }

  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const cols = rawLine.split('\t')
    if (cols.length < 2) continue

    const c0 = cols[0].trim()
    const c1 = cols[1].trim()
    const c2 = (cols[2] ?? '').trim()

    // Format A: Rime sync userdb.txt (`code \t word \t c=3 d=2.1 t=88`)
    const metaMatch = c2.match(/\bc=(-?\d+)/)
    if (metaMatch) {
      const count = Number(metaMatch[1])
      if (count <= 0) continue // Negative or zero = deleted/suppressed entry in Rime
      add(c1, count, c0)
      continue
    }

    // Format B: `rime_dict_manager -e` or `custom_phrase.txt` (`word \t code \t count`)
    const num = c2 ? Number(c2) : 1
    if (Number.isFinite(num) && num <= 0) continue
    add(c0, Number.isFinite(num) ? num : 1, c1)
  }

  return [...results.values()]
}

// Parse `libime_history` output (`word\t...` or `wordA wordB\t...`) and `libime_pinyindict -d` (`word pinyin prob`).
export function parseLibimeText(content) {
  const results = new Map()
  const add = (term, weight = 1, reading = '') => {
    if (!isUsefulImeTerm(term)) return
    const key = term.toLowerCase()
    const prev = results.get(key)
    const normReading = normalizePinyinReading(reading)
    if (prev) {
      prev.weight = Math.min(200, prev.weight + weight)
      if (normReading && !prev.reading) prev.reading = normReading
    } else {
      results.set(key, { term, weight, ...(normReading ? { reading: normReading } : {}) })
    }
  }

  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const tabParts = line.split('\t')
    const head = tabParts[0].trim()
    if (!head) continue
    const tokens = head.split(/\s+/)
    // Format from libime_pinyindict: `word chong'dian'bao 0.01`
    if (tokens.length >= 2 && tokens[1].includes("'")) {
      add(tokens[0], 1, tokens[1])
      continue
    }
    for (const token of tokens) {
      if (token.includes("'")) continue
      add(token, 1)
    }
  }
  return [...results.values()]
}

export function parsePlainWordlist(content) {
  const results = new Map()
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/[\t,]/)
    const term = parts[0].trim()
    if (!isUsefulImeTerm(term)) continue
    const weight = Number(parts[1]) || 2
    const key = term.toLowerCase()
    const prev = results.get(key)
    if (!prev || weight > prev.weight) results.set(key, { term, weight })
  }
  return [...results.values()]
}

function whichBin(name) {
  const sep = process.platform === 'win32' ? ';' : ':'
  const dirs = [...(process.env.PATH || '').split(sep).filter(Boolean), '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']
  for (const dir of dirs) {
    const full = join(dir, process.platform === 'win32' ? `${name}.exe` : name)
    if (existsSync(full)) return full
  }
  return null
}

function readRimeLiveUserDb(userdbDir, rimeDictMgr) {
  if (!rimeDictMgr || !existsSync(userdbDir)) return []
  const dbName = basename(userdbDir).replace(/\.userdb$/, '')
  if (!dbName || SKIP_RIME_DBS.has(dbName.toLowerCase())) return []
  let tmp = ''
  try {
    tmp = mkdtempSync(join(tmpdir(), 'saylo-rime-'))
    const copyDir = join(tmp, basename(userdbDir))
    cpSync(userdbDir, copyDir, { recursive: true })
    // Remove LevelDB LOCK in our temporary copy so we never touch or contend with live fcitx5-rime!
    rmSync(join(copyDir, 'LOCK'), { force: true })
    const outFile = join(tmp, 'export.txt')
    execFileSync(rimeDictMgr, ['-e', dbName, outFile], {
      cwd: tmp, stdio: 'ignore', timeout: 5000, windowsHide: true,
    })
    if (!existsSync(outFile)) return []
    return parseRimeText(readFileSync(outFile, 'utf8'))
  } catch {
    return []
  } finally {
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true }) } catch {} }
  }
}

function readRimeDirectory(dir, { rimeDictMgr } = {}) {
  if (!existsSync(dir)) return { terms: [], labels: [] }
  const merged = new Map()
  const labels = []
  const addEntries = (entries, label) => {
    if (!entries.length) return
    labels.push(label)
    for (const e of entries) {
      const k = e.term.toLowerCase()
      const prev = merged.get(k)
      if (!prev || e.weight > prev.weight) merged.set(k, { ...e })
    }
  }

  const readLiveDbs = new Set()
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory() && ent.name.endsWith('.userdb')) {
        const dbName = ent.name.slice(0, -7)
        if (SKIP_RIME_DBS.has(dbName.toLowerCase())) continue
        const entries = readRimeLiveUserDb(full, rimeDictMgr)
        if (entries.length) {
          readLiveDbs.add(dbName)
          addEntries(entries, `Rime (${dbName})`)
        }
      } else if (ent.isFile() && (ent.name === 'custom_phrase.txt' || ent.name.endsWith('.userdb.txt'))) {
        const entries = parseRimeText(readFileSync(full, 'utf8'))
        addEntries(entries, `Rime (${ent.name})`)
      }
    }
    // Also check Rime sync subdirectories for *.userdb.txt (works even without rime_dict_manager!)
    const syncDir = join(dir, 'sync')
    if (existsSync(syncDir)) {
      for (const sub of readdirSync(syncDir, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue
        const subDir = join(syncDir, sub.name)
        for (const f of readdirSync(subDir)) {
          if (!f.endsWith('.userdb.txt')) continue
          const dbName = f.slice(0, -11)
          if (SKIP_RIME_DBS.has(dbName.toLowerCase()) || readLiveDbs.has(dbName)) continue
          const entries = parseRimeText(readFileSync(join(subDir, f), 'utf8'))
          addEntries(entries, `Rime (${dbName})`)
        }
      }
    }
  } catch {}

  return { terms: [...merged.values()], labels }
}

function readFcitx5PinyinDirectory(dir, { libimeHistory, libimePinyinDict } = {}) {
  if (!existsSync(dir)) return { terms: [], labels: [] }
  const merged = new Map()
  const labels = []
  let tmp = ''
  try {
    const histPath = join(dir, 'user.history')
    const dictPath = join(dir, 'user.dict')
    const addEntries = (entries, label) => {
      if (!entries.length) return
      labels.push(label)
      for (const e of entries) {
        const k = e.term.toLowerCase()
        const prev = merged.get(k)
        if (prev) prev.weight = Math.min(200, prev.weight + e.weight)
        else merged.set(k, { ...e })
      }
    }
    if (existsSync(histPath) && libimeHistory) {
      tmp = tmp || mkdtempSync(join(tmpdir(), 'saylo-libime-'))
      const out = join(tmp, 'history.txt')
      execFileSync(libimeHistory, [histPath, out], { stdio: 'ignore', timeout: 5000, windowsHide: true })
      if (existsSync(out)) addEntries(parseLibimeText(readFileSync(out, 'utf8')), 'Fcitx5 Pinyin')
    }
    if (existsSync(dictPath) && libimePinyinDict) {
      tmp = tmp || mkdtempSync(join(tmpdir(), 'saylo-libime-'))
      const out = join(tmp, 'dict.txt')
      execFileSync(libimePinyinDict, ['-d', dictPath, out], { stdio: 'ignore', timeout: 5000, windowsHide: true })
      if (existsSync(out)) addEntries(parseLibimeText(readFileSync(out, 'utf8')), 'Fcitx5 Dict')
    }
  } catch {}
  finally {
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true }) } catch {} }
  }
  return { terms: [...merged.values()], labels }
}

export function scanLocalImeLexicons({
  customPath = '',
  platform = process.platform,
  home = homedir(),
  env = process.env,
  rimeDictMgr = whichBin('rime_dict_manager'),
  libimeHistory = whichBin('libime_history'),
  libimePinyinDict = whichBin('libime_pinyindict'),
  maxTerms = 1200,
} = {}) {
  const merged = new Map()
  const sources = []
  const addResult = ({ terms, labels }) => {
    for (const l of labels) if (!sources.includes(l)) sources.push(l)
    for (const e of terms) {
      const k = e.term.toLowerCase()
      const prev = merged.get(k)
      if (!prev || e.weight > prev.weight) merged.set(k, { ...e })
    }
  }

  const trimmedCustom = String(customPath ?? '').trim()
  if (trimmedCustom) {
    const resolved = trimmedCustom.startsWith('~/') ? join(home, trimmedCustom.slice(2)) : resolve(trimmedCustom)
    if (existsSync(resolved)) {
      try {
        const st = statSync(resolved)
        if (st.isDirectory()) {
          if (resolved.endsWith('.userdb')) {
            const entries = readRimeLiveUserDb(resolved, rimeDictMgr)
            addResult({ terms: entries, labels: entries.length ? [`Rime (${basename(resolved, '.userdb')})`] : [] })
          } else {
            addResult(readRimeDirectory(resolved, { rimeDictMgr }))
            addResult(readFcitx5PinyinDirectory(resolved, { libimeHistory, libimePinyinDict }))
          }
        } else if (st.isFile()) {
          const text = readFileSync(resolved, 'utf8')
          const entries = resolved.endsWith('.userdb.txt') || basename(resolved) === 'custom_phrase.txt'
            ? parseRimeText(text)
            : parsePlainWordlist(text)
          addResult({ terms: entries, labels: entries.length ? [basename(resolved)] : [] })
        }
      } catch {}
    }
  } else {
    if (platform === 'linux') {
      addResult(readRimeDirectory(join(home, '.local', 'share', 'fcitx5', 'rime'), { rimeDictMgr }))
      addResult(readRimeDirectory(join(home, '.config', 'ibus', 'rime'), { rimeDictMgr }))
      addResult(readFcitx5PinyinDirectory(join(home, '.local', 'share', 'fcitx5', 'pinyin'), { libimeHistory, libimePinyinDict }))
    } else if (platform === 'darwin') {
      addResult(readRimeDirectory(join(home, 'Library', 'Rime'), { rimeDictMgr }))
    } else if (platform === 'win32') {
      const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
      addResult(readRimeDirectory(join(appData, 'Rime'), { rimeDictMgr }))
    }
  }

  const terms = [...merged.values()]
    .sort((a, b) => b.weight - a.weight || a.term.length - b.term.length)
    .slice(0, maxTerms)

  return { sources, terms }
}

export function exportSayloLexicon(terms, exportPath = SHARED_EXPORT_PATH) {
  if (!exportPath || !Array.isArray(terms)) return null
  try {
    mkdirSync(dirname(exportPath), { recursive: true })
    const lines = [
      '# DSH-Saylo shared personal lexicon (compatible with Rime custom_phrase / wordlist)',
      ...terms.map(t => `${t.term}\t\t${Math.max(1, Math.round(t.count || 1))}`),
    ]
    const tmp = `${exportPath}.tmp`
    writeFileSync(tmp, lines.join('\n') + '\n', 'utf8')
    renameSync(tmp, exportPath)
    return exportPath
  } catch {
    return null
  }
}

export function createImeSync(ctx, settings, imeMemory, {
  intervalMs = 15 * 60 * 1000,
  initialDelayMs = 3000,
  exportPath = process.env.NODE_TEST_CONTEXT ? '' : SHARED_EXPORT_PATH,
} = {}) {
  let lastSyncAt = null
  let sources = []
  let syncedCount = 0
  let error = ''
  let initialTimer = null
  let periodicTimer = null
  let disposed = false

  function isEnabled() {
    try { return settings()?.imeLexiconSync !== false } catch { return true }
  }

  function status() {
    return {
      enabled: isEnabled(),
      sources: [...sources],
      syncedCount,
      lastSyncAt,
      exportPath: exportPath || '',
      error,
    }
  }

  function syncNow({ force = true } = {}) {
    if (disposed) return status()
    const enabled = isEnabled()
    if (!enabled) {
      sources = []
      syncedCount = 0
      error = ''
      imeMemory?.syncExternalTerms?.([])
      return status()
    }
    if (!force && !enabled) return status()
    try {
      const customPath = settings()?.imeLexiconPath ?? ''
      const scanned = scanLocalImeLexicons({ customPath })
      sources = scanned.sources
      syncedCount = scanned.terms.length
      error = ''
      lastSyncAt = Date.now()
      imeMemory?.syncExternalTerms?.(scanned.terms)
      if (exportPath && imeMemory?.voiceLearnedTerms) {
        exportSayloLexicon(imeMemory.voiceLearnedTerms(), exportPath)
      }
    } catch (err) {
      error = err?.message || String(err)
    }
    return status()
  }

  function stopTimers() {
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null }
    if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null }
  }

  function syncSchedule() {
    stopTimers()
    if (disposed || process.env.NODE_TEST_CONTEXT) return
    if (!isEnabled()) {
      imeMemory?.syncExternalTerms?.([])
      sources = []
      syncedCount = 0
      return
    }
    initialTimer = setTimeout(() => {
      initialTimer = null
      syncNow({ force: false })
    }, initialDelayMs)
    initialTimer.unref?.()
    if (intervalMs > 0) {
      periodicTimer = setInterval(() => syncNow({ force: false }), intervalMs)
      periodicTimer.unref?.()
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    stopTimers()
  }

  return { status, syncNow, syncSchedule, dispose }
}
