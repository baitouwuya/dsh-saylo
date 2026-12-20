#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'

const root = join(import.meta.dirname, '..')
const src = join(root, 'native', 'windows', 'VoiceWinMain.cpp')
const out = join(root, 'bin', 'dsh-voice-widget-win.exe')
const tmp = `${out}.tmp`

mkdirSync(dirname(out), { recursive: true })

const commonFlags = [
  '-O2', '-std=c++20', '-DUNICODE', '-D_UNICODE', '-Wall', '-Wextra', '-Werror',
  src,
  '-lgdiplus', '-lwinmm', '-luser32', '-lgdi32', '-lole32',
  '-Wl,--subsystem,windows',
  '-s',
  '-o', tmp,
]

if (process.platform === 'win32') {
  execFileSync('g++', commonFlags, { stdio: 'inherit' })
} else {
  // Cross-compile zero-dependency Windows x86_64 PE executable via zig c++.
  execFileSync('uvx', ['--from', 'ziglang', 'python', '-m', 'ziglang', 'c++', '-target', 'x86_64-windows-gnu', ...commonFlags], {
    stdio: 'inherit',
  })
}

renameSync(tmp, out)
console.log(`Built ${out}`)
