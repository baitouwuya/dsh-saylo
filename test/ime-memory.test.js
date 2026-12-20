import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createImeMemory, extractCorrectionPair, extractTerms } from '../lib/ime-memory.js'
import { dictate, recognitionContext } from '../lib/dictation.js'
import { buildContextPrompt, QWEN_PROVIDER_ID } from '../lib/stt-providers.js'
import { controlRoute } from '../lib/http.js'
import { defaults } from '../lib/settings.js'

test('extractTerms and extractCorrectionPair learn technical terms, screen-confirmed CJK terms and homophone fixes', () => {
  const terms = extractTerms('帮我看一下 Qwen3-ASR 和 sherpa-onnx 在张伟项目里的延迟', {
    windowTitle: '张伟项目 - Zed',
    screenLines: ['张伟项目', 'Qwen3-ASR'],
  })
  assert.ok(terms.includes('Qwen3-ASR'))
  assert.ok(terms.includes('sherpa-onnx'))
  assert.ok(terms.includes('张伟项目'))

  assert.deepEqual(extractCorrectionPair('帮我看一下库文三的模型', '帮我看一下Qwen3的模型'), {
    wrong: '库文三',
    right: 'Qwen3',
  })
  assert.equal(extractCorrectionPair('嗯那个帮我打开', '帮我打开'), null)
})

test('createImeMemory persists history, ranks app-affine lexicon, respects secure fields and bounds memory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ime-mem-'))
  try {
    const memoryPath = join(dir, 'ime-memory.json')
    let clock = 1_700_000_000_000
    const mem = createImeMemory({ memoryPath, now: () => clock })

    // 1. Dictate in Zed -> learns coding terms & correction pair
    mem.record({
      text: '优化 VoiceCapture 的延迟',
      rawText: '优化语音捕获的延迟',
      mode: 'dictation',
      live: { appName: 'Zed', bundleId: 'dev.zed.Zed' },
    })
    clock += 1000
    mem.record({
      text: '再跑一下 cargo clippy 检查',
      rawText: '再跑一下 cargo clippy 检查',
      mode: 'dictation',
      live: { appName: 'Zed', bundleId: 'dev.zed.Zed' },
    })

    // 2. Dictate in WeChat -> isolated same-app recentHistory
    clock += 1000
    mem.record({
      text: '今晚七点一起吃饭吧',
      rawText: '今晚七点一起吃饭吧',
      mode: 'dictation',
      live: { appName: 'WeChat', bundleId: 'com.tencent.xinWeChat' },
    })

    // 3. Password field must NEVER record history or learn terms
    mem.record({
      text: 'SuperSecretPass999',
      rawText: 'SuperSecretPass999',
      mode: 'dictation',
      live: { appName: 'Safari', bundleId: 'com.apple.Safari', isSecureField: true },
    })

    // 4. Pin custom term
    mem.addTerm('Antigravity')

    // Reload from disk to verify persistence
    const reloaded = createImeMemory({ memoryPath, now: () => clock + 5000 })
    const zedCtx = reloaded.contextFor({ appName: 'Zed', bundleId: 'dev.zed.Zed' })
    assert.deepEqual(zedCtx.recentHistory, ['优化 VoiceCapture 的延迟', '再跑一下 cargo clippy 检查'])
    assert.ok(zedCtx.personalTerms.includes('Antigravity'))
    assert.ok(zedCtx.personalTerms.includes('VoiceCapture'))
    assert.ok(!zedCtx.personalTerms.includes('SuperSecretPass999'))
    assert.ok(zedCtx.knownFixes.includes('语音捕获→VoiceCapture'))

    const wechatCtx = reloaded.contextFor({ appName: 'WeChat', bundleId: 'com.tencent.xinWeChat' })
    assert.deepEqual(wechatCtx.recentHistory, ['今晚七点一起吃饭吧'])

    // Secure field gets empty context
    assert.deepEqual(reloaded.contextFor({ appName: 'Zed', isSecureField: true }), {
      recentHistory: [],
      personalTerms: [],
      knownFixes: [],
    })

    // Disabled adaptiveMemory returns empty context
    assert.deepEqual(reloaded.contextFor({ appName: 'Zed' }, { enabled: false }), {
      recentHistory: [],
      personalTerms: [],
      knownFixes: [],
    })

    // Remove term & clear history
    reloaded.removeTerm('Antigravity')
    assert.ok(!reloaded.snapshot().topTerms.some(t => t.term === 'Antigravity'))
    reloaded.clearHistory()
    assert.equal(reloaded.snapshot().totalHistory, 0)
    assert.ok(reloaded.snapshot().termCount > 0)
    reloaded.clearMemory()
    assert.equal(reloaded.snapshot().termCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dictate and buildContextPrompt inject adaptive memory into both Qwen3-ASR and Flash polish', async () => {
  const memory = {
    recentHistory: ['刚才我们看了 Qwen3-ASR 的延迟'],
    personalTerms: ['Qwen3-ASR', 'DeepSeek', 'VoiceCapture'],
    knownFixes: ['库文三→Qwen3'],
  }
  const prompt = buildContextPrompt(recognitionContext({ appName: 'Zed', windowTitle: 'main.rs', screenLines: [] }, {}, memory), QWEN_PROVIDER_ID)
  assert.match(prompt, /Terms: Qwen3-ASR, DeepSeek, VoiceCapture/)
  // Full previous sentences must NEVER enter ASR context (prevents pause regurgitation).
  assert.doesNotMatch(prompt, /刚才我们看了/)

  let capturedPayload
  const ctx = {
    get(k) {
      if (k !== 'llm') return undefined
      return {
        async prepareCall(route) {
          return {
            config: route,
            async *stream(options) {
              capturedPayload = JSON.parse(options.messages[0].content[0].text)
              yield { type: 'text-delta', text: '把 Qwen3 的缓存再优化一下' }
            },
          }
        },
      }
    },
  }
  const out = await dictate(ctx, '把库文三的缓存再优化一下', {
    appName: 'Zed', windowTitle: 'main.rs', screenLines: [], surroundingText: '', selectedText: '',
  }, { ...defaults, dictationPolish: true }, new AbortController().signal, memory)

  assert.equal(out.text, '把 Qwen3 的缓存再优化一下')
  assert.deepEqual(capturedPayload.recentHistory, memory.recentHistory)
  assert.deepEqual(capturedPayload.personalTerms, memory.personalTerms)
  assert.deepEqual(capturedPayload.knownFixes, memory.knownFixes)
})

test('HTTP control route handles add_term, remove_term, clear_history and clear_memory', async () => {
  const mem = createImeMemory({ persist: false })
  const route = controlRoute(
    { speechController: { catalog: () => ({ maxAudioBytes: 1024 * 1024 }) } },
    {
      addTerm: t => mem.addTerm(t),
      removeTerm: t => mem.removeTerm(t),
      clearHistory: () => mem.clearHistory(),
      clearMemory: () => mem.clearMemory(),
    },
    new AbortController().signal,
  )
  async function post(payload) {
    const req = Readable.from([Buffer.from(JSON.stringify(payload))])
    req.method = 'POST'
    req.socket = { remoteAddress: '127.0.0.1' }
    req.headers = { host: '127.0.0.1:1234', 'content-type': 'application/json' }
    const res = { writeHead(code) { this.code = code }, end(str) { this.data = JSON.parse(str) } }
    await route.handler(req, res, { principal: { kind: 'owner' } })
    return res
  }

  const r1 = await post({ action: 'add_term', term: 'DeepSeek' })
  assert.equal(r1.code, 200)
  assert.equal(r1.data.memory.termCount, 1)
  const r2 = await post({ action: 'remove_term', term: 'DeepSeek' })
  assert.equal(r2.code, 200)
  assert.equal(r2.data.memory.termCount, 0)
  const r3 = await post({ action: 'clear_history' })
  assert.equal(r3.code, 200)
  const r4 = await post({ action: 'clear_memory' })
  assert.equal(r4.code, 200)
})

test('deterministic replacement rules and voice snippets apply cleanly, persist and survive clearMemory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ime-rules-'))
  try {
    const memoryPath = join(dir, 'ime-memory.json')
    const mem = createImeMemory({ memoryPath })
    mem.addReplacement('OpenLease', 'OpenLess')
    mem.addReplacement('阿斯特拉', 'Astra')
    mem.addSnippet('插入邮箱', 'dev@example.com')

    // ASCII word-boundary matching works inside Chinese text but avoids mangling longer English tokens.
    assert.equal(mem.applyReplacements('学习一下OpenLease和openlease项目，别动MyOpenLeaseApp'), '学习一下OpenLess和OpenLess项目，别动MyOpenLeaseApp')
    assert.equal(mem.applyReplacements('叫阿斯特拉来看下'), '叫Astra来看下')

    // Punctuation-tolerant snippet trigger match
    assert.equal(mem.matchSnippet('插入邮箱。'), 'dev@example.com')
    assert.equal(mem.matchSnippet('  插入邮箱！ '), 'dev@example.com')
    assert.equal(mem.matchSnippet('请帮我插入邮箱'), null)

    // clearMemory resets learned history/lexicon/corrections but preserves user rules & snippets
    mem.record({ text: '测试一条历史', rawText: '测试一条历史', mode: 'dictation', live: { appName: 'Notes' } })
    mem.clearMemory()
    assert.equal(mem.snapshot().totalHistory, 0)
    assert.equal(mem.snapshot().replacements.length, 2)
    assert.equal(mem.snapshot().snippets.length, 1)

    // Persisted on disk across reloads
    const reloaded = createImeMemory({ memoryPath })
    assert.equal(reloaded.applyReplacements('试试 openlease'), '试试 OpenLess')
    assert.equal(reloaded.matchSnippet('插入邮箱'), 'dev@example.com')
    assert.ok(reloaded.contextFor({ appName: 'Notes' }).knownFixes.includes('OpenLease→OpenLess'))

    reloaded.removeReplacement('OpenLease')
    reloaded.removeSnippet('插入邮箱')
    assert.equal(reloaded.snapshot().replacements.length, 1)
    assert.equal(reloaded.snapshot().snippets.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP control route handles replacements, snippets and repolish actions', async () => {
  const mem = createImeMemory({ persist: false })
  const route = controlRoute(
    { speechController: { catalog: () => ({ maxAudioBytes: 1024 * 1024 }) } },
    {
      addReplacement: (w, r) => mem.addReplacement(w, r),
      removeReplacement: id => mem.removeReplacement(id),
      addSnippet: (tr, c) => mem.addSnippet(tr, c),
      removeSnippet: id => mem.removeSnippet(id),
      repolish: async (text, mode) => `${mode}:${text}`,
    },
    new AbortController().signal,
  )
  async function post(payload) {
    const req = Readable.from([Buffer.from(JSON.stringify(payload))])
    req.method = 'POST'
    req.socket = { remoteAddress: '127.0.0.1' }
    req.headers = { host: '127.0.0.1:1234', 'content-type': 'application/json' }
    const res = { writeHead(code) { this.code = code }, end(str) { this.data = JSON.parse(str) } }
    await route.handler(req, res, { principal: { kind: 'owner' } })
    return res
  }

  const r1 = await post({ action: 'add_replacement', wrong: 'OpenLease', right: 'OpenLess' })
  assert.equal(r1.code, 200)
  assert.equal(r1.data.memory.replacements.length, 1)
  const repId = r1.data.memory.replacements[0].id
  const r2 = await post({ action: 'remove_replacement', id: repId })
  assert.equal(r2.code, 200)
  assert.equal(r2.data.memory.replacements.length, 0)

  const s1 = await post({ action: 'add_snippet', trigger: '常用签名', content: 'Best,\nAlice' })
  assert.equal(s1.code, 200)
  assert.equal(s1.data.memory.snippets.length, 1)
  const s2 = await post({ action: 'remove_snippet', id: s1.data.memory.snippets[0].id })
  assert.equal(s2.code, 200)
  assert.equal(s2.data.memory.snippets.length, 0)

  const p1 = await post({ action: 'repolish', text: '测试文本', mode: 'en' })
  assert.equal(p1.code, 200)
  assert.equal(p1.data.text, 'en:测试文本')
})

test('CJK recall ignores isolated and repeated single-character overlaps but keeps stronger matches', () => {
  const mem = createImeMemory({ persist: false })
  for (let i = 0; i < 6; i++) mem.addTerm(`Anchor${i}`)
  mem.syncExternalTerms([
    { term: '电梯', weight: 200 }, { term: '电电', weight: 200 }, { term: '看台', weight: 200 },
    { term: '充保' }, { term: '充电宝' }, { term: '长裤', reading: 'chang ku' }, { term: '仓库', reading: 'cang ku' },
  ])
  const { personalTerms } = mem.contextFor({}, { utterance: '看看充电保和长裤' })
  assert.deepEqual(personalTerms.filter(x => !x.startsWith('Anchor')).sort(), ['充保', '充电宝', '长裤', '仓库'].sort())
})

test('indexed candidates follow record, local overrides, external changes, removal and clearing', () => {
  const mem = createImeMemory({ persist: false })
  const terms = utterance => mem.contextFor({}, { utterance }).personalTerms
  mem.record({ text: 'OpenLess' })
  assert.ok(terms('OpenLease').includes('OpenLess'))
  mem.syncExternalTerms([{ term: 'openless' }, { term: '仓库', reading: 'cang ku' }, { term: '长裤', reading: 'chang ku' }])
  mem.addTerm('仓库')
  assert.equal(terms('长裤').filter(t => t === '仓库').length, 1)
  assert.deepEqual(terms('OpenLease').filter(t => t.toLowerCase() === 'openless'), ['OpenLess'])
  mem.removeTerm('OpenLess')
  assert.ok(terms('OpenLease').includes('openless'))
  mem.clearMemory()
  assert.ok(terms('长裤').includes('仓库'))
  mem.syncExternalTerms([])
  assert.deepEqual(terms('长裤 OpenLease'), [])
})
