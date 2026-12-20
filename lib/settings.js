export const name = 'voice-enhance-settings'

export function defaultSettingsForPlatform(platform = process.platform) {
  const isMac = platform === 'darwin'
  return Object.freeze({
    enabled: true, floatingWidget: true, soundCues: true,
    pttHotkey: isMac ? 'f5' : 'right_option',
    triggerMode: 'toggle',
    holdDirective: true, cancelEmptyDirective: true,
    historyHotkey: isMac ? 'double_f5' : 'double_right_option',
    screenContext: true, dictationPolish: true, polishLevel: 'standard', polishModel: '', customPolishPrompt: '', selectionRewrite: true, adaptiveMemory: true,
    imeLexiconSync: true, imeLexiconPath: '',
    micWarmMode: 'smart', hardwareAec: true, prewarmModels: true, autoSendVoice: true, voiceApproval: true,
    voiceCorrection: true, noiseSuppression: true, autoVoiceprint: true, speakerLock: false, speakerThreshold: '0.45',
    autoStopOnPause: false, pauseStopMs: '1200', sttProvider: 'qwen3-asr-local', replaceDshStt: false,
    qwenAsrModel: isMac ? 'mlx-community/Qwen3-ASR-1.7B-8bit' : 'Qwen/Qwen3-ASR-1.7B', customSttUrl: '', customSttModel: '', customSttApiKey: '',
    checkUpdates: true,
  })
}

export const defaults = defaultSettingsForPlatform(process.platform)

const LEGACY_KEYS = new Set(['inputMode', 'secondaryHotkey', 'secondaryAction'])

const PRESET_PTT_HOTKEYS = new Set(['right_control', 'right_option', 'option+space', 'f5', 'off'])
const PRESET_HISTORY_HOTKEYS = new Set(['double_f5', 'double_right_control', 'double_right_option', 'option+h', 'option+v', 'off'])
const CUSTOM_MODIFIERS = ['Ctrl', 'Alt', 'Shift', 'Super']
const CUSTOM_SINGLE_MODS = new Set([
  'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight',
])
const CUSTOM_SPECIAL_KEYS = new Set([
  'CapsLock', 'Insert', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Pause', 'ScrollLock', 'PrintScreen',
  'Backquote', 'Tab',
])
const CUSTOM_CHORD_KEYS = new Set([
  ...CUSTOM_SPECIAL_KEYS, 'Space', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash',
  'Semicolon', 'Quote', 'Comma', 'Period', 'Slash',
])

function isFunctionKey(code) {
  return /^F(?:[1-9]|1\d|20)$/.test(code)
}
function isAlphaNumKey(code) {
  return /^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code)
}

export function isValidCustomSpec(spec, { allowChord = true } = {}) {
  if (typeof spec !== 'string' || !spec || spec.length > 48) return false
  const parts = spec.split('+')
  if (parts.length === 1) {
    const key = parts[0]
    return CUSTOM_SINGLE_MODS.has(key) || isFunctionKey(key) || CUSTOM_SPECIAL_KEYS.has(key)
  }
  if (!allowChord || parts.length > 4) return false
  const key = parts.at(-1)
  if (!isFunctionKey(key) && !isAlphaNumKey(key) && !CUSTOM_CHORD_KEYS.has(key)) return false
  const mods = parts.slice(0, -1)
  let lastOrder = -1
  for (const mod of mods) {
    const idx = CUSTOM_MODIFIERS.indexOf(mod)
    if (idx < 0 || idx <= lastOrder) return false
    lastOrder = idx
  }
  return true
}

export function isValidPttHotkey(value) {
  if (PRESET_PTT_HOTKEYS.has(value)) return true
  return typeof value === 'string' && value.startsWith('custom:') && isValidCustomSpec(value.slice(7))
}

export function isValidHistoryHotkey(value) {
  if (PRESET_HISTORY_HOTKEYS.has(value)) return true
  if (typeof value !== 'string') return false
  if (value.startsWith('custom:')) return isValidCustomSpec(value.slice(7))
  if (value.startsWith('double:custom:')) return isValidCustomSpec(value.slice(14), { allowChord: false })
  return false
}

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
  if (!isValidPttHotkey(values.pttHotkey)) throw new TypeError('Invalid pttHotkey')
  if (!isValidHistoryHotkey(values.historyHotkey)) throw new TypeError('Invalid historyHotkey')
  if (!['900', '1200', '1600', '2200'].includes(values.pauseStopMs)) throw new TypeError('Invalid pauseStopMs')
  if (!['faithful', 'standard', 'concise'].includes(values.polishLevel)) throw new TypeError('Invalid polishLevel')
  if (values.polishModel.trim() && !/^[^/\s]+\/\S+$/.test(values.polishModel.trim())) {
    throw new TypeError('Invalid polishModel: expected provider/model')
  }
  if (values.customPolishPrompt.length > 300) {
    throw new TypeError('Invalid customPolishPrompt: max 300 characters')
  }
  if (values.imeLexiconPath.length > 260) {
    throw new TypeError('Invalid imeLexiconPath: max 260 characters')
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
