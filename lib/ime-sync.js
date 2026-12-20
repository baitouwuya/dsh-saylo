import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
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

const run = promisify(execFile)

async function optionalStat(path) {
  try { return await stat(path) } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err
  }
}

async function whichBin(name) {
  const sep = process.platform === 'win32' ? ';' : ':'
  const dirs = [...(process.env.PATH || '').split(sep).filter(Boolean), '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']
  for (const dir of dirs) {
    const full = join(dir, process.platform === 'win32' ? `${name}.exe` : name)
    if (await optionalStat(full)) return full
  }
}

function mergeEntry(merged, entry, sumWeights = false) {
  const key = entry.term.toLowerCase()
  const prev = merged.get(key)
  if (!prev) {
    merged.set(key, { ...entry })
    return
  }
  if (entry.weight > prev.weight) prev.term = entry.term
  prev.weight = sumWeights ? Math.min(200, prev.weight + entry.weight) : Math.max(prev.weight, entry.weight)
  if (!prev.reading && entry.reading) prev.reading = entry.reading
}

async function readRimeLiveUserDb(userdbDir, rimeDictMgr) {
  const dbName = basename(userdbDir, '.userdb')
  if (!dbName || SKIP_RIME_DBS.has(dbName.toLowerCase())) return []
  if (rimeDictMgr === undefined) rimeDictMgr = await whichBin('rime_dict_manager')
  if (!rimeDictMgr) return []
  const tmp = await mkdtemp(join(tmpdir(), 'saylo-rime-'))
  try {
    const copyDir = join(tmp, basename(userdbDir))
    await cp(userdbDir, copyDir, { recursive: true })
    // Never touch the live LevelDB lock.
    await rm(join(copyDir, 'LOCK'), { force: true })
    const outFile = join(tmp, 'export.txt')
    await run(rimeDictMgr, ['-e', dbName, outFile], { cwd: tmp, timeout: 5000, windowsHide: true })
    return parseRimeText(await readFile(outFile, 'utf8'))
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

async function readRimeDirectory(dir, rimeDictMgr, add) {
  if (!await optionalStat(dir)) return
  const readLiveDbs = new Set()
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory() && ent.name.endsWith('.userdb')) {
      const dbName = basename(ent.name, '.userdb')
      const entries = await readRimeLiveUserDb(full, rimeDictMgr)
      if (entries.length) readLiveDbs.add(dbName)
      add(entries, `Rime (${dbName})`)
    } else if (ent.isFile() && (ent.name === 'custom_phrase.txt' || ent.name.endsWith('.userdb.txt'))) {
      add(parseRimeText(await readFile(full, 'utf8')), `Rime (${ent.name})`)
    }
  }
  const syncDir = join(dir, 'sync')
  if (!await optionalStat(syncDir)) return
  for (const sub of await readdir(syncDir, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue
    const subDir = join(syncDir, sub.name)
    for (const f of await readdir(subDir)) {
      if (!f.endsWith('.userdb.txt')) continue
      const dbName = basename(f, '.userdb.txt')
      if (SKIP_RIME_DBS.has(dbName.toLowerCase()) || readLiveDbs.has(dbName)) continue
      add(parseRimeText(await readFile(join(subDir, f), 'utf8')), `Rime (${dbName})`)
    }
  }
}

async function readFcitx5PinyinDirectory(dir, libimeHistory, libimePinyinDict, add) {
  const merged = new Map(), labels = []
  let tmp
  try {
    for (const [name, binary, command, args, label] of [
      ['user.history', libimeHistory, 'libime_history', [], 'Fcitx5 Pinyin'],
      ['user.dict', libimePinyinDict, 'libime_pinyindict', ['-d'], 'Fcitx5 Dict'],
    ]) {
      const input = join(dir, name)
      if (!await optionalStat(input)) continue
      const tool = binary === undefined ? await whichBin(command) : binary
      if (!tool) continue
      tmp ??= await mkdtemp(join(tmpdir(), 'saylo-libime-'))
      const out = join(tmp, `${name}.txt`)
      await run(tool, [...args, input, out], { timeout: 5000, windowsHide: true })
      const entries = parseLibimeText(await readFile(out, 'utf8'))
      if (entries.length) labels.push(label)
      for (const entry of entries) mergeEntry(merged, entry, true)
    }
    add([...merged.values()], ...labels)
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true })
  }
}

export async function scanLocalImeLexicons({
  customPath = '',
  platform = process.platform,
  home = homedir(),
  env = process.env,
  rimeDictMgr, libimeHistory, libimePinyinDict,
  maxTerms = 1200,
} = {}) {
  const merged = new Map(), sources = new Set()
  const add = (entries, ...labels) => {
    if (!entries.length) return
    for (const label of labels) sources.add(label)
    for (const entry of entries) mergeEntry(merged, entry)
  }
  const rime = dir => readRimeDirectory(dir, rimeDictMgr, add)
  const fcitx = dir => readFcitx5PinyinDirectory(dir, libimeHistory, libimePinyinDict, add)
  const trimmedCustom = String(customPath ?? '').trim()
  if (trimmedCustom) {
    const path = trimmedCustom.startsWith('~/') ? join(home, trimmedCustom.slice(2)) : resolve(trimmedCustom)
    const st = await optionalStat(path)
    if (st?.isDirectory()) {
      if (path.endsWith('.userdb')) {
        add(await readRimeLiveUserDb(path, rimeDictMgr), `Rime (${basename(path, '.userdb')})`)
      } else {
        await rime(path)
        await fcitx(path)
      }
    } else if (st?.isFile()) {
      const parse = path.endsWith('.userdb.txt') || basename(path) === 'custom_phrase.txt' ? parseRimeText : parsePlainWordlist
      add(parse(await readFile(path, 'utf8')), basename(path))
    }
  } else if (platform === 'linux') {
    await rime(join(home, '.local', 'share', 'fcitx5', 'rime'))
    await rime(join(home, '.config', 'ibus', 'rime'))
    await fcitx(join(home, '.local', 'share', 'fcitx5', 'pinyin'))
  } else if (platform === 'darwin') {
    await rime(join(home, 'Library', 'Rime'))
  } else if (platform === 'win32') {
    await rime(join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Rime'))
  }

  const terms = [...merged.values()]
    .sort((a, b) => b.weight - a.weight || a.term.length - b.term.length)
    .slice(0, maxTerms)
  return { sources: [...sources], terms }
}

export async function exportSayloLexicon(terms, exportPath = SHARED_EXPORT_PATH) {
  if (!exportPath || !Array.isArray(terms)) return null
  await mkdir(dirname(exportPath), { recursive: true })
  const lines = [
    '# DSH-Saylo shared personal lexicon (compatible with Rime custom_phrase / wordlist)',
    ...terms.map(t => `${t.term}\t\t${Math.max(1, Math.round(t.count || 1))}`),
  ]
  const tmp = `${exportPath}.tmp`
  await writeFile(tmp, lines.join('\n') + '\n', 'utf8')
  await rename(tmp, exportPath)
  return exportPath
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
  let active = null
  let pending = Promise.resolve()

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

  function clearSources() {
    active = null
    sources = []
    syncedCount = 0
    error = ''
    imeMemory?.syncExternalTerms?.([])
  }

  async function syncNow() {
    if (disposed) return status()
    if (!isEnabled()) {
      clearSources()
      return status()
    }
    const customPath = settings()?.imeLexiconPath ?? ''
    if (active?.customPath === customPath) return active.done
    const task = active = { customPath }
    // Serialize imports and the atomic export, including across settings changes.
    task.done = pending = pending.then(() => sync(task))
    return task.done
  }

  async function sync(task) {
    try {
      if (active !== task) return status()
      const scanned = await scanLocalImeLexicons({ customPath: task.customPath })
      if (active !== task || !isEnabled()) return status()
      sources = scanned.sources
      syncedCount = scanned.terms.length
      error = ''
      lastSyncAt = Date.now()
      imeMemory?.syncExternalTerms?.(scanned.terms)
      if (exportPath && imeMemory?.voiceLearnedTerms) {
        await exportSayloLexicon(imeMemory.voiceLearnedTerms(), exportPath)
      }
    } catch (err) {
      if (active === task) error = err?.message || String(err)
    } finally {
      if (active === task) active = null
    }
    return status()
  }

  function stopTimers() {
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null }
    if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null }
  }

  function syncSchedule() {
    stopTimers()
    if (disposed) return
    if (!isEnabled()) {
      clearSources()
      return
    }
    if (process.env.NODE_TEST_CONTEXT) return
    initialTimer = setTimeout(() => {
      initialTimer = null
      void syncNow()
    }, initialDelayMs)
    initialTimer.unref?.()
    if (intervalMs > 0) {
      periodicTimer = setInterval(syncNow, intervalMs)
      periodicTimer.unref?.()
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    active = null
    stopTimers()
  }

  return { status, syncNow, syncSchedule, dispose }
}
