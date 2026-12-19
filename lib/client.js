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
              const wav = await toWave(new Blob(chunks, { type: rec.mimeType }), 10)
              if (!job.cancelled) {
                const res = await request(wav, null, { 'x-voice-enhance-action': 'enroll' })
                onDone(res.voiceprint)
              }
            } catch (e) { if (!job.cancelled) report(e) }
            finally { if (held === job) held = undefined; onState('idle') }
          }
          rec.start()
          job.timer = setTimeout(release, 8000)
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
    .ve-page{height:100%;min-height:0;overflow:auto;box-sizing:border-box;color:var(--dsw-alias-label-primary,#edf0f4);background:var(--dsw-alias-bg-layer-1,#15171a);font:14px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;--line:var(--dsw-alias-border-l1,#32363b);--muted:var(--dsw-alias-label-secondary,#a7afb9);--tint:color-mix(in srgb,currentColor 5%,transparent);--accent:#8be4c4}
    .ve-page *{box-sizing:border-box}.ve-page main{max-width:900px;margin:auto;padding:clamp(20px,5vw,56px) clamp(18px,4vw,48px) 60px}
    .ve-page header,.ve-row,.ve-actions,.ve-page label,.ve-mark{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
    .ve-page h1,.ve-page h2,.ve-page p{margin:0}.ve-page h1{font-size:26px;letter-spacing:-.7px;font-weight:650}.ve-page h2{font-size:15px;font-weight:620}
    .ve-page small,.ve-dim{color:var(--muted);font-size:12px}.ve-page button,.ve-page input,.ve-page select{font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:8px;padding:7px 12px}
    .ve-page button,.ve-page select,.ve-page input[type=checkbox]{cursor:pointer}.ve-page button:hover:not(:disabled){background:var(--tint)}.ve-page :disabled{opacity:.42;cursor:default}
    .ve-page button:focus-visible,.ve-page input:focus-visible,.ve-page select:focus-visible{outline:2px solid #50b99c;outline-offset:3px}
    .ve-page .ve-pill{font-size:12px;display:inline-flex;align-items:center;gap:7px;padding:5px 10px;background:var(--tint);border-radius:20px}.ve-pill:before{content:'';width:7px;height:7px;border-radius:50%;background:#48bc95}.ve-pill[data-warn=true]:before{background:#e6a14c}
    .ve-actions{margin:26px 0 18px;justify-content:flex-start}.ve-actions button{min-height:43px;font-weight:550}.ve-page .ve-ptt{flex:1;min-width:170px;touch-action:none;user-select:none;background:var(--accent);color:#10372e;border:0;display:flex;align-items:center;gap:10px;justify-content:center}.ve-page .ve-ptt:hover:not(:disabled){background:#a2eed4}.ve-page .ve-ptt[aria-pressed=true]{background:#f6cb82}
    .ve-page .ve-stop,.ve-alert{color:var(--dsw-alias-state-error-primary,#ed7777)}.ve-page .ve-link{color:inherit;text-decoration:underline;text-underline-offset:3px;padding:0;border:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ve-log{padding:18px 20px;border:1px solid var(--line);border-radius:12px;background:var(--tint);overflow-wrap:anywhere}.ve-log p{font-size:16px;margin-top:12px;white-space:pre-wrap}
    .ve-page section{margin-top:28px}
    .ve-fields{display:grid;margin-top:12px;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr));gap:0 30px}.ve-page label{padding:12px 0;border-bottom:1px solid var(--line);min-height:58px}.ve-page select,.ve-page input[type=text],.ve-page input[type=url],.ve-page input[type=password]{background:var(--dsw-alias-bg-layer-1,#15171a);font-size:13px;padding:5px 8px;max-width:190px}.ve-page input[type=text],.ve-page input[type=url],.ve-page input[type=password]{width:190px}.ve-page input[type=checkbox]{appearance:none;width:34px;height:20px;padding:2px;border-radius:20px;background:#757b85;border:0}.ve-page input[type=checkbox]:before{content:'';display:block;width:16px;height:16px;border-radius:50%;background:white}.ve-page input:checked{background:#299875}.ve-page input:checked:before{transform:translateX(14px)}.ve-page footer{margin-top:20px}.ve-alert{margin-top:10px;overflow-wrap:anywhere}
    .ve-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}.ve-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:14px;border:1px solid var(--line);font-size:12px;background:var(--dsw-alias-bg-layer-1,#15171a)}.ve-chip button{padding:0 2px;border:0;font-size:12px;opacity:.65}.ve-chip button:hover{opacity:1;background:transparent}
    .ve-hist{margin-top:12px;max-height:220px;overflow:auto;display:flex;flex-direction:column;gap:8px}.ve-hist-item{padding:10px 12px;border:1px solid var(--line);border-radius:9px;background:var(--dsw-alias-bg-layer-1,#15171a)}.ve-hist-item p{font-size:13px;margin:6px 0 0;white-space:pre-wrap}.ve-mini{padding:3px 8px;font-size:12px}
    `
    function Panel({ t, open }) {
      const [status, setStatus] = useState(), [draft, setDraft] = useState({})
      const [error, setError] = useState('')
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
            setEnrollNote(t(
              `已录入第 ${vp?.sampleCount ?? 1} 段声纹（${vp?.durationSec ?? 0}s）`,
              `Saved sample #${vp?.sampleCount ?? 1} (${vp?.durationSec ?? 0}s)`,
            ))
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
      const listening = state === 'listening'
      const modes = { dictation: t('语音输入法', 'Dictation'), rewrite: t('选中改写', 'Selection rewrite'),
        agent: t('DSH 对话', 'DSH chat'), approval: t('语音授权', 'Voice approval') }
      const hotkeys = [['right_option', 'Right ⌥'], ['option+space', '⌥ Space'], ['f5', 'F5'], ['off', t('关闭', 'Off')]]
      const actions = [['agent', modes.agent], ['dictation', modes.dictation]]
      const ready = !status.approval && settings.enabled && sessionId && !paused && stt.ready && !['transcribing', 'dictating', 'polishing'].includes(state)
      const label = paused ? t('内存守护已暂停', 'Memory Guard paused') : !settings.enabled ? t('已关闭', 'Disabled') : t(...phases[state])
      const button = (text, run, opts) => h('button', { type: 'button', onClick: () => action(run), ...opts }, text)
      const field = (key, title, options, extra = {}) => {
        const value = values[key]
        const type = extra.inputType ?? (typeof settings[key] === 'boolean' ? 'checkbox' : 'text')
        const change = e => {
          const next = options ? e.target.value : type === 'checkbox' ? e.target.checked : e.target.value
          setDraft(prev => ({ ...prev, [key]: next }))
        }
        return h('label', null, title, options ? h('select', { value, onChange: change, name: key },
          ...options.map(([id, name]) => h('option', { key: id, value: id }, name))) :
          h('input', { type, onChange: change, name: key, ...(type === 'checkbox' ? { checked: value } :
            { value: value ?? '', placeholder: extra.placeholder ?? '' }) }))
      }
      function begin() { setError(''); mic.current.begin(stt.maxDurationSeconds) }
      function release() { mic.current.release() }
      return h('div', { className: 've-page' }, h('main', null,
        h('header', null, h('div', { className: 've-mark' }, h(Icon, { size: 29 }), h('h1', null, t('语音强化', 'Voice Enhance'))),
          h('span', { className: 've-pill', role: 'status', 'data-warn': paused || !settings.enabled || state === 'error' }, label)),
        h('div', { className: 've-actions' },
          h('button', { type: 'button', className: 've-ptt', disabled: !ready, 'aria-pressed': listening,
            onPointerDown(e) { if (e.button === 0 && e.isPrimary) { e.currentTarget.setPointerCapture(e.pointerId); begin() } },
            onPointerUp: release, onPointerCancel: () => mic.current.cancel(),
            onKeyDown(e) { if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) begin() } },
            onKeyUp(e) { if (e.code === 'Space') { e.preventDefault(); release() } },
            onBlur: () => mic.current.blur(),
          }, h('svg', { width: 20, height: 20, viewBox: '0 0 20 20', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': true },
            h('path', { d: 'M2 9v2m4-6v10m4-13v16m4-12v8m4-5v2' })),
          listening ? t('松开转写', 'Release to transcribe') : t('按住说话', 'Hold to talk')),
          button(t('立即停止', 'Stop now'), async () => { mic.current.cancel(); await request({ action: 'stop' }) }, { className: 've-stop' })),
        h('div', { className: 've-row' }, h('small', null, t('语音识别', 'Voice'), ' · ', stt.providerId || 'auto', ' (', stt.phase, ') · ', t('聚焦后按住空格', 'Hold Space when focused')),
          sessionId ? button(sessionId, () => open(sessionId), { className: 've-link' })
            : h('small', null, t('DSH 对话需先打开会话', 'Open a session for DSH chat'))),
        (error || status.error) && h('div', { role: 'alert', className: 've-alert' }, error || status.error),
        status.approval && h('section', { className: 've-log', role: 'status' },
          h('small', null, t('需要授权 · 请在悬浮窗或会话中处理', 'Approval needed · use the widget or conversation')),
          h('h2', null, status.approval.target || status.approval.title), h('p', null, status.approval.detail)),
        h('section', { className: 've-log' }, h('div', { className: 've-row' },
          h('small', null, t('上次转写', 'Last transcript'), status.lastTranscriptAt && `  ${new Date(status.lastTranscriptAt).toLocaleTimeString()}`),
          status.lastMode && h('span', { className: 've-pill' }, modes[status.lastMode], status.lastTargetApp && ` · ${status.lastTargetApp}`),
          status.lastFiltered === 'non_owner' && h('span', { className: 've-pill', 'data-warn': true },
            t('已过滤非机主声音', 'Filtered non-owner'), status.lastSpeakerScore != null && ` (${status.lastSpeakerScore})`),
          status.lastFiltered === 'no_speech' && h('span', { className: 've-pill', 'data-warn': true },
            t('已过滤纯噪音', 'Filtered noise')),
          !status.lastFiltered && status.lastSpeakerScore != null && h('span', { className: 've-pill' },
            t(`声纹 ${status.lastSpeakerScore}`, `Voice ${status.lastSpeakerScore}`)),
          status.awaitingSend && button(t('发送', 'Send'), () => request({ action: 'send' }))),
          h('p', null, status.lastTranscript || t('尚无语音记录', 'No voice input yet'))),
        h('section', { className: 've-log' },
          h('div', { className: 've-row' },
            h('h2', null, t('机主声纹锁定', 'Owner voiceprint')),
            h('span', { className: 've-pill', 'data-warn': !status.voiceprint?.voiceprintReady || !status.voiceprint?.enrolled },
              !status.voiceprint?.voiceprintReady ? t('模型未就绪', 'Models not installed')
                : status.voiceprint?.enrolled ? t(`已录入 ${status.voiceprint.sampleCount} 段声纹`, `${status.voiceprint.sampleCount} sample(s) saved`)
                : t('未录入声纹', 'Not enrolled'))),
          h('div', { className: 've-actions', style: { margin: '14px 0 8px' } },
            h('button', {
              type: 'button',
              disabled: !status.voiceprint?.voiceprintReady || enrollPhase === 'saving',
              'aria-pressed': enrollPhase === 'recording',
              onPointerDown(e) { if (e.button === 0 && e.isPrimary) { setError(''); setEnrollNote(''); e.currentTarget.setPointerCapture(e.pointerId); enrollMic.current.begin() } },
              onPointerUp: () => enrollMic.current.release(),
              onPointerCancel: () => enrollMic.current.cancel(),
              onBlur: () => enrollMic.current.blur(),
            }, enrollPhase === 'recording' ? t('松开保存声纹…', 'Release to save…')
              : enrollPhase === 'saving' ? t('正在提取声纹…', 'Extracting…')
              : t('按住录入声纹（说 2–4 秒）', 'Hold to enroll voiceprint (2–4s)')),
            status.voiceprint?.enrolled && button(t('清除声纹', 'Clear voiceprint'), async () => {
              await request({ action: 'clear_voiceprint' })
              setEnrollNote(t('已清除机主声纹', 'Voiceprint cleared'))
            })),
          h('small', null, status.voiceprint?.engine === 'rust' && t('Rust 音频核心 · ', 'Rust audio core · '), enrollNote || t('建议录入 2–3 句自然口语（可中英混说），开启下方「机主声纹锁定」后将自动屏蔽旁人声音。',
            'Record 2–3 natural sentences, then enable Owner voiceprint lock below to filter out other speakers.'))),
        h('section', { className: 've-log' },
          h('div', { className: 've-row' },
            h('h2', null, t('个人词库与历史记忆', 'Adaptive memory & history')),
            h('span', { className: 've-pill' }, t(
              `${status.memory?.termCount ?? 0} 常用词 · ${status.memory?.correctionCount ?? 0} 纠错 · ${status.memory?.totalHistory ?? 0} 条历史`,
              `${status.memory?.termCount ?? 0} terms · ${status.memory?.correctionCount ?? 0} fixes · ${status.memory?.totalHistory ?? 0} history`,
            ))),
          h('div', { className: 've-actions', style: { margin: '12px 0 6px' } },
            h('input', {
              type: 'text',
              value: newTerm,
              placeholder: t('手动添加人名 / 项目名 / 术语…', 'Add custom name or term…'),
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
            (status.memory?.totalHistory ?? 0) > 0 && button(t('清空历史', 'Clear history'), () => request({ action: 'clear_history' })),
            ((status.memory?.termCount ?? 0) > 0 || (status.memory?.correctionCount ?? 0) > 0) && button(t('重置记忆', 'Reset memory'), () => request({ action: 'clear_memory' }))),
          status.memory?.topTerms?.length > 0 && h('div', { className: 've-chips' },
            ...status.memory.topTerms.map(item => h('span', { key: item.term, className: 've-chip' },
              item.term,
              h('small', null, item.pinned ? '★' : `×${item.count}`),
              h('button', { type: 'button', title: t('删除', 'Remove'), onClick: () => action(() => request({ action: 'remove_term', term: item.term })) }, '×')))),
          status.memory?.history?.length > 0
            ? h('div', { className: 've-hist' }, ...status.memory.history.map(item => h('div', { key: item.id, className: 've-hist-item' },
              h('div', { className: 've-row' },
                h('small', null, new Date(item.createdAt).toLocaleTimeString(), item.appName && ` · ${item.appName}`, item.mode && ` · ${modes[item.mode] || item.mode}`),
                h('button', {
                  type: 'button',
                  className: 've-mini',
                  onClick() {
                    navigator.clipboard?.writeText?.(item.text)
                    setCopiedId(item.id)
                  },
                }, copiedId === item.id ? t('已复制', 'Copied') : t('复制', 'Copy'))),
              h('p', null, item.text))))
            : h('small', null, t('每次语音输入会自动累积常用术语、纠错习惯与历史上下文（密码框自动跳过），越用越熟悉你的表达。',
              'Learns your frequent terms, corrections, and rolling app context automatically (skips password fields).'))),
        h('section', null, h('form', { onSubmit(e) {
          e.preventDefault()
          action(async () => {
            await request({ action: 'settings', settings: draft })
            setDraft({})
          })
        } }, h('div', { className: 've-row' }, h('h2', null, t('语音设置', 'Voice settings')),
          h('button', { type: 'submit', disabled: !Object.keys(draft).length }, t('保存设置', 'Save settings'))),
        h('div', { className: 've-fields' }, field('enabled', t('启用语音强化', 'Enable Voice Enhance')),
          field('inputMode', t('主键输入模式', 'Primary input mode'), [['smart', t('智能路由', 'Smart')], ...actions]),
          field('pttHotkey', t('语音输入快捷键', 'Voice input hotkey'), hotkeys),
          field('triggerMode', t('语音输入触发方式', 'Voice input trigger'), [
            ['toggle', t('点按开关（按一下开始，再按结束）', 'Toggle (tap to start/stop)')],
            ['hold', t('长按说话（松手结束）', 'Hold to talk')],
            ['hybrid', t('混合（短按开关 / 长按松手）', 'Hybrid (tap toggle / hold PTT)')],
          ]),
          field('secondaryHotkey', status.externalHotkeys?.length
            ? t(`备用快捷键（外部已绑定：${status.externalHotkeys[0].label || status.externalHotkeys[0].id} · ${status.externalHotkeys[0].hotkey}）`,
              `Fallback hotkey (bound by ${status.externalHotkeys[0].label || status.externalHotkeys[0].id}: ${status.externalHotkeys[0].hotkey})`)
            : t('副快捷键', 'Secondary hotkey'), hotkeys),
          field('secondaryAction', t('副键操作', 'Secondary action'), actions),
          field('screenContext', t('屏幕上下文 · 识别前台窗口文字', 'Screen context · front window OCR')),
          field('dictationPolish', t('智能润色 · 匹配应用语气', 'Polish dictation for the current app')),
          field('polishLevel', t('润色程度', 'Polish level'), [
            ['faithful', t('轻度清理（保留完整过程，仅去语气词与错别字）', 'Faithful (keep full wording, fix fillers & typos)')],
            ['standard', t('标准润色（通顺自然）', 'Standard (balanced)')],
            ['concise', t('精简提炼（去冗余）', 'Concise (tighten rambling)')],
          ]),
          field('selectionRewrite', t('选中改写 · 按语音指令替换', 'Rewrite selection by voice')),
          field('adaptiveMemory', t('越用越懂你 · 自动累积个人词库与上下文', 'Adaptive IME memory · learn terms & context')),
          field('autoSendVoice', t('DSH 对话 · 松开自动发送', 'DSH chat · auto-send on release')),
          field('sttProvider', t('语音识别', 'Transcription'), [
            ['qwen3-asr-local', t('本机 Qwen3-ASR (MLX 推荐)', 'Local Qwen3-ASR (MLX)')],
            ['custom-openai-stt', t('自定义 OpenAI 兼容接口', 'Custom OpenAI-compatible STT')],
            ['auto', t('跟随 DSH 默认', 'Follow DSH default')],
            ['sensevoice-local', t('本机 SenseVoice', 'Local SenseVoice')],
            ['deepseek-asr', t('DeepSeek 云端', 'DeepSeek Cloud')],
          ]),
          field('qwenAsrModel', t('Qwen3-ASR 模型', 'Qwen3-ASR model'), [
            ['mlx-community/Qwen3-ASR-1.7B-8bit', t('1.7B-8bit（推荐精度）', '1.7B-8bit (recommended)')],
            ['mlx-community/Qwen3-ASR-0.6B-bf16', t('0.6B-bf16（极速轻量）', '0.6B-bf16 (fastest)')],
            ['mlx-community/Qwen3-ASR-0.6B-8bit', t('0.6B-8bit（超省内存）', '0.6B-8bit (compact)')],
            ['mlx-community/Qwen3-ASR-1.7B-4bit', t('1.7B-4bit（均衡）', '1.7B-4bit (balanced)')],
          ]),
          field('customSttUrl', t('自定义 STT 地址 (URL)', 'Custom STT endpoint URL'), null, {
            inputType: 'url', placeholder: 'http://127.0.0.1:8000/v1/audio/transcriptions',
          }),
          field('customSttModel', t('自定义 STT 模型名', 'Custom STT model'), null, {
            inputType: 'text', placeholder: 'whisper-large-v3-turbo',
          }),
          field('customSttApiKey', t('自定义 STT API Key（可选）', 'Custom STT API key'), null, {
            inputType: 'password', placeholder: 'sk-...',
          }),
          field('voiceApproval', t('语音授权 · 授权时可说「允许 / 拒绝」', 'Voice approvals · say “allow” or “deny”')),
          field('voiceCorrection', t('上下文语音纠错 · 自动修正同音误识', 'Context voice correction · fix ASR homophones')),
          field('noiseSuppression', t('神经降噪与人声过滤 (GTCRN + VAD)', 'Neural noise suppression (GTCRN + VAD)')),
          field('autoStopOnPause', t('说完停顿自动结束 · VAD 端点检测', 'Auto-stop after pause · VAD endpoint')),
          field('pauseStopMs', t('停顿结束时长', 'Pause before auto-stop'), [
            ['900', '0.9s'], ['1200', t('1.2s (推荐)', '1.2s (recommended)')], ['1600', '1.6s'], ['2200', '2.2s'],
          ]),
          field('speakerLock', t('机主声纹锁定 · 仅识别本人说话', 'Owner voiceprint lock · ignore other voices')),
          field('speakerThreshold', t('声纹匹配严格度', 'Voiceprint strictness'), [
            ['0.35', t('宽松 (0.35)', 'Relaxed (0.35)')],
            ['0.45', t('标准 (0.45 推荐)', 'Balanced (0.45)')],
            ['0.55', t('严格 (0.55)', 'Strict (0.55)')],
            ['0.65', t('极严 (0.65)', 'Very strict (0.65)')],
          ]),
          field('floatingWidget', t('悬浮语音助手', 'Floating widget')),
          field('micWarmMode', t('麦克风预热', 'Microphone warm-up'), [
            ['smart', t('智能热备（推荐）', 'Smart (recommended)')], ['always', t('始终热备（零延迟）', 'Always warm')], ['off', t('关闭', 'Off')],
          ])),
        h('footer', { className: 've-dim' }, t('全局按键和悬浮助手需安装原生组件。', 'Global hotkeys and the floating widget require the native helper.'))))))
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
