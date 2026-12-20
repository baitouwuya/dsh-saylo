import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { setImmediate as tick } from 'node:timers/promises'
import { defaults } from '../lib/settings.js'

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url)))
const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

// Run the actual browser artifact with one mounted component and DSH's loader/slot boundaries.
function desktop() {
  const slots = {}, effects = [], calls = [], opened = [], hooks = [], events = {}, mounted = []
  const status = { settings: defaults, stt: { ready: true, phase: 'standby', maxDurationSeconds: 120 },
    sessionId: 'desk', state: 'idle' }
  let plugin, cursor, selection = 'desk', active = 'zh', subscriber, stopped = 0, style
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const pos = cursor++
      if (!(pos in hooks)) hooks[pos] = initial
      return [hooks[pos], value => { hooks[pos] = typeof value === 'function' ? value(hooks[pos]) : value }]
    },
    useEffect(fn) { const i = cursor++; if (!hooks[i]) { hooks[i] = true; mounted.push(fn()) } },
    useRef(initial) { return hooks[cursor++] ??= { current: initial } },
  }
  const microphone = { getTracks: () => [{ stop() { stopped++ } }] }
  const sandbox = {
    window: { __ModuleLoader__: { load: entry => { assert.equal(entry.id, pkg.name); plugin = entry.factory(id => {
      assert.equal(id, 'react'); return react
    }) } }, addEventListener: (k, fn) => { events[k] = fn }, removeEventListener: k => { delete events[k] } },
    document: { createElement: () => ({ remove() { style = undefined } }), head: { appendChild: s => { style = s } } },
    setInterval: fn => { events.poll = fn }, clearInterval: () => { delete events.poll },
    setTimeout: fn => { events.limit = fn }, clearTimeout: () => { delete events.limit },
    EventSource: class {
      constructor(url) { assert.equal(url, '/voice-enhance'); events.focus = this }
      close() { delete events.focus }
    },
    navigator: { mediaDevices: { getUserMedia: async () => microphone } }, Blob, console,
    MediaRecorder: class {
      start() { this.state = 'recording' }
      stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob(['mock']) }); this.onstop() }
    },
    OfflineAudioContext: class {
      async decodeAudioData() { return { length: 3 } }
      createBufferSource() { return { connect() {}, start() {} } }
      async startRendering() { return { getChannelData: () => [-1, 0, 1] } }
    },
    async fetch(path, opts) {
      assert.equal(path, '/voice-enhance')
      const body = opts.headers?.['content-type'] === 'audio/wav' ? { action: 'audio', bytes: Buffer.from(opts.body), headers: opts.headers }
        : opts.body && JSON.parse(opts.body)
      if (body) calls.push(body)
      return { ok: true, json: async () => body ? { captureId: 'record' } : status }
    },
  }
  vm.runInNewContext(source, sandbox)
  const services = {
    slots: { inject: (_, fn) => fn(), register(options, component) {
      slots[options.name] = { options, component }; return () => { delete slots[options.name] }
    } },
    locale: { getLocale: () => ({ active }) }, uiWorkspace: { openSession: id => opened.push(id) },
    uiSession: { adapter: { current: { getSnapshot: () => ({ key: selection }), subscribe: fn => {
      subscriber = fn; return () => { subscriber = undefined }
    } } } },
  }
  plugin.apply({ get: key => services[key], effect: fn => { effects.push(fn()) } })
  function render() {
    cursor = 0
    const tree = slots.main.component(slots.main.options.inject()), all = []
    function walk(node) { if (node?.children) { all.push(node); node.children.forEach(walk) } }
    walk(tree)
    return { all, text: all.flatMap(el => el.children.filter(x => typeof x === 'string')).join(' '),
      button: text => all.find(el => el.type === 'button' && el.children.includes(text)).props }
  }
  return { slots, events, calls, opened, status, render, sandbox, microphone, stopped: () => stopped, style: () => style,
    select: id => { selection = id; subscriber() }, english: () => { active = 'en' },
    dispose() { for (const fn of [...effects, ...mounted].reverse()) fn() } }
}

test('manifest, bilingual main/sidebar pairing, main-view pinning and disposal', () => {
  assert.equal(pkg.exports['./client'], './lib/client.js'); assert.equal(pkg.dsh.client.platform, 'web')
  const f = desktop(), row = f.slots['sidebar.panellist']
  assert.equal(row.options.order, 12)
  assert.equal(row.options.id, f.slots.main.options.key)
  assert.equal(row.component({ size: 16 }).type, 'svg')
  assert.equal(row.options.label(), '声落'); f.english(); assert.equal(row.options.label(), 'Saylo')
  f.select('desk'); f.select('next')
  assert.deepEqual(f.calls, [{ action: 'pin', sessionId: 'desk' }, { action: 'pin', sessionId: 'next' }])
  assert.match(f.style().textContent, /--dsw-alias/)
  f.dispose(); assert.equal(f.style(), undefined); assert.deepEqual(f.slots, {})
})

test('renders voice controls, configuration edits and actual GUI navigation', async () => {
  const f = desktop(); f.render(); await tick()
  const view = f.render()
  assert.match(view.text, /就绪/)
  const controls = view.all.filter(x => x.props.name)
  assert.deepEqual(controls.map(c => c.props.name).sort(), Object.keys(defaults).sort())
  assert.match(view.text, /麦克风预热/)
  assert.match(view.text, /语音授权/)
  f.status.approval = { title: 'App access', target: 'Freeform', detail: 'Session only' }
  assert.match(f.render().text, /需要授权.*Freeform.*Session only/)
  controls.find(x => x.props.name === 'voiceApproval').props.onChange({ target: { checked: false } })
  controls.find(x => x.props.name === 'micWarmMode').props.onChange({ target: { value: 'always' } })
  f.render().all.find(x => x.type === 'form').props.onSubmit({ preventDefault() {} }); await tick()
  assert.deepEqual(f.calls.at(-1), { action: 'settings', settings: { micWarmMode: 'always', voiceApproval: false } })
  await f.render().button('desk').onClick()
  f.events.focus.onmessage({ data: JSON.stringify('chat') })
  assert.deepEqual(f.opened, ['desk', 'chat'])
  f.status.state = 'steering'; f.status.awaitingSend = true
  assert.match(f.render().text, /纠偏中/); await f.render().button('发送').onClick()
  assert.equal(f.calls.at(-1).action, 'send'); f.dispose()
})

test('Space and pointer holds emit one canonical WAV each; Stop cancels capture and releases mic', async () => {
  const f = desktop(); f.render(); await tick()
  const ptt = f.render().button('按住说话')
  const key = { code: 'Space', preventDefault() {} }
  ptt.onKeyDown(key); ptt.onKeyDown({ ...key, repeat: true }); await tick(); ptt.onKeyUp(key); await tick()
  const upload = f.calls.at(-1)
  assert.equal(upload.headers['x-voice-enhance-capture'], 'record')
  assert.equal(upload.bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(upload.bytes.readUInt32LE(24), 16000)
  assert.equal(upload.bytes.readInt16LE(44), -32768); assert.equal(upload.bytes.readInt16LE(48), 32767)
  const pointer = { button: 0, isPrimary: true, currentTarget: { setPointerCapture() {} } }
  ptt.onPointerDown(pointer); await tick(); ptt.onPointerUp(); await tick()
  ptt.onPointerDown(pointer); await tick(); await f.render().button('立即停止').onClick(); ptt.onPointerUp()
  assert.equal(f.calls.filter(c => c.action === 'audio').length, 2)
  assert.equal(f.calls.at(-1).action, 'stop'); assert.equal(f.stopped(), 3)
  f.dispose(); assert.deepEqual(f.events, {})
})

test('releasing while permission is pending and unmounting a hold discard late input', async () => {
  const f = desktop(); f.render(); await tick()
  const gate = Promise.withResolvers()
  f.sandbox.navigator.mediaDevices.getUserMedia = () => gate.promise
  const ptt = f.render().button('按住说话')
  ptt.onKeyDown({ code: 'Space', preventDefault() {} }); await tick(); ptt.onPointerUp()
  gate.resolve(f.microphone); await tick(); assert.equal(f.stopped(), 1)
  ptt.onKeyDown({ code: 'Space', preventDefault() {} }); await tick(); f.dispose(); await tick()
  assert.equal(f.stopped(), 2); assert.equal(f.calls.filter(c => c.action === 'discard').length, 2)
  assert.equal(f.calls.some(c => c.action === 'audio'), false)
})

test('all settings have bilingual controls and mode badges identify the last destination', async () => {
  const f = desktop(); f.render(); await tick()
  for (const [state, lastMode, label] of [['dictating', 'dictation', '语音输入法'], ['polishing', 'rewrite', '选中改写'], ['pasted', 'agent', 'DSH 对话']]) {
    Object.assign(f.status, { state, lastMode, lastTargetApp: 'Mail', lastTranscript: 'hello' })
    assert.match(f.render().text, new RegExp(`${label}.*Mail.*hello`))
  }
  f.english()
  const view = f.render()
  const controls = view.all.filter(x => x.props.name)
  assert.deepEqual(controls.map(c => c.props.name).sort(), Object.keys(defaults).sort())
  assert.match(view.text, /Auto-stop after pause · VAD endpoint.*Pause before auto-stop.*1.2s \(recommended\)/)
  assert.match(view.text, /Voice input hotkey.*Hold hotkey for one-turn style directive.*Quick history paste hotkey.*Screen context.*Polish dictation.*Rewrite selection/)
  assert.match(view.text, /DSH chat.*Mail.*hello/)
  f.dispose()
})

test('guided voiceprint enrollment displays reading prompt, records via click start/finish and advances prompts', async () => {
  const f = desktop()
  f.status.voiceprint = { voiceprintReady: true, enrolled: false, sampleCount: 0, engine: 'rust' }
  f.render(); await tick()
  let view = f.render()
  assert.equal(view.all.filter(x => x.props.role === 'tabpanel' && !x.props.hidden).length, 1)
  view.button('声纹与降噪').onClick()
  view = f.render()
  assert.equal(view.button('声纹与降噪')['aria-selected'], true)
  view.button('手动朗读快速采集').onClick()
  view = f.render()
  assert.match(view.text, /朗读示例 1 \/ 3/)
  assert.match(view.text, /你好，今天天气很不错/)

  // Start reading -> shows finish button -> click finish -> uploads WAV with enroll header
  view.button('开始朗读').onClick(); await tick()
  view = f.render()
  assert.match(view.text, /正在录音/)
  view.button('念完了，保存本句').onClick(); await tick(); await tick()
  const upload = f.calls.find(c => c.action === 'audio')
  assert.ok(upload)
  assert.equal(upload.headers['x-voice-enhance-action'], 'enroll')
  assert.match(f.render().text, /朗读示例 2 \/ 3/)
  f.dispose()
})

test('history entries support one-click concise and English repolish actions', async () => {
  const f = desktop()
  f.status.memory = {
    history: [{ id: 'h1', text: '我先试了方案A后来改成了方案B', rawText: '嗯我先试了方案A后来改成了方案B', mode: 'dictation', appName: 'Notes', createdAt: Date.now() }],
    totalHistory: 1, termCount: 0, correctionCount: 0, topTerms: [], replacements: [], snippets: [],
  }
  const origFetch = f.sandbox.fetch
  f.sandbox.fetch = async (path, opts) => {
    const body = opts?.body && JSON.parse(opts.body)
    if (body?.action === 'repolish') {
      f.calls.push(body)
      return { ok: true, json: async () => ({ text: 'Switched from plan A to plan B.' }) }
    }
    return origFetch(path, opts)
  }
  f.render(); await tick()
  const view = f.render()
  await view.button('译英文').onClick()
  await tick()
  assert.deepEqual(f.calls.at(-1), { action: 'repolish', text: '我先试了方案A后来改成了方案B', mode: 'en' })
  assert.match(f.render().text, /Switched from plan A to plan B\./)
  f.dispose()
})

test('Qwen3-ASR model status card shows install progress, mirror toggle, one-click install and prewarm', async () => {
  const f = desktop()
  f.status.qwen = {
    backend: 'mlx',
    modelId: 'mlx-community/Qwen3-ASR-1.7B-8bit',
    venvReady: false,
    runtimeReady: false,
    sherpaReady: false,
    modelDownloaded: false,
    modelSizeMb: 0,
    cachedModels: {
      'mlx-community/Qwen3-ASR-1.7B-8bit': { downloaded: false, sizeMb: 0 },
      'mlx-community/Qwen3-ASR-0.6B-bf16': { downloaded: true, sizeMb: 1200 },
    },
    audioModelsReady: false,
    audioModelsCount: 1,
    workerRunning: false,
    allReady: false,
    install: { state: 'idle', step: '', progress: 0, log: [], error: '' },
  }
  f.render(); await tick()
  let view = f.render()
  // Summary bar shows alert badge when model is missing; clicking jumps to Keys & STT tab
  view.button('千问模型未就绪 · 去安装').onClick()
  view = f.render()
  assert.equal(view.button('按键与引擎')['aria-selected'], true)
  assert.match(view.text, /千问本地模型安装状态.*未完整安装.*1\/3 待下载/)

  // Toggle hf-mirror and trigger one-click install
  view.button('国内镜像加速 (hf-mirror)').onClick()
  view = f.render()
  await view.button('一键安装千问模型与环境').onClick()
  assert.deepEqual(f.calls.at(-1), {
    action: 'install_qwen',
    model: 'mlx-community/Qwen3-ASR-1.7B-8bit',
    useMirror: true,
  })

  // Installing state shows progress, log, and cancel button
  f.status.qwen.install = { state: 'running', step: '正在下载模型…', progress: 70, log: ['Downloading 70%'], error: '' }
  view = f.render()
  assert.match(view.text, /安装中 · 70%.*正在下载模型.*Downloading 70%/)
  await view.button('取消安装').onClick()
  assert.deepEqual(f.calls.at(-1), { action: 'cancel_install_qwen' })

  // Ready state shows size and prewarm button
  f.status.qwen = {
    ...f.status.qwen,
    venvReady: true,
    runtimeReady: true,
    modelDownloaded: true,
    modelSizeMb: 2048,
    cachedModels: { 'mlx-community/Qwen3-ASR-1.7B-8bit': { downloaded: true, sizeMb: 2048 } },
    audioModelsReady: true,
    audioModelsCount: 3,
    allReady: true,
    install: { state: 'done', step: '完成', progress: 100, log: [], error: '' },
  }
  view = f.render()
  assert.match(view.text, /已安装就绪.*2\.0 GB.*3\/3 就绪/)
  await view.button('立即预热加载').onClick()
  assert.deepEqual(f.calls.at(-1), { action: 'prewarm_qwen', model: 'mlx-community/Qwen3-ASR-1.7B-8bit' })
  f.dispose()
})

test('npm update badge shows when newer version exists, expands details, supports DSH one-click update, disable and manual check', async () => {
  const f = desktop()
  f.status.update = {
    enabled: true,
    currentVersion: '0.8.0',
    latestVersion: '0.9.0',
    updateAvailable: true,
    checking: false,
    checkedAt: Date.now(),
    error: '',
    installKind: 'registry',
    canDshUpdate: true,
    updating: false,
    updateState: 'idle',
    updateStep: '',
    updateMessage: '',
    updateError: '',
    releaseUrl: 'https://github.com/baitouwuya/dsh-saylo/releases/tag/v0.9.0',
    npmUrl: 'https://www.npmjs.com/package/dsh-saylo',
    installCommand: 'npm install dsh-saylo@latest',
  }
  f.render(); await tick()
  let view = f.render()
  assert.match(view.text, /v0\.8\.0.*↑ v0\.9\.0/)
  view.button('↑ v0.9.0').onClick()
  view = f.render()
  assert.match(view.text, /通过 DSH 插件管理器更新/)

  // One-click DSH update triggers apply_update
  await view.button('一键更新到 v0.9.0').onClick()
  assert.deepEqual(f.calls.at(-1), { action: 'apply_update', version: '0.9.0' })

  // While updating, shows step and cancel button
  f.status.update.updating = true
  f.status.update.updateStep = 'installing'
  view = f.render()
  assert.match(view.text, /DSH 正在安装新版/)
  await view.button('取消更新').onClick()
  assert.deepEqual(f.calls.at(-1), { action: 'cancel_update' })

  // Back to idle: manual check and disable toggle
  f.status.update.updating = false
  f.status.update.updateStep = ''
  view = f.render()
  await view.button('立即检查').onClick()
  assert.deepEqual(f.calls.at(-1), { action: 'check_update' })

  await view.button('关闭检测').onClick()
  assert.deepEqual(f.calls.at(-1), { action: 'settings', settings: { checkUpdates: false } })
  f.dispose()
})
