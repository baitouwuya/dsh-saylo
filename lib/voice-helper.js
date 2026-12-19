import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const name = 'voice-enhance-helper'
export const inject = ['voiceEnhance', 'subprocess']
const binary = fileURLToPath(new URL('../bin/dsh-voice-widget-macos', import.meta.url))

function decodePcm({ pcmBase64, sampleRate }) {
  // 60 seconds of mono PCM16. Buffer.from alone silently ignores malformed base64.
  if (sampleRate === 16000 && typeof pcmBase64 === 'string' && pcmBase64.length <= 2560000) {
    const bytes = Buffer.from(pcmBase64, 'base64')
    if (bytes.length && !(bytes.length % 2) && bytes.toString('base64') === pcmBase64) return bytes
  }
  throw new Error('Invalid 16 kHz PCM16 audio')
}

export function createVoiceHelper(ctx, { helperBin = binary, platform = process.platform,
  spawn = spec => ctx.subprocess.spawn(spec) } = {}) {
  const service = ctx.voiceEnhance
  const warn = detail => ctx.logger.warn(`Voice Enhance widget: ${detail}`)
  let child, retry, failures = 0, settings, disposed = false
  let cuaSettings = ctx.get?.('cuaCopilotSettings')

  function send(message) {
    if (child?.handle.stdin?.writable) child.handle.stdin.write(JSON.stringify(message) + '\n')
  }
  function status(value) { send({ type: 'status', ...value }) }
  function resolveSecondary() {
    const cua = cuaSettings ?? ctx.get?.('cuaCopilotSettings')
    if (cua?.enabled && cua.voiceHotkey && cua.voiceHotkey !== 'off') {
      if (cua.voiceHotkey === settings.pttHotkey) {
        warn(`Desktop Control hotkey (${cua.voiceHotkey}) conflicts with Voice Input hotkey; keeping Voice Input binding`)
        return { secondaryHotkey: 'off', secondaryAction: 'agent', secondaryTriggerMode: undefined }
      }
      return {
        secondaryHotkey: cua.voiceHotkey,
        secondaryAction: 'agent',
        secondaryTriggerMode: cua.voiceTriggerMode || 'hold',
      }
    }
    return {
      secondaryHotkey: settings.secondaryHotkey,
      secondaryAction: settings.secondaryAction,
      secondaryTriggerMode: undefined,
    }
  }
  function configure() {
    const { enabled, floatingWidget, inputMode, pttHotkey, triggerMode, screenContext, micWarmMode, voiceApproval } = settings
    const { secondaryHotkey, secondaryAction, secondaryTriggerMode } = resolveSecondary()
    send({
      type: 'settings', enabled, floatingWidget, inputMode, pttHotkey, triggerMode,
      secondaryHotkey, secondaryAction,
      ...(secondaryTriggerMode ? { secondaryTriggerMode } : {}),
      screenContext, micWarmMode, voiceApproval,
    })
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
    const id = job.id
    job.id = job.submitting = undefined
    service.setHelperState(error ? 'error' : 'idle', id, error)
  }
  async function receive(job, line) {
    if (job !== child) return
    try {
      const msg = JSON.parse(line)
      switch (msg.type) {
        case 'settings_applied': break
        case 'ready':
          ctx.emit('voice-enhance/widget-ready', true)
          if (!msg.accessibility && (settings.pttHotkey !== 'off' || settings.secondaryHotkey !== 'off')) warn('Global PTT may require Accessibility or Input Monitoring access')
          configure()
          status(service.liveStatus())
          approval(service.currentApproval())
          break
        case 'ptt_start':
          if (job.id) throw new Error('Duplicate PTT start')
          job.id = service.beginWidgetCapture(msg.requestId, msg.intent)
          job.holdId = msg.holdId
          job.decisionHold = !!msg.requestId
          job.releasing = false
          break
        case 'ptt_chunk': {
          if (!job.id || job.submitting) return
          const pcm = decodePcm(msg)
          service.pushAudioChunk?.(job.id, pcm, msg.context)
          break
        }
        case 'ptt_audio': {
          if (!job.id || job.submitting) return
          const id = job.id, pcm = decodePcm(msg)
          const tailPcm = msg.tailPcmBase64 ? decodePcm({ pcmBase64: msg.tailPcmBase64, sampleRate: msg.sampleRate }) : undefined
          job.submitting = id
          try { await service.submitAudioBuffer(id, pcm, 'pcm', msg.context, (text, pid) => paste(job, id, text, pid), tailPcm) }
          catch (error) { if (job.id === id) throw error }
          finally {
            if (job.id === id) job.id = undefined
            if (job.submitting === id) job.submitting = undefined
          }
          break
        }
        case 'paste_result': {
          const pending = job.paste
          if (!pending || msg.id !== pending.id) return
          job.paste = undefined
          if (msg.ok) pending.resolve()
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
      if (job !== child) return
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
    if (platform !== 'darwin') return warn('Native widget requires macOS')
    if (!existsSync(helperBin)) return warn(`Missing ${helperBin}; run npm run build:native`)
    let handle
    try {
      handle = spawn({ argv: [helperBin], cwd: dirname(helperBin), graceMs: 500,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' } })
    } catch (error) { return restart(error.message) }
    const job = child = { handle, started: Date.now() }
    function exited(reason) {
      clearTimeout(job.kill)
      if (job !== child) return
      child = undefined
      ctx.emit('voice-enhance/widget-ready', false)
      discard(job)
      if (Date.now() - job.started >= 30000) failures = 0
      restart(reason)
    }
    handle.done.then(outcome => exited(`Unexpected exit ${outcome.signal ?? outcome.exitCode}`), error => exited(error.message))
    if (!handle.stdin || !handle.stdout) { handle.terminate(); return }
    const lines = createInterface({ input: handle.stdout, crlfDelay: Infinity })
    lines.on('line', line => { void receive(job, line) })
    function broken(error) {
      if (child !== job) return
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
    send({ type: 'quit' })
    child = undefined
    ctx.emit('voice-enhance/widget-ready', false)
    discard(job)
    job.handle.stdin?.end()
    // The DSH managed range escalates SIGTERM after its own grace period.
    job.kill = setTimeout(() => job.handle.terminate(), 500)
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
    child.id = child.submitting = undefined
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
  ctx.on('voice-enhance/status', status)
  ctx.on('voice-enhance/stop', stop)
  ctx.on('voice-enhance/settings', update)
  ctx.on('cua-copilot/settings', next => {
    cuaSettings = next
    if (!disposed && child && settings) configure()
  })
  update(service.settings())
  return () => {
    disposed = true
    process.off('exit', exit)
    shutdown()
  }
}

export function apply(ctx) {
  ctx.effect(() => createVoiceHelper(ctx))
}
