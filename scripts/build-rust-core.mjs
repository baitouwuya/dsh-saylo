import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { audioCoreBinary } from '../lib/audio-core.js'

const output = audioCoreBinary()
if (!output) throw new Error(`Unsupported audio core platform: ${process.platform}`)
const cwd = join(import.meta.dirname, '..', 'native', 'voice-audio-core')
const binary = process.platform === 'win32' ? 'dsh-voice-audio.exe' : 'dsh-voice-audio'
const env = { ...process.env }
// Cargo's encoded form also preserves spaces in Windows home directories.
const flags = env.CARGO_ENCODED_RUSTFLAGS ?? env.RUSTFLAGS?.trim().split(/\s+/).join('\x1f')
env.CARGO_ENCODED_RUSTFLAGS = [flags, `--remap-path-prefix=${homedir()}=~`].filter(Boolean).join('\x1f')
execFileSync('cargo', ['build', '--release', '--locked', '--target-dir', 'target'], {
  cwd, stdio: 'inherit', env,
})
mkdirSync(dirname(output), { recursive: true })
copyFileSync(join(cwd, 'target', 'release', binary), output)
console.log(`Built ${output}`)
