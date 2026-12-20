import test from 'node:test'
import assert from 'node:assert/strict'
import { appCategory, dictate, polishClause, privateContext, recognitionContext, repolishText } from '../lib/dictation.js'
import { buildContextPrompt, CUSTOM_PROVIDER_ID, QWEN_PROVIDER_ID } from '../lib/stt-providers.js'
import { defaults } from '../lib/settings.js'

function model(output) {
  const calls = []
  const llm = {
    async prepareCall(route, signal, tune) {
      const config = tune({}, { reasoning: { efforts: [{ id: 'low' }, { id: 'off' }] } })
      return { config, async *stream(options) {
        calls.push({ route, signal, ...options, payload: JSON.parse(options.messages[0].content[0].text) })
        yield { type: 'text-delta', text: output }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  }
  return { calls, get: name => name === 'llm' && llm }
}

const run = (ctx, spoken, live = {}, settings = defaults) =>
  dictate(ctx, spoken, privateContext(live, settings.screenContext), settings, new AbortController().signal)
const failedRewrite = { text: '', mode: 'rewrite', failed: true }

test('app-aware polish uses Flash with reasoning off, includes live context and resolves self-corrections', async () => {
  for (const [category, pattern, apps] of [
    ['im', /即时聊天/, ['WeChat', '飞书', 'Lark', 'Slack', 'Discord', 'Telegram', 'QQ', 'Messages']],
    ['code', /标识符/, ['Zed', 'VS Code', 'Cursor', 'Xcode', 'Terminal', 'iTerm2', 'Ghostty', 'Warp']],
    ['docs', /完整标点/, ['Notes', 'Notion', 'Obsidian', 'Mail', 'Pages', 'Word', 'Chrome', 'Safari', 'Firefox']],
    ['general', /简洁自然/, ['Finder']],
  ]) {
    for (const appName of apps) assert.equal(appCategory({ appName }), category)
    const ctx = model('“明天四点”')
    const context = { appName: apps[0], windowTitle: '会面', screenLines: ['日程'], surroundingText: '杭州' }
    const spoken = '嗯那个明天三点，不对四点'
    assert.deepEqual(await run(ctx, spoken, context), { text: '明天四点', mode: 'dictation' })
    const [call] = ctx.calls
    assert.equal(call.route.reasoningEffort, 'off')
    assert.equal(call.reasoningEffort, 'off')
    assert.equal(call.route.model, 'deepseek-flash')
    assert.deepEqual(call.payload, { spoken, ...context })
    assert.match(call.system, pattern)
    assert.match(call.system, /不回答问题.*不添加说明/)
    assert.match(call.system, /填充词.*自我更正.*同音/)
  }
})

test('rewrite instructions replace only selected content; plain speech replaces it as dictation', async () => {
  for (const spoken of ['翻译成英文', '改委婉一点', '精简', '润色', '修语法', '改成列表', '加注释', 'translate to English', 'make it shorter']) {
    const ctx = model('First\nSecond')
    const live = { appName: 'Mail', windowTitle: 'Draft', selectedText: '第一，第二', screenLines: [] }
    const result = await run(ctx, spoken, live, { ...defaults, dictationPolish: false })
    assert.deepEqual(result, { text: 'First\nSecond', mode: 'rewrite' })
    assert.deepEqual(ctx.calls[0].payload, { spoken, ...live })
  }
  const ctx = model('明天见')
  const live = { selectedText: 'old' }
  assert.deepEqual(await run(ctx, '嗯，明天见', live), { text: '明天见', mode: 'dictation' })
  assert.equal('selectedText' in ctx.calls[0].payload, false)
  assert.equal((await run(ctx, '精简', live, { ...defaults, selectionRewrite: false })).mode, 'dictation')
  assert.equal((await run(ctx, 'test', live, { ...defaults, dictationPolish: false })).text, 'test')
  assert.equal(ctx.calls.length, 2)
})

test('rejects added commentary, preambles, empty or disproportionate replies', async () => {
  for (const output of ['', '好的，这是翻译结果：Hello', 'Here is the result: Hello', 'Sure, okay', 'x'.repeat(90)]) {
    assert.equal((await run(model(output), '你好')).text, '你好')
    for (const selectionDirect of [false, true]) {
      assert.deepEqual(await dictate(model(output), '翻译成英文', { selectedText: '你好' }, defaults,
        new AbortController().signal, {}, { selectionDirect }), failedRewrite)
    }
  }
})

test('truncated selections never reach the model or in-place replacement', async () => {
  const ctx = model('partial')
  const live = privateContext({ selectedText: '前半段', selectionTruncated: true })
  for (const selectionDirect of [false, true]) {
    assert.deepEqual(await dictate(ctx, '润色', live, defaults, new AbortController().signal, {}, { selectionDirect }),
      { ...failedRewrite, truncated: true })
  }
  assert.deepEqual(await run(ctx, '普通听写', live), { ...failedRewrite, truncated: true })
  assert.equal(ctx.calls.length, 0)
})

test('offline or stalled models preserve rewrites and use length-aware dictation deadlines', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const llm of [undefined, { prepareCall() { throw new Error('offline') } }]) {
    assert.equal((await run({ get: () => llm }, 'raw')).text, 'raw')
    assert.deepEqual(await run({ get: () => llm }, '翻译成英文', { selectedText: '旧' }), failedRewrite)
  }
  for (const [spoken, deadline, options = {}, selectedText = '旧'] of [
    ['明天见', 2600], ['嗯'.repeat(120), 5560], ['嗯'.repeat(500), 8500],
    ['翻译成英文', 4000], ['翻译成英文', 8000, { selectionDirect: true }],
    ['翻译成英文', 12000, {}, '旧'.repeat(500)], ['嗯'.repeat(200), 7800, { directive: '英文' }],
  ]) {
    let signal
    const ctx = { get: () => ({ prepareCall(route, s) { signal = s; return new Promise(() => {}) } }) }
    const result = dictate(ctx, spoken, { selectedText }, defaults, new AbortController().signal, {}, options)
    t.mock.timers.tick(deadline - 1); assert.equal(signal.aborted, false)
    t.mock.timers.tick(1); assert.equal(signal.aborted, true)
    assert.deepEqual(await result, spoken === '翻译成英文' ? failedRewrite : { text: spoken, mode: 'dictation' })
  }
})

test('only delta-only streams may omit a terminal stop; incomplete rewrites fail closed', async () => {
  const delta = { type: 'text-delta', text: 'Hello' }
  const block = { type: 'block-end', block: { type: 'text', text: 'Hello' } }
  const stop = { type: 'finish', reason: { kind: 'stop' } }
  const rewrite = chunks => run({ get: () => ({ prepareCall: () => ({ stream: () => chunks }) }) },
    '翻译成英文', { selectedText: '你好' })
  for (const chunks of [[delta], [delta, stop], [block, stop]]) {
    assert.deepEqual(await rewrite(chunks), { text: 'Hello', mode: 'rewrite' })
  }
  for (const chunks of [[delta, block], [delta, { type: 'finish' }], [delta, { type: 'finish', reason: { kind: 'length' } }],
    [delta, stop, delta], [delta, { type: 'error' }, stop]]) {
    assert.deepEqual(await rewrite(chunks), failedRewrite)
  }
})

test('clause polish uses the committed tail only as context and applies the same style, model and memory', async () => {
  const ctx = model('“请检查 Qwen3 的缓存”')
  const memory = { recentHistory: ['昨天的记录'], personalTerms: ['Qwen3'], knownFixes: ['缓存'] }
  const live = privateContext({ appName: 'Zed', selectedText: '不要改写', surroundingText: '项目' })
  const settings = { ...defaults, polishLevel: 'faithful', customPolishPrompt: '中英文间留空格', polishModel: 'test/fast' }
  const committedPrefix = '不可见部分' + '上下文'.repeat(60)
  const clause = '嗯请检查Qwen3的缓存'
  const text = await polishClause(ctx, clause, live, settings, new AbortController().signal, memory, { committedPrefix })
  assert.equal(text, '请检查 Qwen3 的缓存')
  const [call] = ctx.calls
  assert.equal(call.route.model, 'fast')
  assert.equal(call.reasoningEffort, 'off')
  assert.match(call.system, /绝不概括.*\n.*标识符.*\n.*中英文间留空格.*\n.*只读前文/)
  assert.deepEqual(call.payload, {
    spoken: clause, committedPrefix: committedPrefix.slice(-180), appName: 'Zed', surroundingText: '项目', screenLines: [], ...memory,
  })
})

test('self-correction revises the full committed text, not just its continuity window', async () => {
  const before = '保留这些细节。'.repeat(30)
  const committedPrefix = before + '明天三点见。'
  const ctx = model(before + '明天四点见。')
  const text = await polishClause(ctx, '不对，四点', {}, defaults, new AbortController().signal, {},
    { committedPrefix, isCorrection: true })
  assert.equal(text, before + '明天四点见。')
  assert.equal(ctx.calls[0].payload.spoken, committedPrefix + '不对，四点')
  assert.match(ctx.calls[0].system, /完整合并/)
})

test('clause polish returns null for failures, prefix echoes and deadline expiry, not raw speech', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signal = new AbortController().signal
  for (const ctx of [model(''), model('好的，明天见'), model('前文。明天见'), { get: () => undefined },
    { get: () => ({ prepareCall() { throw new Error('offline') } }) }]) {
    assert.equal(await polishClause(ctx, '明天见', {}, defaults, signal, {}, { committedPrefix: '前文。' }), null)
  }
  for (const [clause, deadline] of [['明天见', 1875], ['啊'.repeat(120), 4500]]) {
    let combined
    const ctx = { get: () => ({ prepareCall(_, s) { combined = s; return new Promise(() => {}) } }) }
    const result = polishClause(ctx, clause, {}, defaults, signal)
    t.mock.timers.tick(deadline - 1); assert.equal(combined.aborted, false)
    t.mock.timers.tick(1); assert.equal(combined.aborted, true)
    assert.equal(await result, null)
  }
})

test('AX secure fields strip selection, neighboring text and OCR before both STT and polishing', async () => {
  const live = { appName: 'Zed', windowTitle: 'Demo', selectedText: 'secretOne', surroundingText: 'secretTwo', screenLines: ['secretThree'] }
  for (const secure of [{ focusedRole: 'AXSecureTextField' }, { focusedSubrole: 'AXSecureTextField' }, { isSecureField: true }]) {
    const ctx = model('润色')
    const context = privateContext({ ...live, ...secure })
    assert.doesNotMatch(JSON.stringify(context), /secret/)
    assert.doesNotMatch(buildContextPrompt(recognitionContext(context), QWEN_PROVIDER_ID), /secret/)
    assert.equal((await run(ctx, '润色', context)).mode, 'dictation')
    assert.doesNotMatch(JSON.stringify(ctx.calls), /secret/)
  }
  for (const provider of [QWEN_PROVIDER_ID, CUSTOM_PROVIDER_ID]) {
    const session = { session: 'session-only', recentUser: ['prior-sentence-must-not-echo'] }
    const prompt = buildContextPrompt(recognitionContext(privateContext(live), session), provider)
    for (const word of ['Zed', 'Demo', 'secretOne', 'secretTwo', 'secretThree']) assert.ok(prompt.includes(word))
    assert.equal(prompt.includes('session-only'), provider === QWEN_PROVIDER_ID)
    assert.equal(prompt.includes('prior-sentence-must-not-echo'), false)
  }
  assert.deepEqual(privateContext(live, false).screenLines, [])
  assert.deepEqual(privateContext({ ...live, isDshFrontmost: true }).screenLines, [])
})

test('polishLevel supports faithful (full wording retention), standard and concise modes', async () => {
  const { validateSettings } = await import('../lib/settings.js')
  assert.equal(validateSettings({ polishLevel: 'faithful' }).polishLevel, 'faithful')
  assert.equal(validateSettings({ polishLevel: 'concise' }).polishLevel, 'concise')
  assert.throws(() => validateSettings({ polishLevel: 'heavy' }), TypeError)

  const ctxFaithful = model('我先试了方案A，发现延迟偏高，后来又改成了方案B')
  const out = await run(ctxFaithful, '嗯我先试了方案A，然后发现延迟偏高，后来那个又改成了方案B', { appName: 'WeChat' }, { ...defaults, polishLevel: 'faithful' })
  assert.equal(out.text, '我先试了方案A，发现延迟偏高，后来又改成了方案B')
  assert.match(ctxFaithful.calls[0].system, /绝不概括.*删减句子/)
  assert.doesNotMatch(ctxFaithful.calls[0].system, /简短自然/)

  const ctxConcise = model('方案A延迟偏高，已改用方案B')
  await run(ctxConcise, '嗯我先试了方案A，然后发现延迟偏高，后来那个又改成了方案B', { appName: 'Notes' }, { ...defaults, polishLevel: 'concise' })
  assert.match(ctxConcise.calls[0].system, /精炼.*无冗余/)
})

test('polishModel routes dictation polishing to any configured DSH provider/model', async () => {
  const { validateSettings } = await import('../lib/settings.js')
  assert.equal(validateSettings({ polishModel: 'google/gemini-3.8-flash' }).polishModel, 'google/gemini-3.8-flash')
  assert.throws(() => validateSettings({ polishModel: 'invalid-no-slash' }), TypeError)

  const ctx = model('你好世界')
  await run(ctx, '嗯你好世界', { appName: 'Notes' }, { ...defaults, polishModel: 'google/gemini-3.8-flash' })
  assert.equal(ctx.calls[0].route.provider, 'google')
  assert.equal(ctx.calls[0].route.model, 'gemini-3.8-flash')
})

test('customPolishPrompt injects user preference and repolishText supports concise/en modes', async () => {
  const { validateSettings } = await import('../lib/settings.js')
  assert.equal(validateSettings({ customPolishPrompt: '中英文之间加空格' }).customPolishPrompt, '中英文之间加空格')
  assert.throws(() => validateSettings({ customPolishPrompt: 'x'.repeat(301) }), TypeError)

  const ctx = model('使用 Qwen3 优化延迟')
  await run(ctx, '使用Qwen3优化延迟', { appName: 'Notes' }, { ...defaults, customPolishPrompt: '中英文之间加空格' })
  assert.match(ctx.calls[0].system, /中英文之间加空格/)

  const enCtx = model('Optimize Qwen3 latency.')
  const translated = await repolishText(enCtx, '优化 Qwen3 延迟', 'en', defaults)
  assert.equal(translated, 'Optimize Qwen3 latency.')
  assert.match(enCtx.calls[0].system, /idiomatic English/)

  const conciseCtx = model('优化延迟')
  const trimmed = await repolishText(conciseCtx, '我就是想把那个延迟稍微优化一下下', 'concise', { ...defaults, customPolishPrompt: '直接输出短句' })
  assert.equal(trimmed, '优化延迟')
  assert.match(conciseCtx.calls[0].system, /直接输出短句/)
})

test('per-turn Hold-to-Direct voice directive overrides polish settings and allows expanded translations', async () => {
  const ctx = model('Could you help me check why the build pipeline is failing today?')
  // Even with dictationPolish disabled, an explicit per-turn directive runs the polisher.
  const out = await dictate(ctx, '帮我看下今天构建为什么失败', {
    appName: 'Slack', windowTitle: 'Dev', screenLines: [], surroundingText: '', selectedText: '',
  }, { ...defaults, dictationPolish: false }, new AbortController().signal, {}, { directive: '英文输入' })
  assert.equal(out.text, 'Could you help me check why the build pipeline is failing today?')
  assert.match(ctx.calls[0].system, /最高优先级.*英文输入/)
})

test('selectionDirect rewrites selected text with any natural instruction and never overwrites with raw command on failure', async () => {
  const ctx = model('您好，方便今天下午一起确认一下方案吗？谢谢！')
  // Even without matching rewriteRequest keywords and with dictationPolish off, selectionDirect rewrites selectedText.
  const out = await dictate(ctx, '更有礼貌一点', {
    appName: 'WeChat', windowTitle: 'Chat', screenLines: [], surroundingText: '', selectedText: '今天下午确认下方案',
  }, { ...defaults, dictationPolish: false }, new AbortController().signal, {}, { selectionDirect: true })
  assert.deepEqual(out, { text: '您好，方便今天下午一起确认一下方案吗？谢谢！', mode: 'rewrite' })
  assert.equal(ctx.calls[0].payload.selectedText, '今天下午确认下方案')
  assert.match(ctx.calls[0].system, /长按语音/)

  // If LLM is unavailable or fails, selectionDirect returns failed: true instead of pasting the raw command.
  const failed = await dictate({ get: () => undefined }, '更有礼貌一点', {
    appName: 'WeChat', windowTitle: 'Chat', screenLines: [], surroundingText: '', selectedText: '今天下午确认下方案',
  }, defaults, new AbortController().signal, {}, { selectionDirect: true })
  assert.deepEqual(failed, { text: '', mode: 'rewrite', failed: true })

  // Read-only selection display unwraps outer markdown fences and accepts rich summaries/explanations.
  const expText = '- **CAM++**：高效说话人嵌入提取模型\n- 用于机主声纹验证与过滤'
  const readOnlyCtx = model(`\`\`\`markdown\n${expText}\n\`\`\``)
  const explained = await dictate(readOnlyCtx, '解释一下', {
    appName: 'Safari', windowTitle: 'Docs', screenLines: [], surroundingText: '', selectedText: 'CAM++', isEditableText: false,
  }, defaults, new AbortController().signal, {}, { selectionDirect: true, readOnlyDisplay: true })
  assert.deepEqual(explained, { text: expText, mode: 'rewrite' })
  assert.match(readOnlyCtx.calls[0].system, /不可编辑的只读文字/)

  // Verify streaming onDelta emits unwrapped partial text for Dynamic Island live streaming.
  const deltas = []
  await dictate(readOnlyCtx, '解释一下', {
    appName: 'Safari', windowTitle: 'Docs', screenLines: [], surroundingText: '', selectedText: 'CAM++', isEditableText: false,
  }, defaults, new AbortController().signal, {}, {
    selectionDirect: true,
    readOnlyDisplay: true,
    onDelta: text => deltas.push(text),
  })
  assert.deepEqual(deltas, [expText])
})
