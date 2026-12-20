import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const name = 'voice-enhance-helper'
export const inject = ['voiceEnhance', 'subprocess']
export function widgetBinary(platform = process.platform) {
  const suffix = { darwin: 'macos', linux: 'linux', win32: 'win.exe' }[platform]
  return suffix && fileURLToPath(new URL(`../bin/dsh-voice-widget-${suffix}`, import.meta.url))
}

function decodePcm({ pcmBase64, sampleRate }) {
  // Up to 120 seconds of mono PCM16. Buffer.from alone silently ignores malformed base64.
  if (sampleRate === 16000 && typeof pcmBase64 === 'string' && pcmBase64.length <= 5200000) {
    const bytes = Buffer.from(pcmBase64, 'base64')
    if (bytes.length && !(bytes.length % 2) && bytes.toString('base64') === pcmBase64) return bytes
  }
  throw new Error('Invalid 16 kHz PCM16 audio')
}

export function createVoiceHelper(ctx, { helperBin, platform = process.platform,
  spawn = spec => ctx.subprocess.spawn(spec) } = {}) {
  const service = ctx.voiceEnhance
  const warn = detail => ctx.logger.warn(`Voice Enhance widget: ${detail}`)
  let child, retry, failures = 0, settings, disposed = false

  function send(message) {
    if (!child?.retiring && child?.handle.stdin?.writable) child.handle.stdin.write(JSON.stringify(message) + '\n')
  }
  const terminalStates = new Set(['idle', 'pasted', 'copied', 'error'])
  function status(value) {
    send({ type: 'status', ...value })
    if (child?.id) child.terminalSent = terminalStates.has(value.state)
  }
  function complete(job) {
    if (!job.terminalSent) {
      const value = service.liveStatus()
      status(terminalStates.has(value.state) ? value : { state: 'idle' })
    }
    job.id = job.submitting = job.holdId = undefined
  }
  function resolveSecondary() {
    const ext = service.registeredHotkeys?.()?.find(h => h?.hotkey && h.hotkey !== 'off')
    if (ext) {
      if (ext.hotkey === settings.pttHotkey) {
        warn(`External hotkey "${ext.label || ext.id}" (${ext.hotkey}) conflicts with primary hotkey; keeping primary binding`)
        return { secondaryHotkey: 'off', secondaryAction: ext.action || 'agent', secondaryTriggerMode: undefined }
      }
      return {
        secondaryHotkey: ext.hotkey,
        secondaryAction: ext.action || 'agent',
        secondaryTriggerMode: ext.triggerMode || 'hold',
      }
    }
    return {
      secondaryHotkey: 'off',
      secondaryAction: 'agent',
      secondaryTriggerMode: undefined,
    }
  }
  function configure() {
    const { enabled, floatingWidget, soundCues, hardwareAec, holdDirective, cancelEmptyDirective, historyHotkey, pttHotkey, triggerMode, screenContext, micWarmMode, voiceApproval } = settings
    const { secondaryHotkey, secondaryAction, secondaryTriggerMode } = resolveSecondary()
    send({
      type: 'settings', enabled, floatingWidget, soundCues, hardwareAec, holdDirective, cancelEmptyDirective, historyHotkey,
      inputMode: 'dictation', pttHotkey, triggerMode,
      secondaryHotkey, secondaryAction,
      ...(secondaryTriggerMode ? { secondaryTriggerMode } : {}),
      screenContext, micWarmMode, voiceApproval,
    })
  }
  function sendHistory(items) {
    if (Array.isArray(items)) send({ type: 'history_items', items: items.slice(0, 12) })
  }
  function paste(job, id, text, targetPid) {
    if (job !== child || job.id !== id || !job.handle.stdin.writable) throw new Error('Paste helper unavailable')
    const pending = job.paste = { id, ...Promise.withResolvers() }
    send({ type: 'paste_text', id, text, targetPid })
    return pending.promise
  }
  function cancelPaste(job) {
    job.paste?.reject(new Error('Paste cancelled'))
    job.paste = undefined
  }
  function discard(job, error) {
    cancelPaste(job)
    if (!job.id) return
    job.terminalSent = false
    service.setHelperState(error ? 'error' : 'idle', job.id, error)
    if (!error) complete(job)
    else job.id = job.submitting = job.holdId = undefined
  }
  async function receive(job, line) {
    if (job !== child || job.retiring) return
    try {
      const msg = JSON.parse(line)
      if (msg.holdId !== undefined && msg.holdId !== job.holdId && msg.type !== 'ptt_start' && msg.type.startsWith('ptt_')) return
      switch (msg.type) {
        case 'settings_applied': break
        case 'ready':
          ctx.emit('voice-enhance/widget-ready', true)
          if (!msg.accessibility && (settings.pttHotkey !== 'off' || settings.historyHotkey !== 'off')) warn('Global PTT may require Accessibility or Input Monitoring access')
          configure()
          status(service.liveStatus())
          approval(service.currentApproval())
          sendHistory(service.historyItems?.())
          break
        case 'ptt_start':
          if (job.id) return warn('Duplicate PTT start')
          job.id = service.beginWidgetCapture(msg.requestId, msg.intent, msg.context)
          job.holdId = msg.holdId
          job.decisionHold = !!msg.requestId
          job.releasing = false
          job.terminalSent = false
          break
        case 'ptt_chunk': {
          if (!job.id || job.submitting) return
          const pcm = decodePcm(msg)
          service.pushAudioChunk?.(job.id, pcm, msg.context)
          break
        }
        case 'ptt_directive_start':
          break
        case 'ptt_directive_audio': {
          if (!job.id || job.submitting) return
          const pcm = decodePcm(msg)
          service.submitDirectiveAudio?.(job.id, pcm)
          break
        }
        case 'ptt_audio': {
          if (!job.id || job.submitting) return
          const id = job.id, pcm = decodePcm(msg)
          const tailPcm = msg.tailPcmBase64 ? decodePcm({ pcmBase64: msg.tailPcmBase64, sampleRate: msg.sampleRate }) : undefined
          job.submitting = id
          job.terminalSent = false
          try {
            const args = [id, pcm, 'pcm', msg.context, (text, pid) => paste(job, id, text, pid), tailPcm]
            if (msg.selectionDirect === true) args.push({ selectionDirect: true })
            await service.submitAudioBuffer(...args)
            if (job.id === id) complete(job)
          } catch (error) { if (job.id === id) throw error }
          break
        }
        case 'paste_result': {
          const pending = job.paste
          if (!pending || msg.id !== pending.id) return
          job.paste = undefined
          if (msg.ok) pending.resolve({ mode: msg.mode ?? 'pasted' })
          else pending.reject(new Error(msg.error))
          break
        }
        case 'approval_action': await service.answerApproval(msg.requestId, msg.optionId); break
        case 'ptt_cancel': discard(job); break
        case 'stop': await service.triggerStop(); break
        case 'focus_session':
          await service.focusSession()
          if (job === child) status(service.liveStatus())
          break
        case 'error': throw new Error(`${msg.code}: ${msg.message}`)
        default: throw new Error('Unknown widget event')
      }
    } catch (error) {
      if (job !== child || job.retiring) return
      // JSON parse errors can contain fragments of the audio payload.
      const message = error instanceof SyntaxError ? 'Malformed widget JSON' : error.message
      warn(message)
      send({ type: 'stop' })
      discard(job, message)
      status({ state: 'error', error: message })
    }
  }

  function restart(reason) {
    const delay = Math.min(30000, 500 * 2 ** failures++)
    warn(`${reason}; restarting in ${delay} ms`)
    retry = setTimeout(() => { retry = undefined; start() }, delay)
  }
  function start() {
    const bin = helperBin ?? widgetBinary(platform)
    if (!widgetBinary(platform)) return warn(`Native widget requires macOS, Linux or Windows (got ${platform})`)
    const buildCmd = platform === 'linux' ? 'npm run build:native:linux' : platform === 'win32' ? 'npm run build:native:win' : 'npm run build:native'
    if (!existsSync(bin)) return warn(`Missing ${bin}; run ${buildCmd}`)
    let handle
    try {
      handle = spawn({ argv: [bin], cwd: dirname(bin), graceMs: 500,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' } })
    } catch (error) { return restart(error.message) }
    const job = child = { handle, started: Date.now() }
    function exited(reason) {
      clearTimeout(job.kill)
      if (job !== child) return
      child = undefined
      ctx.emit('voice-enhance/widget-ready', false)
      discard(job)
      if (job.retiring) {
        if (!disposed && settings.enabled && settings.floatingWidget) start()
        return
      }
      if (Date.now() - job.started >= 30000) failures = 0
      restart(reason)
    }
    job.done = handle.done.then(outcome => exited(`Unexpected exit ${outcome.signal ?? outcome.exitCode}`), error => exited(error.message))
    if (!handle.stdin || !handle.stdout) { handle.terminate(); return }
    const lines = createInterface({ input: handle.stdout, crlfDelay: Infinity })
    lines.on('line', line => { void receive(job, line) })
    function broken(error) {
      if (child !== job || job.retiring) return
      warn(error.message)
      handle.terminate()
    }
    lines.on('error', broken)
    handle.stdin.on('error', broken)
  }
  function shutdown() {
    clearTimeout(retry)
    retry = undefined
    failures = 0
    if (!child) return
    const job = child
    if (job.retiring) return job.done
    send({ type: 'quit' })
    job.retiring = true
    discard(job)
    job.handle.stdin?.end()
    // The DSH managed range escalates SIGTERM after its own grace period.
    job.kill = setTimeout(() => job.handle.terminate(), 500)
    return job.done
  }
  function update(next) {
    if (disposed) return
    settings = next
    if (!next.enabled || !next.floatingWidget) return shutdown()
    if (child) configure()
    else if (!retry) start()
  }
  function stop() {
    if (!child) return
    cancelPaste(child)
    if (child.id) complete(child)
    send({ type: 'stop' })
  }
  function exit() { child?.handle.terminate() }
  process.once('exit', exit)
  function approval(value) { send({ type: 'approval', approval: value }) }
  ctx.on('voice-enhance/approval', approval)
  ctx.on('voice-enhance/approval-feedback', value => send({ type: 'approval_feedback', ...value }))
  ctx.on('voice-enhance/auto-release', ({ captureId }) => {
    if (!child?.id || child.id !== captureId || child.submitting || child.releasing || child.decisionHold) return
    child.releasing = true
    send({ type: 'auto_release', holdId: child.holdId })
  })
  ctx.on('voice-enhance/partial', ({ captureId, text }) => {
    if (child?.id === captureId && typeof text === 'string' && text) send({ type: 'partial_transcript', text })
  })
  ctx.on('voice-enhance/directive', ({ captureId, text, cancelled }) => {
    if (child?.id === captureId && typeof text === 'string') {
      if (cancelled) complete(child)
      send({ type: 'directive_ready', text, ...(cancelled ? { cancelled: true } : {}) })
    }
  })
  ctx.on('voice-enhance/island-result', ({ captureId, status, title, text, streaming }) => {
    if (status === 'cancelled' || status === 'error' || (typeof text === 'string' && text.trim())) {
      send({ type: 'island_result', captureId, status, title: title || '', text, streaming })
    }
  })
  ctx.on('voice-enhance/history', sendHistory)
  ctx.on('voice-enhance/status', status)
  ctx.on('voice-enhance/stop', stop)
  ctx.on('voice-enhance/settings', update)
  ctx.on('voice-enhance/hotkeys', () => {
    if (!disposed && child && settings) configure()
  })
  update(service.settings())
  return () => {
    disposed = true
    process.off('exit', exit)
    return shutdown()
  }
}

export function apply(ctx) {
  ctx.effect(() => createVoiceHelper(ctx))
}
