#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'

const root = join(import.meta.dirname, '..')
const src = join(root, 'native', 'linux', 'VoiceLinuxMain.cpp')
const out = join(root, 'bin', 'dsh-voice-widget-linux')
const tmp = `${out}.tmp`

if (process.platform !== 'linux') {
  throw new Error(`build-native-linux must run on Linux (got ${process.platform})`)
}

const pkgFlags = execFileSync(
  'pkg-config',
  ['--cflags', '--libs', 'Qt6Widgets', 'Qt6Gui', 'Qt6Core', 'Qt6Network', 'Qt6DBus', 'libpulse-simple'],
  { encoding: 'utf8' },
).trim().split(/\s+/).filter(Boolean)

mkdirSync(dirname(out), { recursive: true })
execFileSync('g++', [
  '-O2',
  '-std=c++20',
  '-fPIC',
  '-Wall',
  '-Wextra',
  '-Werror',
  src,
  ...pkgFlags,
  '-lLayerShellQtInterface',
  '-o',
  tmp,
], { stdio: 'inherit' })
renameSync(tmp, out)
console.log(`Built ${out}`)
