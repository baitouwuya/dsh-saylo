import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { defaults, validateSettings } from '../lib/settings.js'
import { createSttProviders, QWEN_PROVIDER_ID, CUSTOM_PROVIDER_ID } from '../lib/stt-providers.js'
import { createVoice } from '../lib/voice.js'
import { controlRoute } from '../lib/http.js'

function mockWave(bytes = 6400) {
  const header = Buffer.alloc(44)
  header.write('RIFF'); header.writeUInt32LE(bytes + 36, 4)
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28)
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(bytes, 40)
  return Buffer.concat([header, Buffer.alloc(bytes)])
}

function makeFakeWorker(handler) {
  const sent = []
  const spawnImpl = (_cmd, _args, _opts) => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => { child.killed = true; child.emit('exit', 0, null) }
    queueMicrotask(() => child.stdout.write('{"type":"ready","pid":999}\n'))
    let buf = ''
    child.stdin.on('data', chunk => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, idx))
        buf = buf.slice(idx + 1)
        sent.push(msg)
        if (msg.cmd === 'quit') {
          child.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + '\n')
          child.emit('exit', 0, null)
          continue
        }
        const reply = handler(msg)
        child.stdout.write(JSON.stringify({ id: msg.id, ok: true, ...reply }) + '\n')
      }
    })
    return child
  }
  return { sent, spawnImpl }
}

test('settings validate noiseSuppression, speakerLock and speakerThreshold', () => {
  const valid = validateSettings({ noiseSuppression: false, speakerLock: true, speakerThreshold: '0.55' })
  assert.equal(valid.noiseSuppression, false)
  assert.equal(valid.speakerLock, true)
  assert.equal(valid.speakerThreshold, '0.55')
  for (const bad of [{ noiseSuppression: 'yes' }, { speakerLock: 1 }, { speakerThreshold: '0.99' }, { speakerThreshold: 0.45 }]) {
    assert.throws(() => validateSettings(bad), TypeError)
  }
})

test('sttProviders exposes voiceprint status, enroll/clear and forwards audio filter flags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-voice-filter-'))
  try {
    const modelsDir = join(dir, 'models')
    const vpPath = join(dir, 'voiceprint.json')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(modelsDir)
    writeFileSync(join(modelsDir, 'gtcrn_simple.onnx'), 'x')
    writeFileSync(join(modelsDir, 'silero_vad.onnx'), 'x')
    writeFileSync(join(modelsDir, 'campplus_zh_en.onnx'), 'x')

    const { sent, spawnImpl } = makeFakeWorker(msg => {
      if (msg.cmd === 'enroll_voiceprint') {
        writeFileSync(vpPath, JSON.stringify({ samples: [{ id: '1' }], centroid: [1, 0], updatedAt: 1234 }))
        return { enrolled: true, sampleCount: 1, durationSec: 2.5, updatedAt: 1234 }
      }
      if (msg.cmd === 'clear_voiceprint') {
        rmSync(vpPath, { force: true })
        return { enrolled: false, sampleCount: 0, updatedAt: null }
      }
      if (msg.cmd === 'preprocess_audio') {
        return { wavBase64: mockWave(3200).toString('base64'), filtered: null, speakerScore: 0.78, speechSeconds: 1.2 }
      }
      if (msg.cmd === 'stream_start') return { streamId: msg.streamId }
      if (msg.cmd === 'stream_finish') return { text: '你好世界', speakerScore: 0.81, filtered: null }
      return {}
    })

    const stt = createSttProviders({}, () => ({
      ...defaults,
      sttProvider: QWEN_PROVIDER_ID,
      noiseSuppression: true,
      speakerLock: true,
      speakerThreshold: '0.55',
    }), {
      pythonPath: process.execPath,
      workerPath: import.meta.filename,
      modelsDir,
      voiceprintPath: vpPath,
      spawnImpl,
      idleUnloadMs: 0,
    })

    assert.equal(stt.audioFilterReady(), true)
    assert.deepEqual(stt.voiceprintStatus(), {
      denoiserReady: true,
      vadReady: true,
      speakerReady: true,
      noiseFilterReady: true,
      voiceprintReady: true,
      enrolled: false,
      sampleCount: 0,
      updatedAt: null,
    })

    const enrolled = await stt.enrollVoiceprint(mockWave())
    assert.equal(enrolled.enrolled, true)
    assert.equal(enrolled.sampleCount, 1)
    assert.equal(enrolled.durationSec, 2.5)
    assert.equal(stt.voiceprintStatus().enrolled, true)

    const pre = await stt.preprocessAudio(mockWave())
    assert.equal(pre.filtered, null)
    assert.equal(pre.speakerScore, 0.78)
    assert.ok(Buffer.isBuffer(pre.wavBytes))
    const preCmd = sent.find(m => m.cmd === 'preprocess_audio')
    assert.equal(preCmd.noiseSuppression, true)
    assert.equal(preCmd.speakerLock, true)
    assert.equal(preCmd.speakerThreshold, 0.55)

    const stream = stt.openStream(QWEN_PROVIDER_ID, { context: '' })
    const fin = await stream.finish(Buffer.alloc(1600))
    assert.equal(fin.text, '你好世界')
    assert.equal(fin.speakerScore, 0.81)
    const startCmd = sent.find(m => m.cmd === 'stream_start')
    assert.equal(startCmd.speakerLock, true)
    assert.equal(startCmd.speakerThreshold, 0.55)

    const cleared = await stt.clearVoiceprint()
    assert.equal(cleared.enrolled, false)
    assert.equal(cleared.sampleCount, 0)
    await stt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createVoice blocks non_owner and no_speech utterances without pasting, polishing or calling chat', async () => {
  const pasted = [], llmCalls = [], sentPrompts = []
  let mode = 'non_owner'
  const fakeStt = {
    has: id => id === QWEN_PROVIDER_ID || id === CUSTOM_PROVIDER_ID,
    readiness: id => ({ phase: 'ready', ready: true, providerId: id }),
    audioFilterReady: () => true,
    async preprocessAudio() {
      if (mode === 'non_owner') return { wavBytes: null, filtered: 'non_owner', speakerScore: 0.18 }
      if (mode === 'no_speech') return { wavBytes: null, filtered: 'no_speech', speakerScore: null }
      return { wavBytes: mockWave(3200), filtered: null, speakerScore: 0.74 }
    },
    async transcribe() {
      return { text: '机主已验证', speakerScore: 0.74, filtered: null }
    },
  }
  const ctx = {
    on() {},
    emit() {},
    speechController: { catalog: () => ({ providers: [], maxDurationSeconds: 60, maxAudioBytes: 4e6 }) },
    llm: { async prepareCall() { llmCalls.push(1); throw new Error('should not call llm') } },
  }
  const sessions = {
    current: () => ({ id: 's1', status: 'idle' }),
    target: () => ({ id: 's1', status: 'idle' }),
    send: async (_a, text) => sentPrompts.push(text),
    stop: () => {},
  }
  const voice = createVoice(ctx, sessions, () => ({
    ...defaults,
    inputMode: 'dictation',
    sttProvider: CUSTOM_PROVIDER_ID,
    noiseSuppression: true,
    speakerLock: true,
    dictationPolish: false,
  }), null, null, fakeStt)

  // 1. Non-owner filtered out before STT
  const id1 = voice.begin(undefined, 'dictation')
  await voice.submitAudioBuffer(id1, mockWave(6400), 'wav', { appName: 'Notes', pid: 10 }, text => pasted.push(text))
  assert.deepEqual(pasted, [])
  assert.deepEqual(llmCalls, [])
  assert.deepEqual(sentPrompts, [])
  assert.equal(voice.liveStatus().lastFiltered, 'non_owner')
  assert.equal(voice.liveStatus().lastSpeakerScore, 0.18)

  // 2. Pure noise filtered out before STT
  mode = 'no_speech'
  const id2 = voice.begin(undefined, 'dictation')
  await voice.submitAudioBuffer(id2, mockWave(6400), 'wav', { appName: 'Notes', pid: 10 }, text => pasted.push(text))
  assert.deepEqual(pasted, [])
  assert.equal(voice.liveStatus().lastFiltered, 'no_speech')

  // 3. Verified owner passes and pastes cleanly
  mode = 'owner'
  const id3 = voice.begin(undefined, 'dictation')
  await voice.submitAudioBuffer(id3, mockWave(6400), 'wav', { appName: 'Notes', pid: 10 }, text => pasted.push(text))
  assert.deepEqual(pasted, ['机主已验证'])
  assert.equal(voice.liveStatus().lastFiltered, undefined)
  assert.equal(voice.liveStatus().lastSpeakerScore, 0.74)
  voice.discard()
})

test('HTTP control route handles voiceprint enroll and clear actions', async () => {
  const calls = []
  const route = controlRoute(
    { speechController: { catalog: () => ({ maxAudioBytes: 1024 * 1024 }) } },
    {
      enrollVoiceprint: async buf => { calls.push(['enroll', buf.length]); return { enrolled: true, sampleCount: 1, durationSec: 2.1 } },
      clearVoiceprint: async () => { calls.push(['clear']); return { enrolled: false, sampleCount: 0 } },
    },
    new AbortController().signal,
  )
  async function hit(body, headers) {
    const req = Readable.from([body])
    req.method = 'POST'
    req.socket = { remoteAddress: '127.0.0.1' }
    req.headers = { host: '127.0.0.1:9999', ...headers }
    const res = { writeHead(code) { this.code = code }, end(str) { this.data = JSON.parse(str) } }
    await route.handler(req, res, { principal: { kind: 'owner' } })
    return res
  }

  const r1 = await hit(mockWave(6400), { 'content-type': 'audio/wav', 'x-voice-enhance-action': 'enroll' })
  assert.equal(r1.code, 200)
  assert.equal(r1.data.voiceprint.sampleCount, 1)
  const r2 = await hit(Buffer.from(JSON.stringify({ action: 'clear_voiceprint' })), { 'content-type': 'application/json' })
  assert.equal(r2.code, 200)
  assert.equal(r2.data.voiceprint.enrolled, false)
  assert.deepEqual(calls, [['enroll', 6444], ['clear']])
})
