// DSH's zero-build web entry. React and the session binding belong to the desktop client.
window.__ModuleLoader__.load({
  id: 'dsh-saylo',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react')
    const panel = 'voice-enhance', route = '/voice-enhance'
    const phases = {
      idle: ['就绪', 'Ready'], preparing: ['准备中', 'Preparing'], listening: ['聆听中', 'Listening'], transcribing: ['转写中', 'Transcribing'],
      dictating: ['语音输入', 'Dictating'], polishing: ['智能润色', 'Polishing'], pasted: ['已上屏', 'Pasted'],
      copied: ['已复制 · ⌘V', 'Copied · ⌘V'],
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

    function createPcm16Resampler(fromRate) {
      // Measure phase in 1/16000 of an input sample so callback boundaries never round it away.
      let phase = 0, previous = 0
      return samples => {
        const last = (samples.length - 1) * 16000
        const out = new Int16Array(Math.max(0, Math.floor((last - phase) / fromRate) + 1))
        for (let i = 0; i < out.length; i++, phase += fromRate) {
          const idx = Math.floor(phase / 16000)
          const frac = phase / 16000 - idx
          const a = idx < 0 ? previous : samples[idx]
          const value = frac ? a + (samples[idx + 1] - a) * frac : a
          out[i] = Math.max(-32768, Math.min(32767, value * 32768))
        }
        phase -= samples.length * 16000
        previous = samples[samples.length - 1]
        return out
      }
    }

    function int16ToBase64(chunks) {
      let total = 0
      for (const c of chunks) total += c.byteLength
      if (!total) return ''
      const bytes = new Uint8Array(total)
      let offset = 0
      for (const c of chunks) {
        bytes.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), offset)
        offset += c.byteLength
      }
      let bin = ''
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 8192))
      }
      return btoa(bin)
    }

    // Live streaming microphone control shadowing DSH's built-in composer mic when replaceDshStt is enabled.
    function ComposerVoiceMic({ inputActions, locked, onActiveChange, t }) {
      const [phase, setPhase] = useState('idle') // idle | starting | recording | finishing
      const [liveText, setLiveText] = useState('')
      const [note, setNote] = useState('')
      const jobRef = useRef(null)

      function teardown(job) {
        if (job.proc) job.proc.onaudioprocess = null
        try { job.proc?.disconnect() } catch {}
        try { job.src?.disconnect() } catch {}
        try { job.gain?.disconnect() } catch {}
        job.ctx?.close()?.catch(() => {})
        job.stream?.getTracks?.().forEach(track => track.stop())
        job.proc = job.src = job.gain = job.ctx = job.stream = null
      }

      function release(job) {
        if (jobRef.current !== job) return
        jobRef.current = null
        setPhase('idle')
        setLiveText('')
        onActiveChange?.(false)
      }

      function cancel(job = jobRef.current) {
        if (!job) return
        job.cancelled = true
        teardown(job)
        release(job)
        if (job.streamId) {
          const { streamId } = job
          job.streamId = null
          request({ action: 'composer_cancel', streamId }).catch(() => {})
        }
      }

      async function finish(job = jobRef.current) {
        if (!job || job.finishing || job.cancelled) return
        if (!job.proc) return cancel(job)
        job.finishing = true
        setPhase('finishing')
        teardown(job)
        try {
          await job.queue
          if (job.cancelled) return
          if (job.chunkError) throw job.chunkError
          const tailB64 = int16ToBase64(job.pending)
          job.pending = []
          const res = await request({ action: 'composer_finish', streamId: job.streamId, pcmBase64: tailB64 })
          if (job.cancelled) return
          const text = String(res?.text || '').trim()
          if (text) {
            const ok = inputActions?.insertText?.(text, job.span)
            if (!ok) {
              navigator.clipboard?.writeText?.(text)
              setNote(t('已复制到剪贴板 · ⌘V', 'Copied · ⌘V'))
            }
          } else if (res?.filtered === 'non_owner') {
            setNote(t('已过滤非机主声音', 'Filtered non-owner'))
          }
        } catch (e) {
          if (!job.cancelled) {
            setNote(e.message || t('语音识别失败', 'Voice failed'))
            cancel(job)
          }
        } finally {
          release(job)
        }
      }

      async function start() {
        if (locked || jobRef.current) return
        setNote('')
        setLiveText('')
        const span = inputActions?.captureInsertion?.()
        const job = jobRef.current = { span, pending: [], pendingSamples: 0, queue: Promise.resolve(), cancelled: false, finishing: false }
        setPhase('starting')
        onActiveChange?.(true)
        try {
          const started = await request({ action: 'composer_start' })
          job.streamId = started.streamId
          if (job.cancelled) return cancel(job)
          job.stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true },
          })
          if (job.cancelled || job.finishing) return teardown(job)
          const AudioCtx = window.AudioContext || window.webkitAudioContext
          const audioCtx = job.ctx = new AudioCtx()
          const downsamplePcm16 = createPcm16Resampler(audioCtx.sampleRate)
          const src = job.src = audioCtx.createMediaStreamSource(job.stream)
          const proc = job.proc = audioCtx.createScriptProcessor(4096, 1, 1)
          const gain = job.gain = audioCtx.createGain()
          gain.gain.value = 0
          proc.onaudioprocess = ev => {
            if (job.cancelled || job.finishing) return
            const pcm16 = downsamplePcm16(ev.inputBuffer.getChannelData(0))
            job.pending.push(pcm16)
            job.pendingSamples += pcm16.length
            // Stream every ~400ms (6400 samples @ 16kHz) for responsive live captions.
            if (job.pendingSamples >= 6400) {
              const b64 = int16ToBase64(job.pending)
              job.pending = []
              job.pendingSamples = 0
              job.queue = job.queue.then(async () => {
                if (job.cancelled) return
                const res = await request({ action: 'composer_chunk', streamId: job.streamId, pcmBase64: b64 })
                if (job.cancelled || job.finishing) return
                if (res?.text) setLiveText(res.text)
                if (res?.endpointReached) void finish(job)
              }).catch(error => {
                job.chunkError ??= error
                void finish(job)
              })
            }
          }
          src.connect(proc)
          proc.connect(gain)
          gain.connect(audioCtx.destination)
          setPhase('recording')
        } catch (e) {
          if (!job.cancelled) {
            setNote(e.message || t('无法打开麦克风', 'Mic unavailable'))
            cancel(job)
          }
        }
      }

      useEffect(() => () => { if (jobRef.current) void cancel(jobRef.current) }, [])

      if (phase === 'idle') {
        return h('div', { className: 've-cm-wrap' },
          note && h('span', { className: 've-cm-note' }, note),
          h('button', {
            type: 'button',
            className: 've-cm-btn',
            disabled: Boolean(locked),
            title: t('实时流式语音输入', 'Live streaming voice input'),
            'aria-label': t('实时流式语音输入', 'Live streaming voice input'),
            onClick: start,
          }, h(Icon, { size: 16 })))
      }

      return h('div', { className: 've-cm-bar' },
        h('span', { className: 've-cm-dot', 'data-busy': phase === 'finishing' ? 'true' : undefined }),
        h('span', { className: 've-cm-live', title: liveText },
          phase === 'starting' ? t('准备中…', 'Starting…')
            : liveText || (phase === 'finishing' ? t('整理中…', 'Finalizing…') : t('请说话…', 'Listening…'))),
        h('button', {
          type: 'button', className: 've-cm-ok', disabled: phase !== 'recording', onClick: () => finish(),
        }, phase === 'finishing' ? t('完成中…', '…') : t('完成', 'Done')),
        h('button', {
          type: 'button', className: 've-cm-x', title: t('取消', 'Cancel'), onClick: () => cancel(),
        }, '×'))
    }

    const css = `
    .ve-page{height:100%;min-height:0;overflow:auto;box-sizing:border-box;color:var(--dsw-alias-label-primary,#edf0f4);background:var(--dsw-alias-bg-layer-1,#14161a);font:14px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;-webkit-font-smoothing:antialiased;--line:var(--dsw-alias-border-l1,rgba(255,255,255,.09));--line-strong:rgba(255,255,255,.16);--muted:var(--dsw-alias-label-secondary,#96a0ae);--tint:color-mix(in srgb,currentColor 4.5%,transparent);--card:color-mix(in srgb,currentColor 3.2%,transparent);--elevated:var(--dsw-alias-bg-layer-2,#1b1f25);--accent:#6ee7b7;--accent-2:#34d399;--accent-ink:#072c22;--ease:cubic-bezier(.22,1,.36,1);--spring:cubic-bezier(.34,1.45,.64,1)}
    .ve-page *{box-sizing:border-box}.ve-page main{max-width:860px;margin:auto;padding:clamp(22px,4vw,42px) clamp(16px,3.5vw,38px) 104px}
    .ve-page header,.ve-row,.ve-actions,.ve-mark,.ve-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
    .ve-page h1,.ve-page h2,.ve-page h3,.ve-page p{margin:0}.ve-page h1{font-size:22px;letter-spacing:-.45px;font-weight:660}.ve-page h2{font-size:15px;font-weight:620;letter-spacing:-.15px}
    .ve-page small,.ve-dim{color:var(--muted);font-size:12px;line-height:1.45}
    .ve-hero-icon{width:40px;height:40px;border-radius:12px;display:inline-flex;align-items:center;justify-content:center;color:#7ef2c8;background:radial-gradient(circle at 30% 20%,rgba(110,231,183,.28),rgba(52,211,153,.08) 70%);border:1px solid rgba(110,231,183,.28);box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 4px 14px rgba(0,0,0,.22);flex-shrink:0}
    .ve-hero-sub{font-size:12px;color:var(--muted);margin-top:1px}
    .ve-page button,.ve-page input,.ve-page select{font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:10px;padding:7px 13px;transition:transform .14s var(--ease),background-color .16s ease,border-color .16s ease,box-shadow .16s ease,opacity .16s ease}
    .ve-page button,.ve-page select,.ve-page input[type=checkbox]{cursor:pointer}
    .ve-page button:hover:not(:disabled){background:color-mix(in srgb,currentColor 7%,transparent);border-color:var(--line-strong)}
    .ve-page button:active:not(:disabled){transform:scale(.975)}
    .ve-page :disabled{opacity:.4;cursor:default}
    .ve-page button:focus-visible,.ve-page input:focus-visible,.ve-page select:focus-visible{outline:2px solid #52d1a0;outline-offset:2px}
    .ve-page .ve-primary{background:linear-gradient(180deg,#86f0c8,#5edba9);color:var(--accent-ink);border-color:rgba(255,255,255,.22);font-weight:620;box-shadow:inset 0 1px 0 rgba(255,255,255,.35),0 2px 10px rgba(52,211,153,.22)}
    .ve-page .ve-primary:hover:not(:disabled){background:linear-gradient(180deg,#9cf5d3,#72e4b7);box-shadow:inset 0 1px 0 rgba(255,255,255,.45),0 4px 14px rgba(52,211,153,.32)}
    .ve-page .ve-danger{background:linear-gradient(180deg,rgba(255,112,112,.26),rgba(235,87,87,.18));color:#ffb0b0;border-color:rgba(255,112,112,.52);font-weight:620;box-shadow:0 2px 12px rgba(255,90,90,.18)}
    .ve-page .ve-danger:hover:not(:disabled){background:linear-gradient(180deg,rgba(255,112,112,.34),rgba(235,87,87,.24))}
    .ve-page .ve-pill{font-size:12px;display:inline-flex;align-items:center;gap:6px;padding:4px 10px;background:var(--tint);border:1px solid var(--line);border-radius:999px;white-space:nowrap}
    .ve-pill:before{content:'';width:7px;height:7px;border-radius:50%;background:#34d399;box-shadow:0 0 8px rgba(52,211,153,.55)}
    .ve-pill[data-warn=true]:before{background:#f59e0b;box-shadow:0 0 8px rgba(245,158,11,.5)}
    .ve-pill[data-live=true]:before{background:#ff6b6b;box-shadow:0 0 0 4px rgba(255,107,107,.24);animation:ve-pulse 1.1s ease-in-out infinite}
    .ve-summary{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:14px;padding:10px 14px;border-radius:12px;background:var(--card);border:1px solid var(--line);box-shadow:inset 0 1px 0 rgba(255,255,255,.04)}
    .ve-meta-tag{font-size:12px;color:var(--muted);display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:7px;background:color-mix(in srgb,currentColor 4%,transparent)}
    .ve-meta-tag b{color:var(--dsw-alias-label-primary,#edf0f4);font-weight:580}
    .ve-tabs{position:relative;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px;margin-top:18px;padding:4px;border-radius:13px;background:color-mix(in srgb,currentColor 4%,transparent);border:1px solid var(--line);box-shadow:inset 0 1px 2px rgba(0,0,0,.18)}
    .ve-tab-slider{position:absolute;top:4px;bottom:4px;left:4px;width:calc((100% - 8px) / 4);border-radius:9px;background:var(--elevated);border:1px solid rgba(255,255,255,.09);box-shadow:0 2px 8px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.07);transition:transform .26s var(--ease);pointer-events:none;will-change:transform}
    .ve-tab{position:relative;z-index:1;border:0;border-radius:9px;padding:9px 8px;font-size:13px;font-weight:550;color:var(--muted);display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;background:transparent!important}
    .ve-tab:hover:not(:disabled){color:var(--dsw-alias-label-primary,#edf0f4)}
    .ve-tab[aria-selected=true]{color:var(--dsw-alias-label-primary,#edf0f4);font-weight:620}
    .ve-tab-badge{font-size:11px;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,currentColor 7%,transparent);color:var(--muted);transition:background-color .2s,color .2s}
    .ve-tab[aria-selected=true] .ve-tab-badge{background:rgba(110,231,183,.16);color:#7ef2c8}
    .ve-panel[hidden]{display:none}
    .ve-panel[data-active=true]{animation:ve-panel-in .22s var(--ease) both}
    .ve-actions{margin:16px 0 10px;justify-content:flex-start}.ve-actions button{min-height:38px;font-weight:550}
    .ve-page .ve-ptt{flex:1;min-width:160px;min-height:42px;touch-action:none;user-select:none;background:linear-gradient(180deg,#86f0c8,#5edba9);color:var(--accent-ink);border:0;display:flex;align-items:center;gap:9px;justify-content:center;font-weight:620;box-shadow:inset 0 1px 0 rgba(255,255,255,.35),0 2px 10px rgba(52,211,153,.2)}
    .ve-page .ve-ptt:hover:not(:disabled){background:linear-gradient(180deg,#9cf5d3,#72e4b7)}
    .ve-page .ve-ptt[aria-pressed=true]{background:linear-gradient(180deg,#fbd88b,#f0ba56);color:#3b2605;box-shadow:0 0 0 4px rgba(246,203,130,.22)}
    .ve-page .ve-stop,.ve-alert{color:var(--dsw-alias-state-error-primary,#f38484)}
    .ve-page .ve-link{color:#7ef2c8;text-decoration:none;padding:3px 9px;border:1px solid rgba(110,231,183,.25);border-radius:999px;background:rgba(110,231,183,.07);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
    .ve-page .ve-link:hover{background:rgba(110,231,183,.14);border-color:rgba(110,231,183,.42)}
    .ve-card{padding:18px 20px;border:1px solid var(--line);border-radius:16px;background:var(--card);box-shadow:inset 0 1px 0 rgba(255,255,255,.045),0 2px 10px rgba(0,0,0,.14);overflow-wrap:anywhere;margin-top:16px}
    .ve-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}
    .ve-log-text{font-size:15px;margin-top:10px;white-space:pre-wrap;line-height:1.65;color:var(--dsw-alias-label-primary,#f2f5f9)}
    .ve-prompt-box{margin:14px 0 10px;padding:18px 20px;border-radius:14px;border:1px solid rgba(110,231,183,.34);background:radial-gradient(ellipse at top left,rgba(110,231,183,.1),rgba(110,231,183,.02) 70%);transition:border-color .2s,background .2s,box-shadow .2s;animation:ve-panel-in .2s var(--ease) both}
    .ve-prompt-box[data-rec=true]{border-color:rgba(255,107,107,.65);background:radial-gradient(ellipse at top left,rgba(255,107,107,.14),rgba(255,107,107,.03) 70%);box-shadow:0 0 0 3px rgba(255,107,107,.12)}
    .ve-prompt-quote{font-size:17px;line-height:1.7;font-weight:560;margin-top:10px;letter-spacing:.15px;color:#f6faf8}
    .ve-prog{height:4px;border-radius:999px;background:rgba(255,255,255,.08);overflow:hidden;margin-top:10px}
    .ve-prog-fill{height:100%;width:100%;transform-origin:left center;background:linear-gradient(90deg,#34d399,#6ee7b7);border-radius:999px;transition:transform .32s var(--ease)}
    .ve-eq{display:inline-flex;align-items:center;gap:2.5px;height:14px}.ve-eq i{display:block;width:2.5px;height:100%;border-radius:2px;background:#ff7b7b;transform-origin:center;animation:ve-eq .72s ease-in-out infinite}
    .ve-eq i:nth-child(2){animation-delay:.12s}.ve-eq i:nth-child(3){animation-delay:.24s}.ve-eq i:nth-child(4){animation-delay:.36s}.ve-eq i:nth-child(5){animation-delay:.18s}
    .ve-dots{display:inline-flex;align-items:center;gap:6px}.ve-dot{width:8px;height:8px;border-radius:50%;background:rgba(255,255,255,.16);transition:transform .2s var(--spring),background-color .2s}.ve-dot[data-done=true]{background:#34d399}.ve-dot[data-cur=true]{background:#86f0c8;transform:scale(1.22);box-shadow:0 0 0 3px rgba(110,231,183,.22)}
    .ve-group{margin-top:16px;padding:16px 20px 8px;border:1px solid var(--line);border-radius:16px;background:var(--card);box-shadow:inset 0 1px 0 rgba(255,255,255,.045),0 2px 10px rgba(0,0,0,.14)}
    .ve-group-head{margin-bottom:4px;padding-bottom:10px;border-bottom:1px solid var(--line)}.ve-group-head p{margin-top:3px;font-size:12px;color:var(--muted)}
    .ve-list{display:flex;flex-direction:column}
    .ve-item{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:13px 10px;margin:0 -10px;border-radius:10px;border-bottom:1px solid color-mix(in srgb,var(--line) 65%,transparent);transition:background-color .15s ease,opacity .18s ease}
    .ve-item:hover{background:color-mix(in srgb,currentColor 3.5%,transparent)}
    .ve-item:last-child{border-bottom:0}.ve-item[data-dim=true]{opacity:.42}
    .ve-item-meta{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}.ve-item-title{font-size:14px;font-weight:520}.ve-item-desc{font-size:12px;color:var(--muted);line-height:1.42}
    .ve-item select,.ve-item input[type=text],.ve-item input[type=url],.ve-item input[type=password]{background:var(--elevated);font-size:13px;padding:7px 11px;width:238px;max-width:46vw;flex-shrink:0;border-color:rgba(255,255,255,.11)}
    .ve-item select:hover,.ve-item input[type=text]:hover,.ve-item input[type=url]:hover,.ve-item input[type=password]:hover{border-color:rgba(255,255,255,.22)}
    .ve-page input[type=checkbox]{appearance:none;width:40px;height:23px;padding:2.5px;border-radius:999px;background:rgba(255,255,255,.16);border:1px solid rgba(255,255,255,.08);flex-shrink:0;transition:background-color .22s var(--ease),box-shadow .22s ease}
    .ve-page input[type=checkbox]:before{content:'';display:block;width:16px;height:16px;border-radius:50%;background:#f8fafc;box-shadow:0 1px 3px rgba(0,0,0,.35);transition:transform .24s var(--spring)}
    .ve-page input:checked{background:linear-gradient(180deg,#34d399,#22b57f);border-color:rgba(255,255,255,.18);box-shadow:0 0 12px rgba(52,211,153,.28)}
    .ve-page input:checked:before{transform:translateX(17px)}
    .ve-chips{display:flex;flex-wrap:wrap;gap:7px;margin-top:12px}.ve-chip{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;border:1px solid var(--line);font-size:12px;background:var(--elevated);transition:border-color .15s,transform .15s var(--ease)}.ve-chip:hover{border-color:rgba(110,231,183,.38);transform:translateY(-1px)}.ve-chip button{padding:0 2px;border:0;font-size:13px;opacity:.55}.ve-chip button:hover{opacity:1;background:transparent}
    .ve-hist{margin-top:12px;max-height:340px;overflow:auto;display:flex;flex-direction:column;gap:8px;padding-right:2px}
    .ve-hist-item{padding:11px 14px;border:1px solid var(--line);border-radius:12px;background:var(--elevated);transition:border-color .16s ease,transform .16s var(--ease)}.ve-hist-item:hover{border-color:rgba(110,231,183,.32)}.ve-hist-item p{font-size:13.5px;margin:6px 0 0;white-space:pre-wrap;line-height:1.55}.ve-mini{padding:4px 10px;font-size:12px;border-radius:8px}
    .ve-repolish{margin-top:8px;padding:9px 11px;border-radius:10px;border:1px solid rgba(110,231,183,.28);background:rgba(110,231,183,.06);animation:ve-panel-in .18s var(--ease) both}
    .ve-rule-list{margin-top:10px;display:flex;flex-direction:column;gap:7px}
    .ve-rule-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-radius:10px;border:1px solid var(--line);background:var(--elevated);font-size:13px}
    .ve-rule-trig{font-weight:600;color:#7ef2c8;white-space:nowrap}
    .ve-rule-body{flex:1;min-width:0;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ve-savebar{position:sticky;bottom:16px;margin-top:20px;padding:12px 16px;border-radius:14px;border:1px solid rgba(110,231,183,.42);background:color-mix(in srgb,var(--elevated) 90%,transparent);backdrop-filter:blur(16px);box-shadow:0 12px 32px rgba(0,0,0,.42),inset 0 1px 0 rgba(255,255,255,.1);display:flex;align-items:center;justify-content:space-between;gap:12px;z-index:10;animation:ve-slide-up .22s var(--ease) both}
    .ve-page footer{margin-top:20px}.ve-alert{margin-top:12px;padding:10px 14px;border-radius:10px;border:1px solid rgba(243,132,132,.35);background:rgba(243,132,132,.08);overflow-wrap:anywhere}
    @keyframes ve-panel-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
    @keyframes ve-slide-up{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:translateY(0)}}
    @keyframes ve-pulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.22);opacity:.7}}
    @keyframes ve-eq{0%,100%{transform:scaleY(.28)}50%{transform:scaleY(1)}}
    .ve-cm-wrap{display:inline-flex;align-items:center;gap:6px}
    .ve-cm-note{font-size:11px;color:var(--dsw-alias-label-secondary,#96a0ae);max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ve-cm-btn{width:30px;height:30px;border-radius:999px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#96a0ae);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background-color .15s,color .15s}
    .ve-cm-btn:hover:not(:disabled){background:rgba(110,231,183,.14);color:#7ef2c8}
    .ve-cm-btn:disabled{opacity:.4;cursor:default}
    .ve-cm-bar{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:4px 8px 4px 10px;border-radius:999px;border:1px solid rgba(110,231,183,.42);background:rgba(110,231,183,.08);color:var(--dsw-alias-label-primary,#edf0f4);font-size:12.5px}
    .ve-cm-dot{width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 0 4px rgba(52,211,153,.22);flex-shrink:0;animation:ve-pulse 1.1s ease-in-out infinite}
    .ve-cm-dot[data-busy=true]{background:#a78bfa;box-shadow:0 0 0 4px rgba(167,139,250,.22)}
    .ve-cm-live{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left;unicode-bidi:plaintext}
    .ve-cm-ok{padding:3px 10px;border-radius:999px;border:0;background:linear-gradient(180deg,#86f0c8,#5edba9);color:#072c22;font-size:12px;font-weight:600;cursor:pointer;flex-shrink:0}
    .ve-cm-ok:disabled{opacity:.5;cursor:default}
    .ve-cm-x{width:22px;height:22px;border-radius:999px;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#96a0ae);font-size:15px;line-height:1;cursor:pointer;flex-shrink:0}
    .ve-cm-x:hover{color:#fff;background:rgba(255,255,255,.1)}
    .ve-key-ctrl{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}
    .ve-rec-key{padding:5px 10px;border-radius:8px;border:1px solid rgba(148,163,184,.28);background:rgba(255,255,255,.05);color:var(--dsw-alias-label-primary,#edf0f4);font-size:12px;cursor:pointer;white-space:nowrap;transition:all .15s ease}
    .ve-rec-key:hover{border-color:rgba(94,234,212,.5);background:rgba(94,234,212,.1)}
    .ve-rec-key[data-recording=true]{border-color:rgba(129,140,248,.85);background:rgba(129,140,248,.22);color:#e0e7ff;animation:ve-pulse 1.1s ease-in-out infinite}
    .ve-model-card{margin:10px 0 8px;padding:14px 16px;border-radius:13px;border:1px solid var(--line);background:var(--elevated);transition:opacity .18s ease,border-color .2s ease}
    .ve-model-card[data-dim=true]{opacity:.45}
    .ve-model-card[data-ready=true]{border-color:rgba(52,211,153,.28)}
    .ve-model-checks{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
    .ve-chk{font-size:12px;display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:9px;border:1px solid var(--line);background:color-mix(in srgb,currentColor 3.5%,transparent);color:var(--muted)}
    .ve-chk[data-ok=true]{border-color:rgba(52,211,153,.32);background:rgba(52,211,153,.09);color:#8cf2ca}
    .ve-chk[data-ok=false]{border-color:rgba(245,158,11,.32);background:rgba(245,158,11,.08);color:#fcd34d}
    .ve-mirror-btn{padding:6px 11px;border-radius:9px;font-size:12px;border:1px solid var(--line);background:transparent;color:var(--muted)}
    .ve-mirror-btn[data-on=true]{border-color:rgba(110,231,183,.45);background:rgba(110,231,183,.12);color:#86f0c8}
    .ve-install-log{margin-top:10px;padding:9px 11px;border-radius:9px;background:rgba(0,0,0,.32);border:1px solid var(--line);font:11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:#b8c2d0;max-height:118px;overflow:auto;white-space:pre-wrap;word-break:break-all}
    .ve-summary-btn{font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid rgba(245,158,11,.45);background:rgba(245,158,11,.12);color:#fcd34d;font-weight:560}
    .ve-summary-btn:hover:not(:disabled){background:rgba(245,158,11,.22)!important;border-color:rgba(245,158,11,.7)!important}
    .ve-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .ve-ver-tag{font-size:11px;font-weight:550;padding:1.5px 7px;border-radius:999px;color:var(--muted);background:var(--tint);border:1px solid var(--line);letter-spacing:.2px}
    .ve-upd-badge{font-size:11.5px;font-weight:620;padding:2px 8px;border-radius:999px;border:1px solid rgba(110,231,183,.5);background:rgba(52,211,153,.14);color:#86f0c8;display:inline-flex;align-items:center;gap:5px;line-height:1.35}
    .ve-upd-badge:before{content:'';width:6px;height:6px;border-radius:50%;background:#34d399;box-shadow:0 0 8px rgba(52,211,153,.8)}
    .ve-upd-badge:hover:not(:disabled){background:rgba(52,211,153,.24)!important;border-color:rgba(110,231,183,.8)!important}
    .ve-upd-bar{margin-top:10px;padding:9px 13px;border-radius:11px;border:1px solid rgba(110,231,183,.34);background:rgba(52,211,153,.08);display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:12.5px;animation:ve-panel-in .18s var(--ease) both}
    .ve-upd-bar code{font:11.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;padding:2px 6px;border-radius:6px;background:rgba(0,0,0,.28);color:#c7f9e5}
    .ve-upd-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:11px 10px;margin:0 -10px;font-size:12.5px;color:var(--muted)}
    @media (prefers-reduced-motion:reduce){.ve-page *{animation:none!important;transition:none!important}}
    `

    function Panel({ t, open }) {
      const [status, setStatus] = useState(), [draft, setDraft] = useState({})
      const [tab, setTab] = useState('overview')
      const [error, setError] = useState('')
      const [enrollOpen, setEnrollOpen] = useState(false)
      const [promptIdx, setPromptIdx] = useState(0)
      const [enrollPhase, setEnrollPhase] = useState('idle'), [enrollNote, setEnrollNote] = useState('')
      const [newTerm, setNewTerm] = useState(''), [copiedId, setCopiedId] = useState('')
      const [newWrong, setNewWrong] = useState(''), [newRight, setNewRight] = useState('')
      const [newTrig, setNewTrig] = useState(''), [newBody, setNewBody] = useState('')
      const [repolished, setRepolished] = useState({}), [repolishing, setRepolishing] = useState('')
      const [recordingKey, setRecordingKey] = useState('')
      const [useMirror, setUseMirror] = useState(false), [prewarming, setPrewarming] = useState(false)
      const [updateOpen, setUpdateOpen] = useState(false), [checkingUpdate, setCheckingUpdate] = useState(false)
      const serial = useRef(0), mic = useRef(null), enrollMic = useRef(null), keyRecStop = useRef(null), updatingRef = useRef(false)
      function report(e) { setError(e.message) }
      async function refresh() {
        const n = ++serial.current
        try {
          const next = await request()
          if (serial.current === n) {
            const wasUpdating = updatingRef.current
            updatingRef.current = Boolean(next?.update?.updating)
            if (wasUpdating && !updatingRef.current) setError('')
            setStatus(next)
          }
        } catch (e) {
          // Suppress transient disconnect while DSH Plugin Manager hot-reloads this plugin mid-update.
          if (serial.current === n && !updatingRef.current) report(e)
        }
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
        return () => { clearInterval(timer); keyRecStop.current?.(); window.removeEventListener('blur', stop); stop(); serial.current++ }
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
        snippet: t('快捷短语', 'Snippet'), agent: t('DSH 对话', 'DSH chat'), approval: t('语音授权', 'Voice approval') }
      const isMac = typeof navigator === 'object' && navigator.platform ? /mac/i.test(navigator.platform) : true
      const keyLabels = isMac
        ? { right_option: 'Right ⌥', right_control: 'Right ⌃', 'option+space': '⌥ Space', f5: 'F5', double_f5: t('双击 F5', 'Double F5'), double_right_control: t('双击 Right ⌃', 'Double Right ⌃'), double_right_option: t('双击 Right ⌥', 'Double Right ⌥'), 'option+h': '⌥ H', 'option+v': '⌥ V', off: t('关闭', 'Off') }
        : { right_control: 'Right Ctrl', right_option: 'Right Alt', 'option+space': 'Alt Space', f5: 'F5', double_f5: t('双击 F5', 'Double F5'), double_right_control: t('双击 Right Ctrl', 'Double Right Ctrl'), double_right_option: t('双击 Right Alt', 'Double Right Alt'), 'option+h': 'Alt H', 'option+v': 'Alt V', off: t('关闭', 'Off') }
      const hotkeys = isMac
        ? [['f5', 'F5'], ['right_option', 'Right ⌥'], ['right_control', 'Right ⌃'], ['option+space', '⌥ Space'], ['off', t('关闭', 'Off')]]
        : [['right_option', 'Right Alt'], ['right_control', 'Right Ctrl'], ['option+space', 'Alt Space'], ['f5', 'F5'], ['off', t('关闭', 'Off')]]
      const historyHotkeys = isMac
        ? [['double_f5', t('双击 F5', 'Double-tap F5')], ['double_right_option', t('双击 Right ⌥', 'Double-tap Right ⌥')], ['double_right_control', t('双击 Right ⌃', 'Double-tap Right ⌃')], ['option+h', '⌥ H'], ['option+v', '⌥ V'], ['off', t('关闭', 'Off')]]
        : [['double_right_option', t('双击 Right Alt', 'Double-tap Right Alt')], ['double_right_control', t('双击 Right Ctrl', 'Double-tap Right Ctrl')], ['option+h', 'Alt H'], ['option+v', 'Alt V'], ['double_f5', t('双击 F5', 'Double-tap F5')], ['off', t('关闭', 'Off')]]
      const formatCustomKey = value => {
        if (!value) return ''
        if (keyLabels[value]) return keyLabels[value]
        const dbl = value.startsWith('double:custom:')
        const raw = dbl ? value.slice(14) : value.startsWith('custom:') ? value.slice(7) : value
        const nicePart = part => {
          if (part === 'ControlLeft') return isMac ? 'Left ⌃' : 'Left Ctrl'
          if (part === 'ControlRight') return isMac ? 'Right ⌃' : 'Right Ctrl'
          if (part === 'AltLeft') return isMac ? 'Left ⌥' : 'Left Alt'
          if (part === 'AltRight') return isMac ? 'Right ⌥' : 'Right Alt'
          if (part === 'ShiftLeft') return isMac ? 'Left ⇧' : 'Left Shift'
          if (part === 'ShiftRight') return isMac ? 'Right ⇧' : 'Right Shift'
          if (part === 'MetaLeft') return isMac ? 'Left ⌘' : 'Left Super'
          if (part === 'MetaRight') return isMac ? 'Right ⌘' : 'Right Super'
          if (part === 'Ctrl') return isMac ? '⌃' : 'Ctrl'
          if (part === 'Alt') return isMac ? '⌥' : 'Alt'
          if (part === 'Shift') return isMac ? '⇧' : 'Shift'
          if (part === 'Super') return isMac ? '⌘' : 'Super'
          if (part.startsWith('Key')) return part.slice(3)
          if (part.startsWith('Digit')) return part.slice(5)
          return part
        }
        const pretty = raw.split('+').map(nicePart).join(' + ')
        return dbl ? t(`双击 ${pretty}`, `Double ${pretty}`) : pretty
      }
      if (values.pttHotkey && !hotkeys.some(([v]) => v === values.pttHotkey)) {
        hotkeys.unshift([values.pttHotkey, t(`自定义 · ${formatCustomKey(values.pttHotkey)}`, `Custom · ${formatCustomKey(values.pttHotkey)}`)])
      }
      if (values.historyHotkey && !historyHotkeys.some(([v]) => v === values.historyHotkey)) {
        historyHotkeys.unshift([values.historyHotkey, t(`自定义 · ${formatCustomKey(values.historyHotkey)}`, `Custom · ${formatCustomKey(values.historyHotkey)}`)])
      }
      const primaryKeyLabel = formatCustomKey(values.pttHotkey)
      const setDraftField = (key, next) => setDraft(prev => {
        const copy = { ...prev, [key]: next }
        if (copy[key] === settings[key]) delete copy[key]
        return copy
      })
      const startKeyRecord = targetField => {
        if (keyRecStop.current) { keyRecStop.current(); keyRecStop.current = null }
        if (recordingKey === targetField) { setRecordingKey(''); return }
        setRecordingKey(targetField)
        setError('')
        const singleMods = new Set(['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight'])
        const specialKeys = new Set(['CapsLock', 'Insert', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Pause', 'ScrollLock', 'PrintScreen', 'Backquote', 'Tab'])
        const chordKeys = new Set([...specialKeys, 'Space', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash'])
        let pendingMod = ''
        const cleanup = () => {
          window.removeEventListener('keydown', onDown, true)
          window.removeEventListener('keyup', onUp, true)
          window.removeEventListener('blur', onBlur)
          keyRecStop.current = null
          setRecordingKey('')
        }
        const commit = spec => {
          let value = `custom:${spec}`
          if (targetField === 'pttHotkey') {
            if (spec === 'F5') value = 'f5'
            else if (spec === 'ControlRight') value = 'right_control'
            else if (spec === 'AltRight') value = 'right_option'
            else if (spec === 'Alt+Space') value = 'option+space'
          } else if (targetField === 'historyHotkey') {
            if (spec === 'Alt+KeyH') value = 'option+h'
            else if (spec === 'Alt+KeyV') value = 'option+v'
            else if (!spec.includes('+')) {
              const ptt = values.pttHotkey
              if (spec === 'F5' && ptt === 'f5') value = 'double_f5'
              else if (spec === 'ControlRight' && ptt === 'right_control') value = 'double_right_control'
              else if (spec === 'AltRight' && ptt === 'right_option') value = 'double_right_option'
              else if (ptt === `custom:${spec}`) value = `double:custom:${spec}`
            }
          }
          setDraftField(targetField, value)
          cleanup()
        }
        const onBlur = () => cleanup()
        const onDown = e => {
          e.preventDefault(); e.stopPropagation()
          if (e.repeat) return
          const code = e.code || ''
          if (code === 'Escape') { cleanup(); return }
          if (singleMods.has(code)) {
            const modsHeld = (e.ctrlKey ? 1 : 0) + (e.altKey ? 1 : 0) + (e.shiftKey ? 1 : 0) + (e.metaKey ? 1 : 0)
            pendingMod = modsHeld <= 1 ? code : ''
            return
          }
          pendingMod = ''
          const mods = []
          if (e.ctrlKey) mods.push('Ctrl')
          if (e.altKey) mods.push('Alt')
          if (e.shiftKey) mods.push('Shift')
          if (e.metaKey) mods.push('Super')
          const isFn = /^F(?:[1-9]|1\d|20)$/.test(code)
          const isAlnum = /^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code)
          if (mods.length === 0) {
            if (isFn || specialKeys.has(code)) { commit(code); return }
            setError(t('单键请使用功能键 / 修饰键（如 Right Ctrl、Right Shift、F6–F12、CapsLock、Insert），普通字母需搭配 Ctrl/Alt/Shift。', 'Use a function/modifier key alone, or add Ctrl/Alt/Shift for letter keys.'))
            cleanup(); return
          }
          if (isFn || isAlnum || chordKeys.has(code)) {
            commit([...mods, code].join('+'))
          } else {
            setError(t(`不支持录制按键 ${code || e.key}`, `Unsupported key: ${code || e.key}`))
            cleanup()
          }
        }
        const onUp = e => {
          if (!pendingMod || e.code !== pendingMod) return
          e.preventDefault(); e.stopPropagation()
          commit(pendingMod)
        }
        window.addEventListener('keydown', onDown, true)
        window.addEventListener('keyup', onUp, true)
        window.addEventListener('blur', onBlur)
        keyRecStop.current = cleanup
      }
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
        const control = options ? h('select', { value, onChange: change, name: key },
          ...options.map(([id, name]) => h('option', { key: id, value: id }, name))) :
          h('input', { type, onChange: change, name: key, ...(type === 'checkbox' ? { checked: value } :
            { value: value ?? '', placeholder: extra.placeholder ?? '' }) })
        return h('label', { className: 've-item', 'data-dim': extra.dim ? 'true' : undefined },
          h('span', { className: 've-item-meta' },
            h('span', { className: 've-item-title' }, title),
            extra.desc && h('span', { className: 've-item-desc' }, extra.desc)),
          extra.recordKey ? h('span', { className: 've-key-ctrl' },
            control,
            h('button', {
              type: 'button',
              className: 've-rec-key',
              'data-recording': recordingKey === key ? 'true' : undefined,
              onClick(e) { e.preventDefault(); e.stopPropagation(); startKeyRecord(key) },
            }, recordingKey === key ? t('请按键… (Esc取消)', 'Press key… (Esc)') : t('录制按键', 'Record'))) : control)
      }

      const group = (title, desc, ...children) => h('div', { className: 've-group' },
        h('div', { className: 've-group-head' }, h('h2', null, title), desc && h('p', null, desc)),
        h('div', { className: 've-list' }, ...children))

      function begin() { setError(''); mic.current.begin(stt.maxDurationSeconds) }
      function release() { mic.current.release() }
      async function runRepolish(id, sourceText, mode) {
        if (!sourceText || repolishing) return
        setError('')
        const key = `${id}:${mode}`
        setRepolishing(key)
        try {
          const res = await request({ action: 'repolish', text: sourceText, mode })
          setRepolished(prev => ({ ...prev, [id]: { mode, text: res.text } }))
          navigator.clipboard?.writeText?.(res.text)
          setCopiedId(`re:${id}`)
        } catch (e) { report(e) }
        finally { setRepolishing('') }
      }

      const vp = status.voiceprint
      const qwen = status.qwen
      const upd = status.update
      const showUpdateBadge = Boolean(upd && (upd.updating || (upd.updateAvailable && values.checkUpdates !== false)))
      const updateStepLabels = {
        checking: t('校验版本中…', 'Checking…'),
        removing: t('正在替换旧版…', 'Replacing old version…'),
        installing: t('DSH 正在安装新版…', 'Installing via DSH…'),
        applying: t('正在重载插件…', 'Reloading plugin…'),
        restoring: t('安装失败，正在回滚…', 'Restoring previous version…'),
        cancelling: t('正在取消…', 'Cancelling…'),
      }
      const updateStepText = upd?.updateStep ? (updateStepLabels[upd.updateStep] || upd.updateStep) : t('正在通过 DSH 更新…', 'Updating via DSH…')
      const triggerDshUpdate = async () => {
        updatingRef.current = true
        setUpdateOpen(true)
        await action(() => request({ action: 'apply_update', version: upd?.latestVersion }))
      }
      const formatModelSize = mb => !mb ? '' : mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`
      const resolveDisplayModelId = raw => {
        const clean = String(raw || '').trim()
        if (isMac) return clean || 'mlx-community/Qwen3-ASR-1.7B-8bit'
        const low = clean.toLowerCase()
        if (!clean || low.startsWith('mlx-community/qwen3-asr-1.7b')) return 'Qwen/Qwen3-ASR-1.7B'
        if (low.startsWith('mlx-community/qwen3-asr-0.6b')) return 'Qwen/Qwen3-ASR-0.6B'
        return clean
      }
      const selectedQwenModel = resolveDisplayModelId(values.qwenAsrModel)
      const selectedCache = qwen?.cachedModels?.[selectedQwenModel] ?? (
        qwen && selectedQwenModel === qwen.modelId
          ? { downloaded: qwen.modelDownloaded, sizeMb: qwen.modelSizeMb }
          : null
      )
      const selectedModelDownloaded = Boolean(selectedCache?.downloaded)
      const selectedModelSize = formatModelSize(selectedCache?.sizeMb)
      const qwenInstalling = qwen?.install?.state === 'running'
      const selectedFailed = qwen?.install?.state === 'error' && qwen.install.targetModel === selectedQwenModel
      const selectedAllReady = Boolean(qwen && !selectedFailed && qwen.venvReady && qwen.runtimeReady && selectedModelDownloaded && qwen.audioModelsReady)
      const sampleCount = vp?.sampleCount ?? 0
      const maxSamples = vp?.maxSamples ?? 24
      const currentPrompt = t(...voicePrompts[promptIdx % voicePrompts.length])
      const extKey = status.externalHotkeys?.[0]
      const polishModels = [['', t('默认（DeepSeek Flash · 极速推荐）', 'Default (DeepSeek Flash)')]]
      for (const m of status.availableModels ?? []) polishModels.push([m.value, m.label])
      if (values.polishModel && !polishModels.some(([v]) => v === values.polishModel)) {
        polishModels.push([values.polishModel, values.polishModel])
      }
      const tabs = [
        ['overview', t('概览与历史', 'Overview'), status.memory?.totalHistory ? String(status.memory.totalHistory) : null],
        ['hotkeys', t('按键与引擎', 'Keys & STT'), formatCustomKey(settings.pttHotkey)],
        ['memory', t('润色与词库', 'Polish & Lexicon'), status.memory?.termCount ? `${status.memory.termCount}` : null],
        ['voiceprint', t('声纹与降噪', 'Voiceprint & Audio'), sampleCount > 0 ? `${sampleCount}/${maxSamples}` : t('自动学', 'Auto')],
      ]

      const activeTabIndex = Math.max(0, tabs.findIndex(([id]) => id === tab))

      return h('div', { className: 've-page' }, h('main', null,
        h('header', null,
          h('div', { className: 've-mark' },
            h('span', { className: 've-hero-icon' }, h(Icon, { size: 22 })),
            h('div', null,
              h('div', { className: 've-title-row' },
                h('h1', null, t('声落 · DSH-Saylo', 'DSH-Saylo')),
                upd?.currentVersion && h('span', { className: 've-ver-tag' }, `v${upd.currentVersion}`),
                showUpdateBadge && h('button', {
                  type: 'button',
                  className: 've-upd-badge',
                  title: upd.updating
                    ? updateStepText
                    : t(`发现 npm 新版本 v${upd.latestVersion}，点击更新`, `New version v${upd.latestVersion} on npm — click to update`),
                  onClick: () => setUpdateOpen(v => !v),
                }, upd.updating ? updateStepText : `↑ v${upd.latestVersion}`)),
              h('div', { className: 've-hero-sub' }, t('话音刚落，字已上屏 · 本地实时流式语音输入法', 'Local streaming voice input method')))),
          h('span', { className: 've-pill', role: 'status', 'data-warn': paused || !settings.enabled || state === 'error' }, label)),

        (showUpdateBadge || upd?.updateMessage || upd?.updateError) && (updateOpen || upd?.updating || upd?.updateState === 'restart-required') && h('div', { className: 've-upd-bar', role: 'status' },
          h('span', null,
            upd.updating
              ? updateStepText
              : upd.updateMessage
                ? upd.updateMessage
                : upd.updateError
                  ? t(`更新失败：${upd.updateError}`, `Update failed: ${upd.updateError}`)
                  : upd.canDshUpdate
                    ? t(`发现 npm 新版本 v${upd.latestVersion}（当前 v${upd.currentVersion}），可直接通过 DSH 插件管理器更新。`, `New version v${upd.latestVersion} on npm (current v${upd.currentVersion}) — update directly via DSH.`)
                    : h('span', null,
                      upd.installKind === 'local'
                        ? t(`npm 已发布 v${upd.latestVersion}（当前为本地开发链接 v${upd.currentVersion}）：`, `v${upd.latestVersion} on npm (local dev link v${upd.currentVersion}): `)
                        : t(`npm 已发布新版本 v${upd.latestVersion}（当前 v${upd.currentVersion}）：`, `New version v${upd.latestVersion} on npm (current v${upd.currentVersion}): `),
                      h('code', null, upd.installCommand || 'npm install dsh-saylo@latest'))),
          h('div', { className: 've-mark', style: { gap: '6px' } },
            upd.updating
              ? button(t('取消更新', 'Cancel'), () => request({ action: 'cancel_update' }), { className: 've-mini ve-danger' })
              : upd.canDshUpdate && upd.updateAvailable
                ? h('button', { type: 'button', className: 've-mini ve-primary', onClick: triggerDshUpdate },
                  upd.updateState === 'error' ? t('重试 DSH 更新', 'Retry DSH update') : t(`一键更新到 v${upd.latestVersion}`, `Update to v${upd.latestVersion}`))
                : upd.updateAvailable && h('button', {
                  type: 'button', className: 've-mini ve-primary',
                  onClick() { navigator.clipboard?.writeText?.(upd.installCommand || 'npm install dsh-saylo@latest'); setCopiedId('upd') },
                }, copiedId === 'upd' ? t('已复制命令', 'Copied') : t('复制更新命令', 'Copy command')),
            upd.releaseUrl && h('a', {
              href: upd.releaseUrl, target: '_blank', rel: 'noreferrer', className: 've-link',
            }, t('查看更新日志', 'Release notes')),
            !upd.updating && button(t('关闭检测', 'Disable'), async () => {
              await request({ action: 'settings', settings: { checkUpdates: false } })
              setUpdateOpen(false)
            }, { className: 've-mini' }))),

        h('div', { className: 've-summary' },
          h('span', { className: 've-meta-tag' }, t('按键', 'Key'), h('b', null, formatCustomKey(settings.pttHotkey))),
          h('span', { className: 've-meta-tag' }, t('引擎', 'STT'), h('b', null, stt.providerId || 'auto')),
          qwen && values.sttProvider === 'qwen3-asr-local' && (
            qwenInstalling
              ? h('button', { type: 'button', className: 've-summary-btn', onClick: () => setTab('hotkeys') },
                t(`千问安装中 ${qwen.install.progress}%`, `Installing Qwen ${qwen.install.progress}%`))
              : !selectedAllReady
                ? h('button', { type: 'button', className: 've-summary-btn', onClick: () => setTab('hotkeys') },
                  t('千问模型未就绪 · 去安装', 'Qwen missing · Install'))
                : h('span', { className: 've-meta-tag' }, t('千问', 'Qwen'),
                  h('b', { style: { color: '#6ee7b7' } }, qwen.workerRunning ? t('✓ 热备中', '✓ Warm') : t('✓ 就绪', '✓ Ready')))
          ),
          extKey && h('span', { className: 've-meta-tag' }, extKey.label || extKey.id, h('b', null, keyLabels[extKey.hotkey] || extKey.hotkey)),
          (status.approval || status.awaitingSend) && sessionId && h('span', { style: { flex: 1 } }),
          (status.approval || status.awaitingSend) && sessionId && button(sessionId, () => open(sessionId), { className: 've-link' })),

        (error || status.error) && h('div', { role: 'alert', className: 've-alert' }, error || status.error),

        status.approval && h('section', { className: 've-card', role: 'status' },
          h('small', null, t('需要授权 · 请在悬浮窗或会话中处理', 'Approval needed · use the widget or conversation')),
          h('h2', null, status.approval.target || status.approval.title),
          h('p', { className: 've-log-text' }, status.approval.detail)),

        // Top Navigation Tabs with GPU sliding indicator
        h('nav', { className: 've-tabs', role: 'tablist' },
          h('span', { className: 've-tab-slider', 'aria-hidden': true, style: { transform: `translateX(${activeTabIndex * 100}%)` } }),
          ...tabs.map(([id, title, badge]) =>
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
          h('div', { className: 've-panel', role: 'tabpanel', hidden: tab !== 'overview', 'data-active': tab === 'overview' ? 'true' : undefined },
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
                  status.awaitingSend && button(t('发送', 'Send'), () => request({ action: 'send' })),
                  status.lastTranscript && h('button', {
                    type: 'button', className: 've-mini',
                    onClick() { navigator.clipboard?.writeText?.(status.lastTranscript); setCopiedId('last') },
                  }, copiedId === 'last' ? t('已复制', 'Copied') : t('复制', 'Copy')))),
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
                ? h('div', { className: 've-hist', style: { maxHeight: '380px' } }, ...status.memory.history.map(item => {
                  const re = repolished[item.id]
                  const busy = repolishing.startsWith(`${item.id}:`)
                  return h('div', { key: item.id, className: 've-hist-item' },
                    h('div', { className: 've-row' },
                      h('small', null, new Date(item.createdAt).toLocaleTimeString(), item.appName && ` · ${item.appName}`, item.mode && ` · ${modes[item.mode] || item.mode}`),
                      h('div', { className: 've-mark', style: { gap: '6px' } },
                        h('button', {
                          type: 'button', className: 've-mini', disabled: Boolean(repolishing),
                          onClick: () => runRepolish(item.id, item.rawText || item.text, 'concise'),
                        }, repolishing === `${item.id}:concise` ? t('精简中…', 'Trimming…') : t('精简', 'Concise')),
                        h('button', {
                          type: 'button', className: 've-mini', disabled: Boolean(repolishing),
                          onClick: () => runRepolish(item.id, item.text, 'en'),
                        }, repolishing === `${item.id}:en` ? t('翻译中…', 'Translating…') : t('译英文', 'To EN')),
                        h('button', {
                          type: 'button', className: 've-mini', disabled: busy,
                          onClick() { navigator.clipboard?.writeText?.(item.text); setCopiedId(item.id) },
                        }, copiedId === item.id ? t('已复制', 'Copied') : t('复制', 'Copy')))),
                    h('p', null, item.text),
                    re && h('div', { className: 've-repolish' },
                      h('div', { className: 've-row' },
                        h('small', null, re.mode === 'en' ? t('英文译文（已自动复制）', 'English (copied)') : t('精简版（已自动复制）', 'Concise (copied)')),
                        h('button', {
                          type: 'button', className: 've-mini',
                          onClick() { navigator.clipboard?.writeText?.(re.text); setCopiedId(`re:${item.id}`) },
                        }, copiedId === `re:${item.id}` ? t('已复制', 'Copied') : t('复制结果', 'Copy'))),
                      h('p', null, re.text)))
                }))
                : h('small', null, t('还没有历史记录，按 F5 说一句话试试吧。', 'No history yet — press your hotkey and speak.')))),

          // TAB 2: Hotkeys, Engine & DSH Integration
          h('div', { className: 've-panel', role: 'tabpanel', hidden: tab !== 'hotkeys', 'data-active': tab === 'hotkeys' ? 'true' : undefined },
            group(t('快捷按键与输入方式', 'Hotkeys & input mode'),
              t('设置语音输入法的触发按键、浮窗与麦克风响应方式。', 'Configure how voice input is triggered and displayed.'),
              field('enabled', t('启用声落 (DSH-Saylo)', 'Enable DSH-Saylo'), null, {
                desc: t('总开关；关闭后不再监听全局快捷键，也不显示悬浮条。', 'Master switch for global hotkeys and floating overlay.'),
              }),
              field('pttHotkey', t('语音输入快捷键', 'Voice input hotkey'), hotkeys, {
                recordKey: true,
                desc: t('选择预设，或点右侧「录制按键」自定义。', 'Pick a preset or click Record to bind any key.'),
              }),
              field('triggerMode', t('语音输入触发方式', 'Voice input trigger'), [
                ['toggle', t('点按开关（按一下开始，再按结束）', 'Toggle (tap to start/stop)')],
                ['hold', t('长按说话（松手结束）', 'Hold to talk')],
                ['hybrid', t('混合（短按开关 / 长按松手）', 'Hybrid (tap toggle / hold PTT)')],
              ], {
                desc: t('点按模式解放双手，适合连续说长句。', 'Toggle mode is hands-free for longer sentences.'),
              }),
              field('holdDirective', t('长按先说润色指令（未选字切风格 / 选字直接改写）', 'Hold hotkey for one-turn style directive'), null, {
                dim: values.triggerMode !== 'toggle',
                desc: t(`点按 ${primaryKeyLabel} 正常听写；未选字时长按先说「英文输入 / 更口语化」松手再说正文；选中文字时长按直接说出要求，松手立即润色或弹出灵动岛卡片。`, `Toggle mode superpower: hold ${primaryKeyLabel} without selection for a one-turn style directive, or with selected text to rewrite or display a Dynamic Island card directly on release.`),
              }),
              field('cancelEmptyDirective', t('长按未说话自动取消', 'Cancel if long-press has no speech'), null, {
                dim: values.triggerMode !== 'toggle' || !values.holdDirective,
                desc: t(`长按 ${primaryKeyLabel} 松手时若未检测到说话，直接取消本次听写；关闭则自动回退为正常听写。`, `Cancels dictation if you hold and release ${primaryKeyLabel} silently; when off, falls back to normal dictation.`),
              }),
              field('historyHotkey', t('快速唤出历史粘贴', 'Quick history paste hotkey'), historyHotkeys, {
                recordKey: true,
                desc: t('任意应用唤出悬浮历史面板；支持点击右侧自定义录制。', 'Opens a floating history picker in any app.'),
              }),
              field('floatingWidget', t('悬浮语音条', 'Floating widget'), null, {
                desc: t('说话时在顶部中央显示实时伸展细条；平时自动隐藏。', 'Shows a slim expanding pill at top-center while active.'),
              }),
              field('soundCues', t('盲操轻提示音', 'Subtle sound cues'), null, {
                desc: t('麦克风真正就绪、进入指令模式、上屏或 Esc 取消时发出极轻反馈音，无需抬头看小条。', 'Plays soft chimes on mic-ready, directive mode, paste, and cancel for eyes-free use.'),
              }),
              field('micWarmMode', t('麦克风预热', 'Microphone warm-up'), [
                ['smart', t('智能热备（推荐，3 分钟内零等待）', 'Smart (recommended, warm for 3 min)')],
                ['always', t('始终热备（随时 0 延迟开口）', 'Always warm (instant start)')],
                ['off', t('关闭（每次重新启动麦克风）', 'Off (cold start every time)')],
              ], {
                desc: t('保持麦克风就绪可消除开头等待与漏字。', 'Keeps the mic warm to prevent clipping the start of speech.'),
              })),

            group(t('语音识别引擎', 'Speech recognition engine'),
              isMac
                ? t('默认使用本机 Qwen3-ASR (MLX)，离线实时边说边出字。', 'Local Qwen3-ASR (MLX) provides fast offline streaming captions.')
                : t('默认使用本机 Qwen3-ASR (CUDA/PyTorch)，支持 NVIDIA GPU 离线实时流式转写。', 'Local Qwen3-ASR (CUDA/PyTorch) provides fast GPU-accelerated offline streaming captions.'),
              field('sttProvider', t('语音识别引擎', 'Transcription provider'), [
                ['qwen3-asr-local', isMac ? t('本机 Qwen3-ASR (MLX · 默认推荐)', 'Local Qwen3-ASR (MLX · default)') : t('本机 Qwen3-ASR (CUDA · 默认推荐)', 'Local Qwen3-ASR (CUDA · default)')],
                ['custom-openai-stt', t('自定义 OpenAI 兼容接口', 'Custom OpenAI-compatible STT')],
                ['auto', t('跟随 DSH 默认', 'Follow DSH default')],
                ['sensevoice-local', t('本机 SenseVoice', 'Local SenseVoice')],
                ['deepseek-asr', t('DeepSeek 云端', 'DeepSeek Cloud')],
              ]),
              field('replaceDshStt', t('替换 DSH 内置语音转写（支持实时流式）', 'Replace DSH built-in STT (live streaming)'), null, {
                desc: t('开启后，点击 DSH 聊天框麦克风按钮也将直接边说边出字，并使用本插件的降噪与机主声纹。', 'Replaces DSH’s composer mic button with live streaming transcription, denoising, and voiceprint.'),
              }),
              field('prewarmModels', t('后台静默预热本地引擎', 'Pre-warm local engines on startup'), null, {
                desc: isMac
                  ? t('DSH 启动后自动在后台预热 Rust 音频核与 Qwen3-ASR 及 Metal 算子，首次按键零冷启等待。', 'Silently warms Rust audio core and Qwen3-ASR Metal kernels after launch for instant first dictation.')
                  : t('DSH 启动后自动在后台预热 Rust 音频核与 Qwen3-ASR CUDA 权重，首次按键零冷启等待。', 'Silently warms Rust audio core and Qwen3-ASR CUDA weights after launch for instant first dictation.'),
              }),
              field('qwenAsrModel', t('Qwen3-ASR 模型', 'Qwen3-ASR model'), (() => {
                const rawList = isMac ? [
                  ['mlx-community/Qwen3-ASR-1.7B-8bit', t('1.7B-8bit（精度最高 · 推荐）', '1.7B-8bit (recommended)')],
                  ['mlx-community/Qwen3-ASR-0.6B-bf16', t('0.6B-bf16（极速轻量）', '0.6B-bf16 (fastest)')],
                  ['mlx-community/Qwen3-ASR-0.6B-8bit', t('0.6B-8bit（超省内存）', '0.6B-8bit (compact)')],
                  ['mlx-community/Qwen3-ASR-1.7B-4bit', t('1.7B-4bit（均衡）', '1.7B-4bit (balanced)')],
                ] : [
                  ['Qwen/Qwen3-ASR-1.7B', t('Qwen3-ASR-1.7B（CUDA BF16 · 精度最高推荐）', 'Qwen3-ASR-1.7B (CUDA BF16 · recommended)')],
                  ['Qwen/Qwen3-ASR-0.6B', t('Qwen3-ASR-0.6B（CUDA BF16 · 极速省显存）', 'Qwen3-ASR-0.6B (CUDA BF16 · fastest)')],
                ]
                if (values.qwenAsrModel && !rawList.some(([v]) => v === values.qwenAsrModel)) {
                  rawList.unshift([values.qwenAsrModel, values.qwenAsrModel])
                }
                return rawList.map(([id, text]) => {
                  const c = qwen?.cachedModels?.[resolveDisplayModelId(id)]
                  if (!c) return [id, text]
                  const tag = c.downloaded ? t(` · ✓ 已下载`, ` · ✓ cached`) : t(` · 未下载`, ` · not downloaded`)
                  return [id, `${text}${tag}`]
                })
              })(), {
                dim: values.sttProvider !== 'qwen3-asr-local',
                desc: t('1.7B 中英混说最准；0.6B 响应更快、占用更小。', '1.7B has top bilingual accuracy; 0.6B is even faster.'),
              }),
              qwen && h('div', {
                className: 've-model-card',
                'data-dim': values.sttProvider !== 'qwen3-asr-local' ? 'true' : undefined,
                'data-ready': selectedAllReady ? 'true' : undefined,
              },
              h('div', { className: 've-row' },
                h('div', null,
                  h('div', { className: 've-item-title' }, t('千问本地模型安装状态', 'Qwen3-ASR local model status')),
                  h('small', null, selectedQwenModel)),
                h('span', {
                  className: 've-pill',
                  'data-live': qwenInstalling ? 'true' : undefined,
                  'data-warn': !qwenInstalling && !selectedAllReady ? 'true' : undefined,
                }, qwenInstalling
                  ? t(`安装中 · ${qwen.install.progress}%`, `Installing · ${qwen.install.progress}%`)
                  : selectedAllReady
                    ? (qwen.workerRunning ? t('已就绪 · 内存/显存热备中', 'Ready · Loaded in memory') : t('已安装就绪', 'Installed & ready'))
                    : selectedFailed ? t('未就绪', 'Not ready') : t('未完整安装', 'Setup needed'))),
              h('div', { className: 've-model-checks' },
                h('span', { className: 've-chk', 'data-ok': String(Boolean(qwen.venvReady && qwen.runtimeReady)) },
                  (qwen.venvReady && qwen.runtimeReady) ? '✓' : '○',
                  qwen.backend === 'mlx' ? t('运行环境 (MLX)', 'Runtime (MLX)') : t('运行环境 (PyTorch/CUDA)', 'Runtime (PyTorch/CUDA)'),
                  (qwen.venvReady && qwen.runtimeReady) ? t('已就绪', 'Ready') : t('未安装', 'Missing')),
                h('span', { className: 've-chk', 'data-ok': String(selectedModelDownloaded) },
                  selectedModelDownloaded ? '✓' : '○',
                  t('模型权重', 'Weights'),
                  selectedModelDownloaded ? (selectedModelSize ? t(`已下载 · ${selectedModelSize}`, `Cached · ${selectedModelSize}`) : t('已下载', 'Cached')) : t('未下载', 'Not downloaded')),
                h('span', { className: 've-chk', 'data-ok': String(Boolean(qwen.audioModelsReady)) },
                  qwen.audioModelsReady ? '✓' : '○',
                  t('降噪与声纹模型', 'Audio models'),
                  qwen.audioModelsReady ? t('3/3 就绪', '3/3 ready') : t(`${qwen.audioModelsCount ?? 0}/3 待下载`, `${qwen.audioModelsCount ?? 0}/3 missing`))),
              (qwenInstalling || qwen.install?.state === 'error' || qwen.install?.state === 'done') && h('div', { style: { marginTop: '10px' } },
                h('div', { className: 've-row' },
                  h('small', null, qwen.install.step || (qwenInstalling ? t('正在执行安装…', 'Installing…') : '')),
                  h('small', null, `${qwen.install.progress ?? 0}%`)),
                h('div', { className: 've-prog', 'aria-hidden': true },
                  h('div', { className: 've-prog-fill', style: { transform: `scaleX(${Math.max(0.03, (qwen.install.progress ?? 0) / 100)})` } })),
                qwen.install.error && h('div', { className: 've-alert', style: { marginTop: '8px', padding: '7px 10px', fontSize: '12px' } }, qwen.install.error),
                qwen.install.log?.length > 0 && (qwenInstalling || qwen.install.state === 'error') &&
                  h('pre', { className: 've-install-log' }, qwen.install.log.join('\n'))),
              h('div', { className: 've-actions', style: { margin: '12px 0 0' } },
                qwenInstalling
                  ? button(t('取消安装', 'Cancel install'), () => request({ action: 'cancel_install_qwen' }), { className: 've-danger' })
                  : !selectedAllReady
                    ? h('div', { className: 've-mark', style: { width: '100%', justifyContent: 'space-between' } },
                      h('div', { className: 've-mark' },
                        button(
                          qwen.install?.state === 'error'
                            ? t('重试一键安装', 'Retry install')
                            : (qwen.venvReady && qwen.runtimeReady && qwen.audioModelsReady)
                              ? t('一键下载当前模型', 'Download selected model')
                              : t('一键安装千问模型与环境', 'One-click install Qwen & runtime'),
                          () => request({ action: 'install_qwen', model: selectedQwenModel, useMirror }),
                          { className: 've-primary' },
                        ),
                        h('button', {
                          type: 'button',
                          className: 've-mirror-btn',
                          'data-on': useMirror ? 'true' : undefined,
                          onClick: () => setUseMirror(v => !v),
                          title: t('中国大陆网络建议开启，走 hf-mirror.com 加速模型下载', 'Use hf-mirror.com for faster HuggingFace downloads in China'),
                        }, useMirror ? t('✓ 国内镜像加速 (hf-mirror)', '✓ Mirror (hf-mirror)') : t('国内镜像加速 (hf-mirror)', 'Use hf-mirror'))),
                      h('small', null, t('安装完成后自动生效，无需重启', 'Takes effect immediately without restart')))
                    : h('div', { className: 've-mark', style: { width: '100%', justifyContent: 'space-between' } },
                      h('button', {
                        type: 'button',
                        disabled: prewarming,
                        onClick: async () => {
                          setPrewarming(true)
                          try { await action(() => request({ action: 'prewarm_qwen', model: selectedQwenModel })) }
                          finally { setPrewarming(false) }
                        },
                      }, prewarming ? t('正在预热加载…', 'Prewarming…') : (qwen.workerRunning ? t('已热备 · 重新预热', 'Warm · Re-warm') : t('立即预热加载', 'Prewarm now'))),
                      h('small', null, qwen.install?.state === 'done'
                        ? t('✓ 已安装并生效，无需重启 DSH', '✓ Installed and active — no restart needed')
                        : t('本地离线运行 · 切换其他未下载模型时可随时一键下载', 'Runs 100% locally · switch models above to download others'))))),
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
              })),

            group(t('版本与更新检测', 'Version & updates'),
              t('静默对比 npm 最新版本，有新版时在标题旁以小徽标提醒。', 'Quietly checks npm for new releases and shows a compact badge when available.'),
              field('checkUpdates', t('自动检测 npm 新版本', 'Auto-check npm for updates'), null, {
                desc: t('启动后与每 6 小时检测一次（支持 npmmirror 备用源）；关闭后不再发起任何版本请求。', 'Checks on startup and every 6 hours (with npmmirror fallback); disable to stop all update checks.'),
              }),
              upd && h('div', { className: 've-upd-row' },
                h('span', null,
                  t(`当前版本 v${upd.currentVersion}`, `Current v${upd.currentVersion}`),
                  upd.installKind === 'local' ? t('（本地开发链接）', ' (local link)') : '',
                  upd.updating
                    ? ` · ${updateStepText}`
                    : upd.updateMessage
                      ? ` · ${upd.updateMessage}`
                      : upd.updateError
                        ? t(` · 更新失败 (${upd.updateError})`, ` · Update failed (${upd.updateError})`)
                        : upd.updateAvailable && values.checkUpdates !== false
                          ? t(` · 发现新版本 v${upd.latestVersion}`, ` · v${upd.latestVersion} available`)
                          : upd.latestVersion && values.checkUpdates !== false
                            ? t(` · 已是最新`, ` · Up to date`)
                            : upd.error && values.checkUpdates !== false
                              ? t(` · 检测失败 (${upd.error})`, ` · Check failed (${upd.error})`)
                              : ''),
                h('div', { className: 've-mark', style: { gap: '6px' } },
                  upd.updating
                    ? button(t('取消更新', 'Cancel'), () => request({ action: 'cancel_update' }), { className: 've-mini ve-danger' })
                    : upd.updateAvailable && values.checkUpdates !== false && (
                      upd.canDshUpdate
                        ? h('button', { type: 'button', className: 've-mini ve-primary', onClick: triggerDshUpdate },
                          t(`一键更新到 v${upd.latestVersion}`, `Update to v${upd.latestVersion}`))
                        : h('button', {
                          type: 'button', className: 've-mini ve-primary',
                          onClick() { navigator.clipboard?.writeText?.(upd.installCommand || 'npm install dsh-saylo@latest'); setCopiedId('upd-tab') },
                        }, copiedId === 'upd-tab' ? t('已复制', 'Copied') : t('复制更新命令', 'Copy update cmd'))),
                  !upd.updating && h('button', {
                    type: 'button', className: 've-mini', disabled: checkingUpdate || upd.checking,
                    onClick: async () => {
                      setCheckingUpdate(true)
                      try { await action(() => request({ action: 'check_update' })) }
                      finally { setCheckingUpdate(false) }
                    },
                  }, (checkingUpdate || upd.checking) ? t('检测中…', 'Checking…') : t('立即检查', 'Check now')))))),

          // TAB 3: Polishing & Adaptive Lexicon
          h('div', { className: 've-panel', role: 'tabpanel', hidden: tab !== 'memory', 'data-active': tab === 'memory' ? 'true' : undefined },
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
              field('polishModel', t('润色模型', 'Polish model'), polishModels, {
                dim: !values.dictationPolish,
                desc: t('可自由选用 DSH 中任意已配置模型来执行智能润色与选中改写。', 'Pick any model configured in DSH for dictation polishing and selection rewrite.'),
              }),
              field('customPolishPrompt', t('自定义润色偏好（可选）', 'Custom polish instruction (optional)'), null, {
                dim: !values.dictationPolish,
                placeholder: t('例：中英文间加空格，技术词保持英文', 'e.g. Add space between CJK & Latin; keep tech terms in English'),
                desc: t('附加个人排版或用词风格偏好（最多 300 字）。', 'Optional personal style note appended to the polisher (max 300 chars).'),
              }),
              field('selectionRewrite', t('选中改写', 'Rewrite selection by voice'), null, {
                desc: t('选中文字后说「翻译成英文 / 改委婉一点」直接原地替换。', 'Select text and say an edit command to transform it in place.'),
              }),
              field('adaptiveMemory', t('越用越懂你（个人词库与连续上下文）', 'Adaptive IME memory'), null, {
                desc: t('记住同应用近 10 分钟输入与常用术语，自动越用越准。', 'Remembers recent app context, terms, and recurring corrections.'),
              }),
              field('imeLexiconSync', t('联动本机输入法词库（Rime / Fcitx5）', 'Sync local IME lexicon (Rime / Fcitx5)'), null, {
                desc: t('只读同步本机 Rime / Fcitx5 个人历史词库，提升语音识别与同音纠错。', 'Reads local Rime / Fcitx5 user history to boost ASR and homophone fixes.'),
              }),
              field('imeLexiconPath', t('自定义词库路径', 'Custom lexicon path'), null, {
                dim: !values.imeLexiconSync,
                placeholder: t('留空自动检测 Rime / Fcitx5', 'Leave empty to auto-detect Rime / Fcitx5'),
                desc: t('可选：指定 Rime 目录、.userdb.txt 或每行一词的文本词表。', 'Optional Rime folder, .userdb.txt, or plain wordlist file.'),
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
                  `${status.memory?.termCount ?? 0} 词${status.memory?.syncedTermCount ? ` · 输入法 +${status.memory.syncedTermCount}` : ''} · ${status.memory?.correctionCount ?? 0} 纠错`,
                  `${status.memory?.termCount ?? 0} terms${status.memory?.syncedTermCount ? ` · IME +${status.memory.syncedTermCount}` : ''} · ${status.memory?.correctionCount ?? 0} fixes`,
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
                values.imeLexiconSync && button(t('同步输入法词库', 'Sync IME'), () => request({ action: 'sync_ime_lexicon' })),
                ((status.memory?.termCount ?? 0) > 0 || (status.memory?.correctionCount ?? 0) > 0) && button(t('重置记忆', 'Reset memory'), () => request({ action: 'clear_memory' }))),
              status.imeSync?.enabled && status.imeSync?.sources?.length > 0 && h('small', { style: { display: 'block', margin: '4px 0 6px' } },
                t(`已联动：${status.imeSync.sources.join('、')}（共 ${status.imeSync.syncedCount} 词）`,
                  `Synced: ${status.imeSync.sources.join(', ')} (${status.imeSync.syncedCount} terms)`)),
              status.memory?.topTerms?.length > 0
                ? h('div', { className: 've-chips' },
                  ...status.memory.topTerms.map(item => h('span', { key: item.term, className: 've-chip' },
                    item.term,
                    h('small', null, item.pinned ? '★' : `×${item.count}`),
                    h('button', { type: 'button', title: t('删除', 'Remove'), onClick: () => action(() => request({ action: 'remove_term', term: item.term })) }, '×'))))
                : h('small', null, t('随着日常使用，高频专有名词与常用纠错会自动出现在这里。', 'Frequent terms and learned corrections will appear here as you dictate.'))),

            h('section', { className: 've-card' },
              h('div', { className: 've-card-head' },
                h('div', null,
                  h('h2', null, t('强替换规则（必纠错）', 'Deterministic replacements')),
                  h('small', null, t('本地 0ms 必替换并同步注入热词，一次配置永久不再听错（如 OpenLease → OpenLess）。', 'Applies 0ms deterministic text replacement after ASR and boosts the target term.'))),
                h('span', { className: 've-pill' }, t(`${status.memory?.replacements?.length ?? 0} 条规则`, `${status.memory?.replacements?.length ?? 0} rules`))),
              h('div', { className: 've-actions', style: { margin: '8px 0 6px' } },
                h('input', {
                  type: 'text', value: newWrong, style: { flex: 1, minWidth: '120px' },
                  placeholder: t('易错词（如 OpenLease）', 'Misheard (e.g. OpenLease)'),
                  onChange: e => setNewWrong(e.target.value),
                }),
                h('small', null, '→'),
                h('input', {
                  type: 'text', value: newRight, style: { flex: 1, minWidth: '120px' },
                  placeholder: t('正确词（如 OpenLess）', 'Replace with (e.g. OpenLess)'),
                  onChange: e => setNewRight(e.target.value),
                  onKeyDown(e) {
                    if (e.key === 'Enter' && newWrong.trim() && newRight.trim()) {
                      e.preventDefault()
                      action(async () => {
                        await request({ action: 'add_replacement', wrong: newWrong.trim(), right: newRight.trim() })
                        setNewWrong(''); setNewRight('')
                      })
                    }
                  },
                }),
                button(t('添加规则', 'Add rule'), async () => {
                  if (!newWrong.trim() || !newRight.trim()) return
                  await request({ action: 'add_replacement', wrong: newWrong.trim(), right: newRight.trim() })
                  setNewWrong(''); setNewRight('')
                }, { disabled: !newWrong.trim() || !newRight.trim() })),
              status.memory?.replacements?.length > 0
                ? h('div', { className: 've-chips' },
                  ...status.memory.replacements.map(r => h('span', { key: r.id, className: 've-chip' },
                    `${r.wrong} → ${r.right}`,
                    h('button', { type: 'button', title: t('删除', 'Remove'), onClick: () => action(() => request({ action: 'remove_replacement', id: r.id })) }, '×'))))
                : h('small', null, t('尚未配置强替换规则。', 'No deterministic replacements yet.'))),

            h('section', { className: 've-card' },
              h('div', { className: 've-card-head' },
                h('div', null,
                  h('h2', null, t('语音快捷短语（Snippets）', 'Voice snippets')),
                  h('small', null, t('说出触发词时直接 0ms 展开完整内容（如邮箱、地址、常用模板），跳过润色原样上屏。', 'Say a trigger phrase to instantly expand a saved template verbatim.'))),
                h('span', { className: 've-pill' }, t(`${status.memory?.snippets?.length ?? 0} 条短语`, `${status.memory?.snippets?.length ?? 0} snippets`))),
              h('div', { className: 've-actions', style: { margin: '8px 0 6px' } },
                h('input', {
                  type: 'text', value: newTrig, style: { width: '160px' },
                  placeholder: t('触发词（如 插入邮箱）', 'Trigger (e.g. my email)'),
                  onChange: e => setNewTrig(e.target.value),
                }),
                h('input', {
                  type: 'text', value: newBody, style: { flex: 1, minWidth: '180px' },
                  placeholder: t('展开内容（如 hi@example.com）', 'Expanded text…'),
                  onChange: e => setNewBody(e.target.value),
                  onKeyDown(e) {
                    if (e.key === 'Enter' && newTrig.trim() && newBody.trim()) {
                      e.preventDefault()
                      action(async () => {
                        await request({ action: 'add_snippet', trigger: newTrig.trim(), content: newBody.trim() })
                        setNewTrig(''); setNewBody('')
                      })
                    }
                  },
                }),
                button(t('添加短语', 'Add snippet'), async () => {
                  if (!newTrig.trim() || !newBody.trim()) return
                  await request({ action: 'add_snippet', trigger: newTrig.trim(), content: newBody.trim() })
                  setNewTrig(''); setNewBody('')
                }, { disabled: !newTrig.trim() || !newBody.trim() })),
              status.memory?.snippets?.length > 0
                ? h('div', { className: 've-rule-list' },
                  ...status.memory.snippets.map(s => h('div', { key: s.id, className: 've-rule-row' },
                    h('span', { className: 've-rule-trig' }, s.trigger),
                    h('span', { className: 've-rule-body', title: s.content }, s.content),
                    h('button', { type: 'button', className: 've-mini', onClick: () => action(() => request({ action: 'remove_snippet', id: s.id })) }, '×'))))
                : h('small', null, t('尚未添加快捷短语。', 'No voice snippets yet.')))),

          // TAB 4: Voiceprint & Noise Suppression
          h('div', { className: 've-panel', role: 'tabpanel', hidden: tab !== 'voiceprint', 'data-active': tab === 'voiceprint' ? 'true' : undefined },
            h('section', { className: 've-card' },
              h('div', { className: 've-card-head' },
                h('div', null,
                  h('h2', null, t('自适应机主声纹（默认自动采集 · 越用越准）', 'Adaptive owner voiceprint')),
                  h('small', null, t('无需刻意录示范句：日常按 F5 说话会自动采集你的真实声纹（覆盖中英文、音量、耳机与不同环境），满 3 条样本后声纹锁定自动生效并持续学习至 24 条。',
                    'Automatically learns your voice from normal F5 dictation across mics, volumes, and languages (up to 24 diverse samples). Voiceprint lock activates once 3 samples are learned.'))),
                h('span', { className: 've-pill', 'data-warn': !vp?.voiceprintReady },
                  !vp?.voiceprintReady ? t('模型未就绪', 'Models not installed')
                    : sampleCount >= 3 ? t(`持续学习中 · ${sampleCount} / ${maxSamples}`, `Learning · ${sampleCount} / ${maxSamples}`)
                    : t(`自动冷启动 · ${sampleCount} / 3`, `Bootstrapping · ${sampleCount} / 3`))),
              h('div', { className: 've-prog', 'aria-hidden': true },
                h('div', { className: 've-prog-fill', style: { transform: `scaleX(${Math.min(1, sampleCount / (sampleCount < 3 ? 3 : maxSamples))})` } })),

              !enrollOpen
                ? h('div', { className: 've-actions', style: { margin: '10px 0 4px' } },
                  sampleCount >= 3 && !settings.speakerLock && button(t('开启声纹锁定', 'Enable voiceprint lock'), () =>
                    request({ action: 'settings', settings: { speakerLock: true } }), { className: 've-primary' }),
                  h('button', {
                    type: 'button',
                    disabled: !vp?.voiceprintReady,
                    onClick() { setError(''); setEnrollNote(''); setPromptIdx(sampleCount % voicePrompts.length); setEnrollOpen(true) },
                  }, vp?.enrolled ? t('手动朗读补充声纹', 'Manual prompt (optional)') : t('手动朗读快速采集', 'Manual quick-seed')),
                  vp?.enrolled && button(t('清空重学', 'Reset voiceprint'), async () => {
                    await request({ action: 'clear_voiceprint' })
                    setEnrollNote(t('已重置声纹，接下来正常按 F5 说话即可自动重新学习', 'Voiceprint reset — just speak normally with F5 to re-learn'))
                  }))
                : h('div', { className: 've-prompt-box', 'data-rec': enrollPhase === 'recording' ? 'true' : undefined },
                  h('div', { className: 've-row' },
                    h('div', { className: 've-mark' },
                      h('span', { className: 've-dots' }, ...[0, 1, 2].map(i =>
                        h('span', { key: i, className: 've-dot', 'data-done': i < sampleCount ? 'true' : undefined, 'data-cur': i === (promptIdx % 3) ? 'true' : undefined }))),
                      h('small', null, t(`朗读示例 ${(promptIdx % voicePrompts.length) + 1} / ${voicePrompts.length}`,
                        `Prompt ${(promptIdx % voicePrompts.length) + 1} / ${voicePrompts.length}`)),
                      enrollPhase === 'recording' && h('span', { className: 've-pill', 'data-live': 'true' },
                        h('span', { className: 've-eq', 'aria-hidden': true }, h('i'), h('i'), h('i'), h('i'), h('i')),
                        t('正在录音，请自然朗读', 'Recording — read aloud'))),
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
              field('hardwareAec', t('硬件回声消除 (VoiceProcessingIO)', 'Hardware echo cancellation (AEC)'), null, {
                desc: t('关闭可实现 ~40ms 极速冷启动且保持蓝牙耳机高音质；常外放视频说话时再开启。', 'Off gives ~40ms fast cold start and preserves Bluetooth audio quality; enable if speaking over loud speakers.'),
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
              field('autoVoiceprint', t('日常输入自动学习声纹（越用越懂你）', 'Auto-learn voiceprint from daily speech'), null, {
                desc: t('默认从你正常按 F5 的真实说话中持续采集声纹样本（最多 24 条），覆盖不同音量、中英文与耳机。', 'Automatically collects and adapts up to 24 diverse voiceprint samples during normal F5 dictation.'),
              }),
              field('speakerLock', t('机主声纹锁定', 'Owner voiceprint lock'), null, {
                desc: t('满 3 条样本后自动生效：仅保留机主本人的语音，屏蔽同事聊天或背景人声。', 'Activates once 3 samples are learned: keeps only your voice and blocks nearby speakers.'),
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

          h('footer', { className: 've-dim' }, isMac
            ? t('全局快捷键和悬浮条需要 macOS 原生组件与辅助功能权限。', 'Global hotkeys and the floating widget require the macOS native helper.')
            : t('全局快捷键和悬浮条由本机原生组件驱动。', 'Global hotkeys and the floating widget are powered by the local native helper.')))))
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
        name: 'sidebar.panellist', id: panel, order: 12, label: () => t('声落', 'Saylo'),
      }, Icon)))
      ctx.effect(() => {
        const focus = new EventSource(route)
        let disposeMic = null
        function syncComposerMic(active) {
          if (active && !disposeMic) {
            try {
              disposeMic = slots.inject('conversation.input.activity', () => slots.register({
                name: 'conversation.input.activity', priority: -10, inject: () => ({ t }),
              }, ComposerVoiceMic))
            } catch {}
          } else if (!active && disposeMic) {
            const fn = disposeMic
            disposeMic = null
            try { fn() } catch {}
          }
        }
        focus.onmessage = event => open(JSON.parse(event.data))
        focus.addEventListener?.('config', event => {
          try {
            const cfg = JSON.parse(event.data)
            syncComposerMic(Boolean(cfg?.enabled && cfg?.replaceDshStt))
          } catch {}
        })
        return () => { syncComposerMic(false); focus.close() }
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
