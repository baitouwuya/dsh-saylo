import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('native widget handshakes and applies every warm mode without requesting microphone access', { skip: process.platform !== 'darwin' }, () => {
  const modes = ['always', 'smart', 'off']
  const options = { inputMode: 'dictation', pttHotkey: 'f5', triggerMode: 'toggle', secondaryHotkey: 'option+space', secondaryTriggerMode: 'hold', secondaryAction: 'agent', screenContext: true, soundCues: true, hardwareAec: false, holdDirective: true, cancelEmptyDirective: true, historyHotkey: 'double_f5' }
  const commands = [...modes.map(micWarmMode => ({ type: 'settings', enabled: micWarmMode === 'off', floatingWidget: true, ...options, micWarmMode })), { type: 'approval', approval: {
    id: 'test', title: 'Test · no permission requested', detail: 'NDJSON fixture', options: [{ id: 'deny', label: '拒绝', role: 'deny' }],
  } }, { type: 'auto_release', holdId: 'stale' }, { type: 'approval_feedback', requestId: 'test', message: 'Test' }, { type: 'approval', approval: null }, { type: 'auto_release' }, { type: 'quit' }]
  const path = fileURLToPath(new URL('../bin/dsh-voice-widget-macos', import.meta.url))
  const result = spawnSync(path, { input: commands.map(msg => JSON.stringify(msg)).join('\n') + '\n', encoding: 'utf8', timeout: 5000 })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  const [ready, ...acks] = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(ready.type, 'ready')
  assert.deepEqual(acks, modes.map(micWarmMode => ({ type: 'settings_applied', ...options, micWarmMode,
    ...micWarmMode !== 'off' && { pttHotkey: 'off', secondaryHotkey: 'off', historyHotkey: 'off' } })))
})

test('native PCM pre-roll, release tail and approval isolation without opening the microphone', { skip: process.platform !== 'darwin' }, async t => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-voice-pcm-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const binary = join(dir, 'checks')
  const build = spawnSync('swiftc', ['-warnings-as-errors', 'native/VoiceCapture.swift', 'test/VoicePCMChecks.swift', '-o', binary], { encoding: 'utf8' })
  assert.equal(build.status, 0, build.stderr)
  const checks = spawnSync(binary, { encoding: 'utf8' })
  assert.equal(checks.status, 0, checks.stderr)
})
