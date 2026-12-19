// DSH's zero-build web entry. React and the session binding belong to the desktop client.
window.__ModuleLoader__.load({
  id: '@local/dsh-voice-enhance',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react')
    const panel = 'voice-enhance', route = '/voice-enhance'
    const phases = {
      idle: ['就绪', 'Ready'], preparing: ['准备中', 'Preparing'], listening: ['聆听中', 'Listening'], transcribing: ['转写中', 'Transcribing'],
      dictating: ['语音输入', 'Dictating'], polishing: ['智能润色', 'Polishing'], pasted: ['已上屏', 'Pasted'],
      executing: ['执行中', 'Executing'], steering: ['纠偏中', 'Steering'], error: ['出错', 'Error'],
    }
    const voicePrompts = [
      [
        '你好，今天天气很不错，我正在录入自己的专属声纹，用来屏蔽周围的噪音和旁人声音。',
        'Hello, I am recording my personal voiceprint so background noise and other speakers can be filtered out.',
      ],
      [
        '帮我打开 DeepSeek 和终端，把 Qwen3 语音输入的配置检查一下，确认没有报错。',
        'Please open DeepSeek and the terminal, check my Qwen3 voice input settings, and make sure everything works.',
      ],
      [
        '如果附近有同事在聊天，系统会自动过滤掉别人的声音，只保留我自己说的内容。',
        'If someone nearby is talking, the system will ignore other voices and keep only my own speech.',
      ],
    ]

    async function request(data, captureId, extraHeaders) {
      const response = await fetch(route, data === undefined ? {} : {
        method: 'POST', headers: extraHeaders ? { 'content-type': 'audio/wav', ...extraHeaders }
          : captureId ? { 'content-type': 'audio/wav', 'x-voice-enhance-capture': captureId }
          : { 'content-type': 'application/json' }, body: (captureId || extraHeaders) ? data : JSON.stringify(data),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error)
      return result
    }

    function encodeWave(samples) {
      const buffer = new ArrayBuffer(44 + samples.length * 2), view = new DataView(buffer)
      function ascii(at, value) { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)) }
      ascii(0, 'RIFF'); ascii(8, 'WAVEfmt '); ascii(36, 'data')
      for (const [at, n] of [[4, buffer.byteLength - 8], [16, 16], [24, 16000], [28, 32000], [40, buffer.byteLength - 44]]) {
        view.setUint32(at, n, true)
      }
      for (const [at, n] of [[20, 1], [22, 1], [32, 2], [34, 16]]) view.setUint16(at, n, true)
      samples.forEach((v, i) => view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, v * 32768)), true))
      return buffer
    }
    async function toWave(blob, limit) {
      const decoder = new OfflineAudioContext(1, 1, 16000)
      const decoded = await decoder.decodeAudioData(await blob.arrayBuffer())
      const output = new OfflineAudioContext(1, Math.min(decoded.length, limit * 16000), 16000)
      const source = output.createBufferSource()
      source.buffer = decoded
      source.connect(output.destination)
      source.start()
      return encodeWave((await output.startRendering()).getChannelData(0))
    }

    // A hold owns one capture id. Release before permission, blur, Stop and unmount must not leak a mic.
    function recorder(report, refresh) {
      let held
      function clean(job) {
        clearTimeout(job.timer)
        if (job.rec?.state === 'recording') job.rec.stop()
        job.stream?.getTracks().forEach(track => track.stop())
      }
      function cancel(job = held) {
        if (!job) return
        job.cancelled = true
        if (held === job) held = undefined
        clean(job)
        if (job.id) request({ action: 'discard', captureId: job.id }).then(refresh, report)
      }
      async function begin(limit) {
        if (held) return
        const job = held = {}
        try {
          job.id = (await request({ action: 'listen' })).captureId
          if (job.cancelled) return cancel(job)
          refresh()
          job.stream = await navigator.mediaDevices.getUserMedia({ audio: true })
          if (job.cancelled) return clean(job)
          const chunks = [], rec = job.rec = new MediaRecorder(job.stream)
          rec.ondataavailable = e => chunks.push(e.data)
          rec.onerror = e => { cancel(job); report(e.error) }
          rec.onstop = async () => {
            if (job.cancelled) return
            try {
              const wav = await toWave(new Blob(chunks, { type: rec.mimeType }), limit)
              if (!job.cancelled) await request(wav, job.id)
            } catch (e) { if (!job.cancelled) { cancel(job); report(e) } }
            finally { if (held === job) held = undefined; refresh() }
          }
          rec.start()
          job.timer = setTimeout(release, limit * 1000)
        } catch (e) { if (!job.cancelled) { cancel(job); report(e) } }
      }
      function release() {
        if (!held || held.released) return
        held.released = true
        if (!held.rec) cancel()
        else clean(held)
      }
      function blur() { if (held && !held.released) cancel() }
      return { begin, release, blur, cancel: () => cancel() }
    }

    function voiceprintRecorder(onState, onDone, report) {
      let held
      function clean(job) {
        clearTimeout(job.timer)
        if (job.rec?.state === 'recording') job.rec.stop()
        job.stream?.getTracks().forEach(track => track.stop())
      }
      function cancel(job = held) {
        if (!job) return
        job.cancelled = true
        if (held === job) held = undefined
        clean(job)
        onState('idle')
      }
      async function begin() {
        if (held) return
        const job = held = {}
        onState('recording')
        try {
          job.stream = await navigator.mediaDevices.getUserMedia({ audio: true })
          if (job.cancelled) return clean(job)
          const chunks = [], rec = job.rec = new MediaRecorder(job.stream)
          rec.ondataavailable = e => chunks.push(e.data)
          rec.onerror = e => { cancel(job); report(e.error) }
          rec.onstop = async () => {
            if (job.cancelled) return
            onState('saving')
            try {
              const wav = await toWave(new Blob(chunks, { type: rec.mimeType }), 15)
              if (!job.cancelled) {
                const res = await request(wav, null, { 'x-voice-enhance-action': 'enroll' })
                onDone(res.voiceprint)
              }
            } catch (e) { if (!job.cancelled) report(e) }
            finally { if (held === job) held = undefined; onState('idle') }
          }
          rec.start()
          job.timer = setTimeout(release, 14000)
        } catch (e) { if (!job.cancelled) { cancel(job); report(e) } }
      }
      function release() {
        if (!held || held.released) return
        held.released = true
        if (!held.rec) cancel()
        else clean(held)
      }
      function blur() { if (held && !held.released) cancel() }
      return { begin, release, blur, cancel: () => cancel() }
    }

    function Icon({ size = 20 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('rect', { x: 9, y: 2, width: 6, height: 13, rx: 3 }),
      h('path', { d: 'M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6' }))
    }

    const css = `
    .ve-page{height:100%;min-height:0;overflow:auto;box-sizing:border-box;color:var(--dsw-alias-label-primary,#edf0f4);background:var(--dsw-alias-bg-layer-1,#15171a);font:14px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;--line:var(--dsw-alias-border-l1,#2c3138);--muted:var(--dsw-alias-label-secondary,#9ba4b0);--tint:color-mix(in srgb,currentColor 4.5%,transparent);--card:color-mix(in srgb,currentColor 3.5%,transparent);--accent:#8be4c4;--accent-ink:#0e332a}
    .ve-page *{box-sizing:border-box}.ve-page main{max-width:860px;margin:auto;padding:clamp(20px,4vw,44px) clamp(16px,3.5vw,40px) 96px}
    .ve-page header,.ve-row,.ve-actions,.ve-mark,.ve-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
    .ve-page h1,.ve-page h2,.ve-page h3,.ve-page p{margin:0}.ve-page h1{font-size:24px;letter-spacing:-.5px;font-weight:650}.ve-page h2{font-size:15px;font-weight:620}.ve-page h3{font-size:13px;font-weight:600;letter-spacing:.2px;color:var(--muted);text-transform:uppercase}
    .ve-page small,.ve-dim{color:var(--muted);font-size:12px;line-height:1.45}
    .ve-page button,.ve-page input,.ve-page select{font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:9px;padding:7px 13px;transition:background .15s,border-color .15s,opacity .15s}
    .ve-page button,.ve-page select,.ve-page input[type=checkbox]{cursor:pointer}.ve-page button:hover:not(:disabled){background:var(--tint);border-color:color-mix(in srgb,currentColor 24%,transparent)}.ve-page :disabled{opacity:.42;cursor:default}
    .ve-page button:focus-visible,.ve-page input:focus-visible,.ve-page select:focus-visible{outline:2px solid #50b99c;outline-offset:2px}
    .ve-page .ve-primary{background:var(--accent);color:var(--accent-ink);border-color:transparent;font-weight:600}.ve-page .ve-primary:hover:not(:disabled){background:#a2eed4}
    .ve-page .ve-danger{background:rgba(237,119,119,.16);color:#ff9494;border-color:rgba(237,119,119,.45);font-weight:600}.ve-page .ve-danger:hover:not(:disabled){background:rgba(237,119,119,.24)}
    .ve-page .ve-pill{font-size:12px;display:inline-flex;align-items:center;gap:6px;padding:4px 10px;background:var(--tint);border:1px solid var(--line);border-radius:20px;white-space:nowrap}.ve-pill:before{content:'';width:7px;height:7px;border-radius:50%;background:#48bc95}.ve-pill[data-warn=true]:before{background:#e6a14c}.ve-pill[data-live=true]:before{background:#ff6b6b;box-shadow:0 0 0 4px rgba(255,107,107,.24)}
    .ve-summary{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
    .ve-tabs{display:flex;gap:6px;margin-top:18px;padding:4px;border-radius:12px;background:var(--tint);border:1px solid var(--line);overflow-x:auto}
    .ve-tab{flex:1;min-width:110px;border:0;border-radius:9px;padding:8px 12px;font-size:13px;font-weight:550;color:var(--muted);display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap}
    .ve-tab:hover:not(:disabled){color:inherit;background:color-mix(in srgb,currentColor 6%,transparent)}
    .ve-tab[aria-selected=true]{background:var(--dsw-alias-bg-layer-1,#15171a);color:var(--dsw-alias-label-primary,#edf0f4);box-shadow:0 1px 4px rgba(0,0,0,.28)}
    .ve-tab-badge{font-size:11px;padding:1px 6px;border-radius:10px;background:var(--tint);color:var(--muted)}
    .ve-tab[aria-selected=true] .ve-tab-badge{background:rgba(139,228,196,.16);color:#8be4c4}
    .ve-panel[hidden]{display:none}
    .ve-actions{margin:18px 0 12px;justify-content:flex-start}.ve-actions button{min-height:38px;font-weight:550}
    .ve-page .ve-ptt{flex:1;min-width:160px;min-height:42px;touch-action:none;user-select:none;background:var(--accent);color:var(--accent-ink);border:0;display:flex;align-items:center;gap:9px;justify-content:center}.ve-page .ve-ptt:hover:not(:disabled){background:#a2eed4}.ve-page .ve-ptt[aria-pressed=true]{background:#f6cb82}
    .ve-page .ve-stop,.ve-alert{color:var(--dsw-alias-state-error-primary,#ed7777)}.ve-page .ve-link{color:inherit;text-decoration:underline;text-underline-offset:3px;padding:0;border:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
    .ve-card{padding:18px 20px;border:1px solid var(--line);border-radius:14px;background:var(--card);overflow-wrap:anywhere;margin-top:18px}
    .ve-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}
    .ve-log-text{font-size:15px;margin-top:8px;white-space:pre-wrap;line-height:1.6}
    .ve-prompt-box{margin:14px 0 12px;padding:16px 18px;border-radius:12px;border:1px solid rgba(139,228,196,.38);background:rgba(139,228,196,.06)}
    .ve-prompt-box[data-rec=true]{border-color:rgba(255,107,107,.65);background:rgba(255,107,107,.08)}
    .ve-prompt-quote{font-size:17px;line-height:1.65;font-weight:550;margin-top:8px;letter-spacing:.15px}
    .ve-dots{display:inline-flex;align-items:center;gap:6px}.ve-dot{width:8px;height:8px;border-radius:50%;background:var(--line)}.ve-dot[data-done=true]{background:#48bc95}.ve-dot[data-cur=true]{background:#8be4c4;box-shadow:0 0 0 3px rgba(139,228,196,.22)}
    .ve-group{margin-top:16px;padding:16px 20px 6px;border:1px solid var(--line);border-radius:14px;background:var(--card)}
    .ve-group-head{margin-bottom:6px;padding-bottom:10px;border-bottom:1px solid var(--line)}.ve-group-head p{margin-top:2px;font-size:12px;color:var(--muted)}
    .ve-list{display:flex;flex-direction:column}
    .ve-item{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:13px 0;border-bottom:1px solid color-mix(in srgb,var(--line) 70%,transparent);transition:opacity .15s}
    .ve-item:last-child{border-bottom:0}.ve-item[data-dim=true]{opacity:.46}
    .ve-item-meta{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}.ve-item-title{font-size:14px;font-weight:500}.ve-item-desc{font-size:12px;color:var(--muted);line-height:1.4}
    .ve-item select,.ve-item input[type=text],.ve-item input[type=url],.ve-item input[type=password]{background:var(--dsw-alias-bg-layer-1,#15171a);font-size:13px;padding:6px 10px;width:230px;max-width:46vw;flex-shrink:0}
    .ve-page input[type=checkbox]{appearance:none;width:38px;height:22px;padding:2px;border-radius:22px;background:#5e6570;border:0;flex-shrink:0;transition:background .15s}.ve-page input[type=checkbox]:before{content:'';display:block;width:18px;height:18px;border-radius:50%;background:white;transition:transform .15s}.ve-page input:checked{background:#299875}.ve-page input:checked:before{transform:translateX(16px)}
    .ve-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}.ve-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:14px;border:1px solid var(--line);font-size:12px;background:var(--dsw-alias-bg-layer-1,#15171a)}.ve-chip button{padding:0 2px;border:0;font-size:12px;opacity:.65}.ve-chip button:hover{opacity:1;background:transparent}
    .ve-hist{margin-top:12px;max-height:220px;overflow:auto;display:flex;flex-direction:column;gap:8px}.ve-hist-item{padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#15171a)}.ve-hist-item p{font-size:13px;margin:6px 0 0;white-space:pre-wrap}.ve-mini{padding:4px 9px;font-size:12px}
    .ve-savebar{position:sticky;bottom:14px;margin-top:20px;padding:12px 16px;border-radius:12px;border:1px solid rgba(139,228,196,.42);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#15171a) 92%,transparent);backdrop-filter:blur(12px);box-shadow:0 8px 28px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:space-between;gap:12px;z-index:10}
    .ve-page footer{margin-top:18px}.ve-alert{margin-top:10px;overflow-wrap:anywhere}
    `

    function Panel({ t, open }) {
      const [status, setStatus] = useState(), [draft, setDraft] = useState({})
      const [tab, setTab] = useState('overview')
      const [error, setError] = useState('')
      const [enrollOpen, setEnrollOpen] = useState(false)
      const [promptIdx, setPromptIdx] = useState(0)
      const [enrollPhase, setEnrollPhase] = useState('idle'), [enrollNote, setEnrollNote] = useState('')
      const [newTerm, setNewTerm] = useState(''), [copiedId, setCopiedId] = useState('')
      const serial = useRef(0), mic = useRef(null), enrollMic = useRef(null)
      function report(e) { setError(e.message) }
      async function refresh() {
        const n = ++serial.current
        try {
          const next = await request()
          if (serial.current === n) setStatus(next)
        } catch (e) { if (serial.current === n) report(e) }
      }
      useEffect(() => {
        mic.current = recorder(report, refresh)
        enrollMic.current = voiceprintRecorder(
          setEnrollPhase,
          vp => {
            const count = vp?.sampleCount ?? 1
            setEnrollNote(t(
              `✓ 已保存第 ${count} 段声纹（${vp?.durationSec ?? 0}s）${count < 3 ? '，建议继续念下一句提升准确度' : '，声纹已很充分！'}`,
              `✓ Saved sample #${count} (${vp?.durationSec ?? 0}s)${count < 3 ? ' — read the next prompt for best accuracy' : ' — ready to use!'}`,
            ))
            setPromptIdx(prev => (prev + 1) % voicePrompts.length)
            refresh()
          },
          report,
        )
        const stop = () => { mic.current.blur(); enrollMic.current.blur() }
        window.addEventListener('blur', stop)
        refresh()
        const timer = setInterval(refresh, 1200)
        return () => { clearInterval(timer); window.removeEventListener('blur', stop); stop(); serial.current++ }
      }, [])
      async function action(run) {
        setError('')
        try { await run() } catch (e) { report(e) }
        await refresh()
      }
      if (!status) return h('div', { className: 've-page' }, h('main', null, error || t('正在连接…', 'Connecting…')))
      const { state, sessionId, stt, settings, paused } = status
      const values = { ...settings, ...draft }
      const dirtyCount = Object.keys(draft).length
      const listening = state === 'listening'
      const modes = { dictation: t('语音输入法', 'Dictation'), rewrite: t('选中改写', 'Selection rewrite'),
        agent: t('DSH 对话', 'DSH chat'), approval: t('语音授权', 'Voice approval') }
      const keyLabels = { right_option: 'Right ⌥', 'option+space': '⌥ Space', f5: 'F5', off: t('关闭', 'Off') }
      const hotkeys = [['f5', 'F5'], ['right_option', 'Right ⌥'], ['option+space', '⌥ Space'], ['off', t('关闭', 'Off')]]
      const actions = [['agent', modes.agent], ['dictation', modes.dictation]]
      const ready = !status.approval && settings.enabled && sessionId && !paused && stt.ready && !['transcribing', 'dictating', 'polishing'].includes(state)
      const label = paused ? t('内存守护已暂停', 'Memory Guard paused') : !settings.enabled ? t('已关闭', 'Disabled') : t(...phases[state])
      const button = (text, run, opts) => h('button', { type: 'button', onClick: () => action(run), ...opts }, text)

      const field = (key, title, options, extra = {}) => {
        const value = values[key]
        const type = extra.inputType ?? (typeof settings[key] === 'boolean' ? 'checkbox' : 'text')
        const change = e => {
          const next = options ? e.target.value : type === 'checkbox' ? e.target.checked : e.target.value
          setDraft(prev => {
            const copy = { ...prev, [key]: next }
            if (copy[key] === settings[key]) delete copy[key]
            return copy
          })
        }
        return h('label', { className: 've-item', 'data-dim': extra.dim ? 'true' : undefined },
          h('span', { className: 've-item-meta' },
            h('span', { className: 've-item-title' }, title),
            extra.desc && h('span', { className: 've-item-desc' }, extra.desc)),
          options ? h('select', { value, onChange: change, name: key },
            ...options.map(([id, name]) => h('option', { key: id, value: id }, name))) :
            h('input', { type, onChange: change, name: key, ...(type === 'checkbox' ? { checked: value } :
              { value: value ?? '', placeholder: extra.placeholder ?? '' }) }))
      }

      const group = (title, desc, ...children) => h('div', { className: 've-group' },
        h('div', { className: 've-group-head' }, h('h2', null, title), desc && h('p', null, desc)),
        h('div', { className: 've-list' }, ...children))

      function begin() { setError(''); mic.current.begin(stt.maxDurationSeconds) }
      function release() { mic.current.release() }

      const vp = status.voiceprint
      const sampleCount = vp?.sampleCount ?? 0
      const currentPrompt = t(...voicePrompts[promptIdx % voicePrompts.length])
      const extKey = status.externalHotkeys?.[0]
      const tabs = [
        ['overview', t('概览与历史', 'Overview'), status.memory?.totalHistory ? String(status.memory.totalHistory) : null],
        ['hotkeys', t('按键与引擎', 'Keys & STT'), keyLabels[settings.pttHotkey] || settings.pttHotkey],
        ['memory', t('润色与词库', 'Polish & Lexicon'), status.memory?.termCount ? `${status.memory.termCount}` : null],
        ['voiceprint', t('声纹与降噪', 'Voiceprint & Audio'), vp?.enrolled ? `${sampleCount}/3` : t('未录', 'New')],
      ]

      return h('div', { className: 've-page' }, h('main', null,
        h('header', null,
          h('div', { className: 've-mark' }, h(Icon, { size: 28 }), h('h1', null, t('语音强化', 'Voice Enhance'))),
          h('span', { className: 've-pill', role: 'status', 'data-warn': paused || !settings.enabled || state === 'error' }, label)),

        h('div', { className: 've-summary' },
          h('span', { className: 've-pill' }, t(`输入快捷键：${keyLabels[settings.pttHotkey] || settings.pttHotkey}`, `Key: ${keyLabels[settings.pttHotkey] || settings.pttHotkey}`)),
          h('span', { className: 've-pill', 'data-warn': !stt.ready }, `${stt.providerId || 'auto'} (${stt.phase})`),
          vp?.engine === 'rust' && h('span', { className: 've-pill' }, t('Rust 32ms 音频核', 'Rust 32ms audio core')),
          extKey && h('span', { className: 've-pill' }, t(`外部按键：${extKey.label || extKey.id} (${keyLabels[extKey.hotkey] || extKey.hotkey})`, `External: ${extKey.label || extKey.id} (${keyLabels[extKey.hotkey] || extKey.hotkey})`)),
          sessionId ? button(sessionId, () => open(sessionId), { className: 've-link' })
            : h('small', null, t('DSH 对话需先打开会话', 'Open a session for DSH chat'))),

        (error || status.error) && h('div', { role: 'alert', className: 've-alert' }, error || status.error),

        status.approval && h('section', { className: 've-card', role: 'status' },
          h('small', null, t('需要授权 · 请在悬浮窗或会话中处理', 'Approval needed · use the widget or conversation')),
          h('h2', null, status.approval.target || status.approval.title),
          h('p', { className: 've-log-text' }, status.approval.detail)),

        // Top Navigation Tabs
        h('nav', { className: 've-tabs', role: 'tablist' }, ...tabs.map(([id, title, badge]) =>
          h('button', {
            key: id,
            type: 'button',
            role: 'tab',
            className: 've-tab',
            'aria-selected': tab === id,
            onClick: () => setTab(id),
          }, title, badge && h('span', { className: 've-tab-badge' }, badge)))),

        // Wrap tab panels inside one form so edits across tabs share the sticky Save bar seamlessly.
        h('form', { onSubmit(e) {
          e.preventDefault()
          action(async () => {
            await request({ action: 'settings', settings: draft })
            setDraft({})
          })
        } },

          // TAB 1: Overview & History
          h('div', { className: 've-panel', role: 'tabpanel', hidden: tab !== 'overview' },
            h('section', { className: 've-card' },
              h('div', { className: 've-row' },
                h('small', null, t('上次转写', 'Last transcript'), status.lastTranscriptAt && `  ${new Date(status.lastTranscriptAt).toLocaleTimeString()}`),
                h('div', { className: 've-mark' },
                  status.lastMode && h('span', { className: 've-pill' }, modes[status.lastMode], status.lastTargetApp && ` · ${status.lastTargetApp}`),
                  status.lastFiltered === 'non_owner' && h('span', { className: 've-pill', 'data-warn': true },
                    t('已过滤非机主声音', 'Filtered non-owner'), status.lastSpeakerScore != null && ` (${status.lastSpeakerScore})`),
                  status.lastFiltered === 'no_speech' && h('span', { className: 've-pill', 'data-warn': true },
                    t('已过滤纯噪音', 'Filtered noise')),
                  !status.lastFiltered && status.lastSpeakerScore != null && h('span', { className: 've-pill' },
                    t(`声纹 ${status.lastSpeakerScore}`, `Voice ${status.lastSpeakerScore}`)),
                  status.awaitingSend && button(t('发送', 'Send'), () => request({ action: 'send' })))),
              h('p', { className: 've-log-text' }, status.lastTranscript || t('尚无语音记录', 'No voice input yet')),
              h('div', { className: 've-actions', style: { margin: '14px 0 0' } },
                h('button', { type: 'button', className: 've-ptt', disabled: !ready, 'aria-pressed': listening,
                  onPointerDown(e) { if (e.button === 0 && e.isPrimary) { e.currentTarget.setPointerCapture(e.pointerId); begin() } },
                  onPointerUp: release, onPointerCancel: () => mic.current.cancel(),
                  onKeyDown(e) { if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) begin() } },
                  onKeyUp(e) { if (e.code === 'Space') { e.preventDefault(); release() } },
                  onBlur: () => mic.current.blur(),
                }, h('svg', { width: 18, height: 18, viewBox: '0 0 20 20', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': true },
                  h('path', { d: 'M2 9v2m4-6v10m4-13v16m4-12v8m4-5v2' })),
                listening ? t('松开转写', 'Release to transcribe') : t('按住说话', 'Hold to talk')),
                button(t('立即停止', 'Stop now'), async () => { mic.current.cancel(); await request({ action: 'stop' }) }, { className: 've-stop' }))),

            h('section', { className: 've-card' },
              h('div', { className: 've-card-head' },
                h('div', null,
                  h('h2', null, t('历史语音记录', 'Voice history')),
                  h('small', null, t('保留最近 80 条语音输入（密码框自动跳过），点击可一键复制。', 'Keeps recent voice inputs locally (skips password fields).'))),
                (status.memory?.totalHistory ?? 0) > 0 && button(t('清空历史', 'Clear history'), () => request({ action: 'clear_history' }), { className: 've-mini' })),
              status.memory?.history?.length > 0
                ? h('div', { className: 've-hist', style: { maxHeight: '340px' } }, ...status.memory.history.map(item => h('div', { key: item.id, className: 've-hist-item' },
                  h('div', { className: 've-row' },
                    h('small', null, new Date(item.createdAt).toLocaleTimeString(), item.appName && ` · ${item.appName}`, item.mode && ` · ${modes[item.mode] || item.mode}`),
                    h('button', {
                      type: 'button', className: 've-mini',
                      onClick() { navigator.clipboard?.writeText?.(item.text); setCopiedId(item.id) },
                    }, copiedId === item.id ? t('已复制', 'Copied') : t('复制', 'Copy'))),
                  h('p', null, item.text))))
                : h('small', null, t('还没有历史记录，按 F5 说一句话试试吧。', 'No history yet — press your hotkey and speak.')))),

          // TAB 2: Hotkeys, Engine & DSH Integration
          h('div', { className: 've-panel', role: 'tabpanel', hidden: tab !== 'hotkeys' },
            group(t('快捷按键与输入方式', 'Hotkeys & input mode'),
              t('设置语音输入法的触发按键、浮窗与麦克风响应方式。', 'Configure how voice input is triggered and displayed.'),
              field('enabled', t('启用语音强化', 'Enable Voice Enhance'), null, {
                desc: t('总开关；关闭后不再监听全局快捷键，也不显示悬浮条。', 'Master switch for global hotkeys and floating overlay.'),
              }),
              field('inputMode', t('主键输入模式', 'Primary input mode'), [['dictation', modes.dictation], ['smart', t('智能路由（输入框写字 / 其他发对话）', 'Smart routing')], ['agent', modes.agent]], {
                desc: t('推荐设为「语音输入法」，随时按快捷键往任意应用打字。', 'Dictation types into any app; Smart auto-routes based on focus.'),
              }),
              field('pttHotkey', t('语音输入快捷键', 'Voice input hotkey'), hotkeys, {
                desc: t('MacBook 推荐直接使用 F5（听写键）。', 'F5 (Dictation key) is recommended on MacBook.'),
              }),
              field('triggerMode', t('语音输入触发方式', 'Voice input trigger'), [
                ['toggle', t('点按开关（按一下开始，再按结束）', 'Toggle (tap to start/stop)')],
                ['hold', t('长按说话（松手结束）', 'Hold to talk')],
                ['hybrid', t('混合（短按开关 / 长按松手）', 'Hybrid (tap toggle / hold PTT)')],
              ], {
                desc: t('点按模式解放双手，适合连续说长句。', 'Toggle mode is hands-free for longer sentences.'),
              }),
              field('floatingWidget', t('悬浮语音条', 'Floating widget'), null, {
                desc: t('说话时在顶部中央显示实时伸展细条；平时自动隐藏。', 'Shows a slim expanding pill at top-center while active.'),
              }),
              field('micWarmMode', t('麦克风预热', 'Microphone warm-up'), [
                ['smart', t('智能热备（推荐，3 分钟内零等待）', 'Smart (recommended, warm for 3 min)')],
                ['always', t('始终热备（随时 0 延迟开口）', 'Always warm (instant start)')],
                ['off', t('关闭（每次重新启动麦克风）', 'Off (cold start every time)')],
              ], {
                desc: t('保持麦克风就绪可消除开头等待与漏字。', 'Keeps the mic warm to prevent clipping the start of speech.'),
              }),
              field('secondaryHotkey', extKey
                ? t(`副快捷键（当前由「${extKey.label || extKey.id}」注册为 ${keyLabels[extKey.hotkey] || extKey.hotkey}）`,
                  `Secondary hotkey (bound by ${extKey.label || extKey.id}: ${keyLabels[extKey.hotkey] || extKey.hotkey})`)
                : t('副快捷键', 'Secondary hotkey'), hotkeys, {
                dim: Boolean(extKey),
                desc: extKey ? t('外部插件已注册独立快捷键，此处仅作未接管时的备用。', 'Managed by an external plugin; acts as fallback only.')
                  : t('可选绑定第二个快捷键，用于快速切换另一种输入模式。', 'Optional second hotkey for an alternate voice action.'),
              }),
              field('secondaryAction', t('副键操作', 'Secondary action'), actions, {
                dim: Boolean(extKey) || values.secondaryHotkey === 'off',
                desc: t('未由外部插件接管时，按下副快捷键执行的操作。', 'Action taken when using the built-in secondary hotkey.'),
              })),

            group(t('语音识别引擎', 'Speech recognition engine'),
              t('默认推荐使用本机 Qwen3-ASR (MLX)，离线实时边说边出字。', 'Local Qwen3-ASR (MLX) provides fast offline streaming captions.'),
              field('sttProvider', t('语音识别引擎', 'Transcription provider'), [
                ['qwen3-asr-local', t('本机 Qwen3-ASR (MLX · 推荐)', 'Local Qwen3-ASR (MLX)')],
                ['custom-openai-stt', t('自定义 OpenAI 兼容接口', 'Custom OpenAI-compatible STT')],
                ['auto', t('跟随 DSH 默认', 'Follow DSH default')],
                ['sensevoice-local', t('本机 SenseVoice', 'Local SenseVoice')],
                ['deepseek-asr', t('DeepSeek 云端', 'DeepSeek Cloud')],
              ]),
              field('qwenAsrModel', t('Qwen3-ASR 模型', 'Qwen3-ASR model'), [
                ['mlx-community/Qwen3-ASR-1.7B-8bit', t('1.7B-8bit（精度最高 · 推荐）', '1.7B-8bit (recommended)')],
                ['mlx-community/Qwen3-ASR-0.6B-bf16', t('0.6B-bf16（极速轻量）', '0.6B-bf16 (fastest)')],
                ['mlx-community/Qwen3-ASR-0.6B-8bit', t('0.6B-8bit（超省内存）', '0.6B-8bit (compact)')],
                ['mlx-community/Qwen3-ASR-1.7B-4bit', t('1.7B-4bit（均衡）', '1.7B-4bit (balanced)')],
              ], {
                dim: values.sttProvider !== 'qwen3-asr-local',
                desc: t('1.7B 中英混说最准；0.6B 响应更快、占用更小。', '1.7B has top bilingual accuracy; 0.6B is even faster.'),
              }),
              field('customSttUrl', t('自定义 STT 地址 (URL)', 'Custom STT endpoint URL'), null, {
                inputType: 'url', placeholder: 'http://127.0.0.1:8000/v1/audio/transcriptions',
                dim: values.sttProvider !== 'custom-openai-stt',
              }),
              field('customSttModel', t('自定义 STT 模型名', 'Custom STT model'), null, {
                inputType: 'text', placeholder: 'whisper-large-v3-turbo',
                dim: values.sttProvider !== 'custom-openai-stt',
              }),
              field('customSttApiKey', t('自定义 STT API Key（可选）', 'Custom STT API key'), null, {
                inputType: 'password', placeholder: 'sk-...',
                dim: values.sttProvider !== 'custom-openai-stt',
              })),

            group(t('DSH 对话与语音授权', 'DSH chat & voice approvals'),
              t('配合 DSH 会话或外部插件语音发指令与授权。', 'Settings for voice commands sent to DSH sessions and approvals.'),
              field('autoSendVoice', t('DSH 对话松开自动发送', 'DSH chat auto-send on release'), null, {
                desc: t('关闭后需在概览页点击「发送」确认后再发出。', 'When off, lets you review transcripts before sending.'),
              }),
              field('voiceApproval', t('语音授权', 'Voice approvals'), null, {
                desc: t('弹出授权卡片时，可直接说「允许 / 拒绝」完成确认。', 'Say “allow” or “deny” when an approval card appears.'),
              }))),

          // TAB 3: Polishing & Adaptive Lexicon
          h('div', { className: 've-panel', role: 'tabpanel', hidden: tab !== 'memory' },
            group(t('文本润色与上下文记忆', 'Polishing & adaptive memory'),
              t('控制口语整理力度、选中改写与个人词库学习。', 'Tune how spoken text is cleaned up and remembered.'),
              field('screenContext', t('屏幕上下文（前台窗口文字）', 'Screen context (front window OCR)'), null, {
                desc: t('识别当前窗口里的术语与人名，提高专业词识别率（密码框自动跳过）。', 'Reads visible window terms to boost accuracy (skips passwords).'),
              }),
              field('dictationPolish', t('智能润色', 'Polish dictation for the current app'), null, {
                desc: t('说完后用 Flash 轻量整理标点、错别字与口语填充词。', 'Cleans up punctuation, homophones, and filler words after speech.'),
              }),
              field('polishLevel', t('润色程度', 'Polish level'), [
                ['faithful', t('轻度清理（保留完整过程，仅去语气词与错别字）', 'Faithful (keep full wording, fix fillers & typos)')],
                ['standard', t('标准润色（通顺自然）', 'Standard (balanced)')],
                ['concise', t('精简提炼（去冗余）', 'Concise (tighten rambling)')],
              ], {
                dim: !values.dictationPolish,
                desc: t('想保留完整思路与中间过程，请选「轻度清理」。', 'Choose Faithful to keep your full thought process intact.'),
              }),
              field('selectionRewrite', t('选中改写', 'Rewrite selection by voice'), null, {
                desc: t('选中文字后说「翻译成英文 / 改委婉一点」直接原地替换。', 'Select text and say an edit command to transform it in place.'),
              }),
              field('adaptiveMemory', t('越用越懂你（个人词库与连续上下文）', 'Adaptive IME memory'), null, {
                desc: t('记住同应用近 10 分钟输入与常用术语，自动越用越准。', 'Remembers recent app context, terms, and recurring corrections.'),
              }),
              field('voiceCorrection', t('DSH 对话上下文纠错', 'Context voice correction'), null, {
                desc: t('发给 DSH 会话前，结合当前会话修正同音误识。', 'Fixes ASR homophones using active DSH session context.'),
              })),

            h('section', { className: 've-card' },
              h('div', { className: 've-card-head' },
                h('div', null,
                  h('h2', null, t('个人词库', 'Personal lexicon')),
                  h('small', null, t('自动累积你的常用词、人名和纠错习惯，也可手动置顶添加。', 'Learns your frequent terms automatically, or pin custom ones below.'))),
                h('span', { className: 've-pill' }, t(
                  `${status.memory?.termCount ?? 0} 词 · ${status.memory?.correctionCount ?? 0} 纠错`,
                  `${status.memory?.termCount ?? 0} terms · ${status.memory?.correctionCount ?? 0} fixes`,
                ))),
              h('div', { className: 've-actions', style: { margin: '8px 0 6px' } },
                h('input', {
                  type: 'text',
                  value: newTerm,
                  style: { flex: 1, minWidth: '180px' },
                  placeholder: t('手动添加人名 / 项目名 / 术语，回车保存…', 'Add custom name or term, press Enter…'),
                  onChange: e => setNewTerm(e.target.value),
                  onKeyDown(e) {
                    if (e.key === 'Enter' && newTerm.trim()) {
                      e.preventDefault()
                      action(async () => { await request({ action: 'add_term', term: newTerm.trim() }); setNewTerm('') })
                    }
                  },
                }),
                button(t('添加词条', 'Add term'), async () => {
                  if (!newTerm.trim()) return
                  await request({ action: 'add_term', term: newTerm.trim() })
                  setNewTerm('')
                }, { disabled: !newTerm.trim() }),
                ((status.memory?.termCount ?? 0) > 0 || (status.memory?.correctionCount ?? 0) > 0) && button(t('重置记忆', 'Reset memory'), () => request({ action: 'clear_memory' }))),
              status.memory?.topTerms?.length > 0
                ? h('div', { className: 've-chips' },
                  ...status.memory.topTerms.map(item => h('span', { key: item.term, className: 've-chip' },
                    item.term,
                    h('small', null, item.pinned ? '★' : `×${item.count}`),
                    h('button', { type: 'button', title: t('删除', 'Remove'), onClick: () => action(() => request({ action: 'remove_term', term: item.term })) }, '×'))))
                : h('small', null, t('随着日常使用，高频专有名词与常用纠错会自动出现在这里。', 'Frequent terms and learned corrections will appear here as you dictate.')))),

          // TAB 4: Voiceprint & Noise Suppression
          h('div', { className: 've-panel', role: 'tabpanel', hidden: tab !== 'voiceprint' },
            h('section', { className: 've-card' },
              h('div', { className: 've-card-head' },
                h('div', null,
                  h('h2', null, t('机主声纹锁定', 'Owner voiceprint')),
                  h('small', null, t('朗读 2–3 句提示词，即可只识别你的声音、屏蔽旁人说话与背景噪音。',
                    'Read 2–3 short prompts to lock recognition to your voice and filter out other speakers.'))),
                h('span', { className: 've-pill', 'data-warn': !vp?.voiceprintReady || !vp?.enrolled },
                  !vp?.voiceprintReady ? t('模型未就绪', 'Models not installed')
                    : vp?.enrolled ? t(`已录入 ${sampleCount} / 3 段`, `${sampleCount} / 3 saved`)
                    : t('未录入声纹', 'Not enrolled'))),

              !enrollOpen
                ? h('div', { className: 've-actions', style: { margin: '6px 0 4px' } },
                  h('button', {
                    type: 'button',
                    className: sampleCount < 3 ? 've-primary' : '',
                    disabled: !vp?.voiceprintReady,
                    onClick() { setError(''); setEnrollNote(''); setPromptIdx(sampleCount % voicePrompts.length); setEnrollOpen(true) },
                  }, vp?.enrolled ? t('继续朗读补充声纹', 'Record another prompt') : t('开始录制机主声纹', 'Record owner voiceprint')),
                  vp?.enrolled && !settings.speakerLock && button(t('一键开启声纹锁定', 'Enable voiceprint lock'), () =>
                    request({ action: 'settings', settings: { speakerLock: true } }), { className: 've-primary' }),
                  vp?.enrolled && button(t('清除声纹', 'Clear voiceprint'), async () => {
                    await request({ action: 'clear_voiceprint' })
                    setEnrollNote(t('已清除机主声纹', 'Voiceprint cleared'))
                  }))
                : h('div', { className: 've-prompt-box', 'data-rec': enrollPhase === 'recording' ? 'true' : undefined },
                  h('div', { className: 've-row' },
                    h('div', { className: 've-mark' },
                      h('span', { className: 've-dots' }, ...[0, 1, 2].map(i =>
                        h('span', { key: i, className: 've-dot', 'data-done': i < sampleCount ? 'true' : undefined, 'data-cur': i === (promptIdx % 3) ? 'true' : undefined }))),
                      h('small', null, t(`朗读示例 ${(promptIdx % voicePrompts.length) + 1} / ${voicePrompts.length}`,
                        `Prompt ${(promptIdx % voicePrompts.length) + 1} / ${voicePrompts.length}`)),
                      enrollPhase === 'recording' && h('span', { className: 've-pill', 'data-live': 'true' }, t('正在录音，请自然朗读', 'Recording — read aloud'))),
                    h('div', { className: 've-mark' },
                      enrollPhase === 'idle' && h('button', { type: 'button', className: 've-mini', onClick: () => setPromptIdx(i => (i + 1) % voicePrompts.length) }, t('换一句', 'Next prompt')),
                      h('button', {
                        type: 'button', className: 've-mini',
                        onClick() { enrollMic.current.cancel(); setEnrollOpen(false) },
                      }, t('完成收起', 'Done')))),
                  h('p', { className: 've-prompt-quote' }, `「${currentPrompt}」`),
                  h('div', { className: 've-actions', style: { margin: '14px 0 0' } },
                    enrollPhase === 'recording'
                      ? h('button', { type: 'button', className: 've-danger', onClick: () => enrollMic.current.release() }, t('念完了，保存本句', 'Finish & save sample'))
                      : h('button', {
                        type: 'button', className: 've-primary', disabled: enrollPhase === 'saving',
                        onClick() { setError(''); setEnrollNote(''); enrollMic.current.begin() },
                      }, enrollPhase === 'saving' ? t('正在提取声纹…', 'Extracting voiceprint…') : t('开始朗读', 'Start reading')),
                    enrollPhase === 'recording' && h('button', { type: 'button', onClick: () => enrollMic.current.cancel() }, t('取消', 'Cancel')),
                    vp?.enrolled && !settings.speakerLock && enrollPhase === 'idle' && button(t('一键开启声纹锁定', 'Enable voiceprint lock'), () =>
                      request({ action: 'settings', settings: { speakerLock: true } })))),
              enrollNote && h('small', { style: { display: 'block', marginTop: '8px' } }, enrollNote)),

            group(t('降噪、停顿自动结束与声纹安全', 'Noise suppression, auto-stop & voiceprint'),
              t('由本机 Rust 32ms 音频核实时处理，零云端消耗。', 'Processed locally in real time by the Rust 32ms audio core.'),
              field('noiseSuppression', t('神经降噪与静音过滤 (GTCRN + VAD)', 'Neural noise suppression (GTCRN + VAD)'), null, {
                desc: t('实时滤除键盘声、风扇声与背景噪音，纯噪音自动拦截。', 'Removes keyboard and background noise; ignores pure noise.'),
              }),
              field('autoStopOnPause', t('说完停顿自动结束 · VAD 端点检测', 'Auto-stop after pause · VAD endpoint'), null, {
                desc: t('开启后，说完停顿片刻就会自动结束并上屏，无需再按一次 F5。', 'Automatically finishes dictation after a natural pause.'),
              }),
              field('pauseStopMs', t('停顿结束时长', 'Pause before auto-stop'), [
                ['900', '0.9s'], ['1200', t('1.2s (推荐)', '1.2s (recommended)')], ['1600', '1.6s'], ['2200', '2.2s'],
              ], {
                dim: !values.autoStopOnPause,
                desc: t('说话停顿超过该时长后自动提交输入。', 'Silence duration after speech before auto-finishing.'),
              }),
              field('speakerLock', t('机主声纹锁定', 'Owner voiceprint lock'), null, {
                desc: t('仅保留机主本人的语音，自动屏蔽同事聊天或背景人声。', 'Filters out other speakers and keeps only your enrolled voice.'),
              }),
              field('speakerThreshold', t('声纹匹配严格度', 'Voiceprint strictness'), [
                ['0.35', t('宽松 (0.35 · 嘈杂环境防误拒)', 'Relaxed (0.35)')],
                ['0.45', t('标准 (0.45 · 推荐)', 'Balanced (0.45)')],
                ['0.55', t('严格 (0.55 · 多人近距离防串音)', 'Strict (0.55)')],
                ['0.65', t('极严 (0.65)', 'Very strict (0.65)')],
              ], {
                dim: !values.speakerLock,
                desc: t('可在概览页「上次转写」查看每次声纹打分，按环境微调。', 'Check the voice score badge in Overview to calibrate.'),
              }))),

          dirtyCount > 0 && h('div', { className: 've-savebar' },
            h('span', null, t(`有 ${dirtyCount} 项设置尚未保存`, `${dirtyCount} unsaved change(s)`)),
            h('div', { className: 've-mark' },
              h('button', { type: 'button', onClick: () => setDraft({}) }, t('放弃更改', 'Discard')),
              h('button', { type: 'submit', className: 've-primary' }, t('保存设置', 'Save settings')))),

          h('footer', { className: 've-dim' }, t('全局快捷键和悬浮条需要 macOS 原生组件与辅助功能权限。', 'Global hotkeys and the floating widget require the macOS native helper.'))))))
    }

    function apply(ctx) {
      const slots = ctx.get('slots'), locale = ctx.get('locale'), workspace = ctx.get('uiWorkspace')
      const current = ctx.get('uiSession').adapter.current
      const t = (zh, en) => locale.getLocale().active.startsWith('zh') ? zh : en
      const open = id => workspace.openSession(id)
      ctx.effect(() => {
        const style = document.createElement('style')
        style.textContent = css
        document.head.appendChild(style)
        return () => style.remove()
      })
      ctx.effect(() => slots.inject('main', () => slots.register({ name: 'main', key: panel, inject: () => ({ t, open }) }, Panel)))
      ctx.effect(() => slots.inject('sidebar.panellist', () => slots.register({
        name: 'sidebar.panellist', id: panel, order: 12, label: () => t('语音强化', 'Voice Enhance'),
      }, Icon)))
      ctx.effect(() => {
        const focus = new EventSource(route)
        focus.onmessage = event => open(JSON.parse(event.data))
        return () => focus.close()
      })
      ctx.effect(() => {
        let last
        function sync() {
          const sessionId = current.getSnapshot().key
          if (sessionId === last) return
          last = sessionId
          request({ action: 'pin', sessionId: sessionId ?? null }).catch(e => console.error('Voice Enhance pin:', e))
        }
        sync()
        return current.subscribe(sync)
      })
    }
    return { inject: ['slots', 'locale', 'uiWorkspace', 'uiSession'], apply }
  },
})
