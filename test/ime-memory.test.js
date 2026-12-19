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
