export const name = 'voice-enhance-settings'
export const defaults = Object.freeze({
  enabled: true, floatingWidget: true, pttHotkey: 'right_option', micWarmMode: 'smart', autoSendVoice: true, voiceApproval: true,
  voiceCorrection: true, sttProvider: 'auto',
  qwenAsrModel: 'mlx-community/Qwen3-ASR-1.7B-8bit', customSttUrl: '', customSttModel: '', customSttApiKey: '',
})

export function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Expected settings object')
  const values = { ...defaults, ...input }
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(defaults, key) || typeof value !== typeof defaults[key]) throw new TypeError(`Invalid setting: ${key}`)
  }
  if (!['smart', 'always', 'off'].includes(values.micWarmMode)) throw new TypeError('Invalid micWarmMode')
  if (!['right_option', 'option+space', 'f5', 'off'].includes(values.pttHotkey)) throw new TypeError('Invalid pttHotkey')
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
