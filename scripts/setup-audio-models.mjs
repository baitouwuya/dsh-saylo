#!/usr/bin/env node
import { createWriteStream, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(__dirname, '..')
const inNodeModules = pkgRoot.split(/[\\/]/).includes('node_modules')
const MODELS_DIR = resolve(
  process.env.VOICE_ENHANCE_MODELS_DIR
    || (inNodeModules ? join(homedir(), '.dsh', 'voice-enhance', 'models') : join(pkgRoot, '.models')),
)

const MODELS = [
  {
    name: 'gtcrn_simple.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/gtcrn_simple.onnx',
  },
  {
    name: 'silero_vad.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
  },
  {
    name: 'campplus_zh_en.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx',
  },
]

mkdirSync(MODELS_DIR, { recursive: true })

for (const model of MODELS) {
  const target = join(MODELS_DIR, model.name)
  if (existsSync(target)) {
    console.log(`[audio-models] already present: ${model.name}`)
    continue
  }
  console.log(`[audio-models] downloading ${model.name}...`)
  const res = await fetch(model.url, { redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`Failed to download ${model.name}: HTTP ${res.status}`)
  const tmp = `${target}.tmp`
  try {
    await finished(Readable.fromWeb(res.body).pipe(createWriteStream(tmp)))
    const { renameSync } = await import('node:fs')
    renameSync(tmp, target)
    console.log(`[audio-models] saved ${model.name}`)
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}
