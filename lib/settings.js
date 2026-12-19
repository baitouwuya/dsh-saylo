export const name = 'voice-enhance-settings'
export const defaults = Object.freeze({
  enabled: true, floatingWidget: true, soundCues: true, inputMode: 'smart', pttHotkey: 'right_option', triggerMode: 'hold',
  secondaryHotkey: 'option+space', secondaryAction: 'agent',
  screenContext: true, dictationPolish: true, polishLevel: 'standard', polishModel: '', customPolishPrompt: '', selectionRewrite: true, adaptiveMemory: true,
  micWarmMode: 'smart', hardwareAec: false, prewarmModels: true, autoSendVoice: true, voiceApproval: true,
  voiceCorrection: true, noiseSuppression: true, speakerLock: false, speakerThreshold: '0.45',
  autoStopOnPause: false, pauseStopMs: '1200', sttProvider: 'auto', replaceDshStt: false,
  qwenAsrModel: 'mlx-community/Qwen3-ASR-1.7B-8bit', customSttUrl: '', customSttModel: '', customSttApiKey: '',
})

export function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Expected settings object')
  const values = { ...defaults, ...input }
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(defaults, key) || typeof value !== typeof defaults[key]) throw new TypeError(`Invalid setting: ${key}`)
  }
  if (!['smart', 'always', 'off'].includes(values.micWarmMode)) throw new TypeError('Invalid micWarmMode')
  if (!['smart', 'dictation', 'agent'].includes(values.inputMode)) throw new TypeError('Invalid inputMode')
  if (!['hold', 'toggle', 'hybrid'].includes(values.triggerMode)) throw new TypeError('Invalid triggerMode')
  if (!['dictation', 'agent'].includes(values.secondaryAction)) throw new TypeError('Invalid secondaryAction')
  for (const key of ['pttHotkey', 'secondaryHotkey']) {
    if (!['right_option', 'option+space', 'f5', 'off'].includes(values[key])) throw new TypeError(`Invalid ${key}`)
  }
  if (values.pttHotkey !== 'off' && values.pttHotkey === values.secondaryHotkey) {
    throw new TypeError('secondaryHotkey must differ from pttHotkey')
  }
  if (!['900', '1200', '1600', '2200'].includes(values.pauseStopMs)) throw new TypeError('Invalid pauseStopMs')
  if (!['faithful', 'standard', 'concise'].includes(values.polishLevel)) throw new TypeError('Invalid polishLevel')
  if (values.polishModel.trim() && !/^[^/\s]+\/\S+$/.test(values.polishModel.trim())) {
    throw new TypeError('Invalid polishModel: expected provider/model')
  }
  if (values.customPolishPrompt.length > 300) {
    throw new TypeError('Invalid customPolishPrompt: max 300 characters')
  }
  if (!['0.35', '0.45', '0.55', '0.65'].includes(values.speakerThreshold)) throw new TypeError('Invalid speakerThreshold')
  if (!['auto', 'qwen3-asr-local', 'custom-openai-stt', 'deepseek-asr', 'sensevoice-local'].includes(values.sttProvider)) {
    throw new TypeError('Invalid sttProvider: expected auto, qwen3-asr-local, custom-openai-stt, deepseek-asr or sensevoice-local')
  }
  if (!values.qwenAsrModel.trim()) throw new TypeError('Invalid qwenAsrModel')
  if (values.customSttUrl.trim()) {
    let parsed
    try { parsed = new URL(values.customSttUrl.trim()) } catch {}
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
      throw new TypeError('Invalid customSttUrl: expected http:// or https:// URL')
    }
  }
  return Object.freeze(values)
}

// Only this row reloads on edits. The coordinator keeps its pin.
export function apply(ctx, config) {
  ctx.provide('voiceEnhanceSettings', validateSettings(config))
}

export async function saveSettings(ctx, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('Expected settings object')
  const entry = ctx.configEditor.entries().find(row => row.options.id === name)
  if (!entry) throw new Error('Voice Enhance settings row unavailable')
  await ctx.configEditor.edit(entry, current => validateSettings({ ...current, ...patch }))
}
