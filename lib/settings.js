export const name = 'voice-enhance-settings'

export function defaultSettingsForPlatform(platform = process.platform) {
  const isMac = platform === 'darwin'
  return Object.freeze({
    enabled: true, floatingWidget: true, soundCues: true,
    pttHotkey: isMac ? 'f5' : 'right_control',
    triggerMode: 'toggle',
    holdDirective: true, cancelEmptyDirective: true,
    historyHotkey: isMac ? 'double_f5' : 'double_right_control',
    screenContext: true, dictationPolish: true, polishLevel: 'standard', polishModel: '', customPolishPrompt: '', selectionRewrite: true, adaptiveMemory: true,
    micWarmMode: 'smart', hardwareAec: true, prewarmModels: true, autoSendVoice: true, voiceApproval: true,
    voiceCorrection: true, noiseSuppression: true, autoVoiceprint: true, speakerLock: false, speakerThreshold: '0.45',
    autoStopOnPause: false, pauseStopMs: '1200', sttProvider: 'auto', replaceDshStt: false,
    qwenAsrModel: 'mlx-community/Qwen3-ASR-1.7B-8bit', customSttUrl: '', customSttModel: '', customSttApiKey: '',
  })
}

export const defaults = defaultSettingsForPlatform(process.platform)

const LEGACY_KEYS = new Set(['inputMode', 'secondaryHotkey', 'secondaryAction'])

export function validateSettings(input, platform = process.platform) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Expected settings object')
  const base = platform === process.platform ? defaults : defaultSettingsForPlatform(platform)
  const cleaned = {}
  for (const [key, value] of Object.entries(input)) {
    if (!LEGACY_KEYS.has(key)) cleaned[key] = value
  }
  const values = { ...base, ...cleaned }
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(base, key) || typeof value !== typeof base[key]) throw new TypeError(`Invalid setting: ${key}`)
  }
  if (!['smart', 'always', 'off'].includes(values.micWarmMode)) throw new TypeError('Invalid micWarmMode')
  if (!['hold', 'toggle', 'hybrid'].includes(values.triggerMode)) throw new TypeError('Invalid triggerMode')
  if (!['right_control', 'right_option', 'option+space', 'f5', 'off'].includes(values.pttHotkey)) throw new TypeError('Invalid pttHotkey')
  if (!['double_f5', 'double_right_control', 'double_right_option', 'option+h', 'option+v', 'off'].includes(values.historyHotkey)) throw new TypeError('Invalid historyHotkey')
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
