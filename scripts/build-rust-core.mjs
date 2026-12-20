import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { audioCoreBinary } from '../lib/audio-core.js'

const args = process.argv.slice(2)
const targetIdx = args.indexOf('--target')
const target = targetIdx >= 0 ? args[targetIdx + 1] : undefined
const targetPlatform = target
  ? (target.includes('linux') ? 'linux' : target.includes('windows') ? 'win32' : target.includes('darwin') ? 'darwin' : process.platform)
  : process.platform
const output = audioCoreBinary(targetPlatform)
if (!output) throw new Error(`Unsupported audio core platform: ${targetPlatform}`)
const expectedArch = { darwin: 'arm64', linux: 'x64', win32: 'x64' }
const targetArch = target
  ? (target.startsWith('aarch64') ? 'arm64' : target.startsWith('x86_64') ? 'x64' : undefined)
  : process.arch
if (targetArch && expectedArch[targetPlatform] && targetArch !== expectedArch[targetPlatform] && !args.includes('--allow-arch-mismatch')) {
  throw new Error(`Refusing to overwrite ${output} (${expectedArch[targetPlatform]}) with ${targetArch} build (pass --allow-arch-mismatch to override)`)
}
const cwd = join(import.meta.dirname, '..', 'native', 'voice-audio-core')
const binary = targetPlatform === 'win32' ? 'dsh-voice-audio.exe' : 'dsh-voice-audio'
const env = { ...process.env }
// Cargo's encoded form also preserves spaces in Windows home directories.
const flags = env.CARGO_ENCODED_RUSTFLAGS ?? env.RUSTFLAGS?.trim().split(/\s+/).join('\x1f')
env.CARGO_ENCODED_RUSTFLAGS = [flags, `--remap-path-prefix=${homedir()}=~`].filter(Boolean).join('\x1f')
const cargoArgs = ['build', '--release', '--locked', '--target-dir', 'target']
if (target) cargoArgs.push('--target', target)
execFileSync('cargo', cargoArgs, {
  cwd, stdio: 'inherit', env,
})
mkdirSync(dirname(output), { recursive: true })
// Atomic replace creates a fresh APFS inode so Apple Silicon macOS never CS_KILLs a running binary's vnode.
const built = target ? join(cwd, 'target', target, 'release', binary) : join(cwd, 'target', 'release', binary)
const staged = `${output}.tmp`
copyFileSync(built, staged)
renameSync(staged, output)
console.log(`Built ${output}`)
