import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { audioCoreBinary, createAudioCore } from '../lib/audio-core.js'
import { defaults, validateSettings } from '../lib/settings.js'
import { createSttProviders, QWEN_PROVIDER_ID, CUSTOM_PROVIDER_ID } from '../lib/stt-providers.js'
import { createVoice } from '../lib/voice.js'
import { makeFakeWorker } from './fixtures/audio-worker.js'

const pcm = n => Buffer.from([n, 0])
const b64 = n => pcm(n).toString('base64')
const commands = worker => worker.sent.map(m => m.cmd)
const accepted = { tailPcmBase64: b64(9), filtered: null, allSegmentsKept: true, speakerScore: 0.81 }
const context = { appName: 'Notes', pid: 123 }

function fixture(t, { rustReply, asrReply, asrReady, missing = false, settings, approvals, imeMemory } = {}) {
  const modelsDir = mkdtempSync(join(tmpdir(), 'dsh-audio-'))
  const voiceprintPath = join(modelsDir, 'voiceprint.json')
  for (const model of ['gtcrn_simple', 'silero_vad', 'campplus_zh_en']) writeFileSync(join(modelsDir, `${model}.onnx`), '')
  const rust = makeFakeWorker(rustReply ?? (msg => msg.cmd === 'stream_finish' ? accepted : { pcmBase64: b64(7), endpointReached: true }))
  const asr = makeFakeWorker(asrReply ?? (() => ({ text: 'verified' })), asrReady)
  const options = { ...defaults, inputMode: 'dictation', dictationPolish: false, speakerLock: true,
    autoStopOnPause: true, sttProvider: QWEN_PROVIDER_ID, ...settings }
  const ctx = new EventEmitter(), releases = [], pasted = [], wavs = []
  ctx.on('voice-enhance/auto-release', event => releases.push(event))
  ctx.speechController = {
    catalog: () => ({ providers: [{ id: options.sttProvider, preparation: { phase: 'ready' } }] }),
    async transcribe({ audioBase64 }) { wavs.push(Buffer.from(audioBase64, 'base64')); return { text: 'verified' } },
  }
  const audioCore = createAudioCore(ctx, { modelsDir, voiceprintPath, spawnImpl: rust.spawnImpl,
    binaryPath: missing ? join(modelsDir, 'missing') : process.execPath })
  const stt = createSttProviders(ctx, () => options, { audioCore, pythonPath: process.execPath, workerPath: import.meta.filename,
    modelsDir, voiceprintPath, spawnImpl: asr.spawnImpl, idleUnloadMs: 0 })
  const sessions = { current() {}, stop() {}, send: assert.fail }
  const voice = createVoice(ctx, sessions, () => options, approvals, undefined, stt, undefined, audioCore, imeMemory)
  const submit = id => voice.submitAudioBuffer(id, Buffer.alloc(6400), 'pcm', context, text => pasted.push(text), pcm(3))
  t.after(async () => {
    voice.discard()
    await Promise.all([audioCore.dispose(), stt.dispose()])
    rmSync(modelsDir, { recursive: true, force: true })
  })
  return { ctx, audioCore, stt, rust, asr, options, releases, pasted, voice, submit, voiceprintPath, wavs }
}

test('audio binary names and endpoint settings are platform and type specific', () => {
  for (const [platform, name] of [['darwin', 'macos'], ['win32', 'win.exe'], ['linux', 'linux']]) {
    assert.equal(basename(audioCoreBinary(platform)), `dsh-voice-audio-${name}`)
  }
  assert.equal(defaults.autoStopOnPause, false)
  assert.equal(defaults.pauseStopMs, '1200')
  for (const pauseStopMs of ['900', '1200', '1600', '2200']) assert.equal(validateSettings({ pauseStopMs }).pauseStopMs, pauseStopMs)
  for (const patch of [{ autoStopOnPause: 1 }, { pauseStopMs: '1234' }, { pauseStopMs: 1200 }]) assert.throws(() => validateSettings(patch))
})

test('polling is synchronous and spawn-free; voiceprint commands and WAV preprocessing prefer one Rust process', async t => {
  const { audioCore, stt, rust, asr, voiceprintPath } = fixture(t, { rustReply: msg => ({
    ping: { pong: true }, voiceprint_status: { sherpaInstalled: true }, enroll_voiceprint: { enrolled: true, sampleCount: 1 }, clear_voiceprint: { enrolled: false, sampleCount: 0 },
    preprocess_audio: { wavBase64: b64(8), speakerScore: 0.9 },
  })[msg.cmd] })
  writeFileSync(voiceprintPath, JSON.stringify({ samples: [{}], centroid: [1], updatedAt: 123 }))
  for (let i = 0; i < 10; i++) {
    const status = stt.voiceprintStatus()
    assert.equal(status.engine, 'rust')
    assert.equal(status.updatedAt, 123)
    assert.equal(status.voiceprintReady, true)
  }
  assert.equal(rust.starts.length, 0)
  assert.equal((await audioCore.ping()).pong, true)
  assert.equal((await audioCore.workerStatus()).sherpaInstalled, true)
  assert.equal((await stt.enrollVoiceprint(pcm(5))).sampleCount, 1)
  assert.deepEqual((await stt.preprocessAudio(pcm(6))).wavBytes, pcm(8))
  assert.equal((await stt.clearVoiceprint()).enrolled, false)
  await audioCore.dispose()
  assert.deepEqual(commands(rust), ['ping', 'voiceprint_status', 'enroll_voiceprint', 'preprocess_audio', 'clear_voiceprint', 'quit'])
  assert.equal(rust.starts.length, 1)
  assert.equal(asr.starts.length, 0)
})

test('Rust finish seals new feeds but awaits every accepted chunk and its async consumer in order', async t => {
  const gate = Promise.withResolvers(), output = []
  let endpoints = 0
  const { audioCore, rust } = fixture(t, { rustReply: m => m.cmd === 'stream_finish' ? accepted : { ...m, pcmBase64: m.pcmBase64, endpointReached: true } })
  const stream = audioCore.openStream({ autoStopOnPause: true, onEndpoint: () => endpoints++ })
  stream.feed(pcm(1), async bytes => { await gate.promise; output.push(bytes) })
  stream.feed(pcm(2), bytes => output.push(bytes))
  const finishing = stream.finish(pcm(3))
  stream.feed(pcm(4), assert.fail)
  await tick()
  assert.deepEqual(commands(rust), ['stream_start', 'stream_chunk'])
  gate.resolve()
  assert.deepEqual((await finishing).tailPcmBytes, pcm(9))
  assert.deepEqual(output, [pcm(1), pcm(2)])
  assert.deepEqual(rust.sent.slice(1).map(m => m.pcmBase64), [b64(1), b64(2), b64(3)])
  assert.equal(endpoints, 1)
  await assert.rejects(stream.finish(), /closed/)
})

test('one-shot Qwen uses the Rust WAV and never filters it again', async t => {
  const f = fixture(t, { rustReply: msg => {
    const wav = Buffer.from(msg.wavBase64, 'base64')
    wav.writeInt16LE(42, 44)
    return { wavBase64: wav.toString('base64'), speakerScore: 0.79 }
  } })
  await f.submit(f.voice.begin())
  assert.deepEqual(commands(f.rust), ['preprocess_audio'])
  assert.deepEqual(commands(f.asr), ['transcribe'])
  assert.equal(f.asr.sent[0].alreadyFiltered, true)
  assert.equal(Buffer.from(f.asr.sent[0].wavBase64, 'base64').readInt16LE(44), 42)
  assert.equal(f.voice.liveStatus().lastSpeakerScore, 0.79)
})

test('immediate manual release drains Rust then cold MLX, including the first queued chunk, without a late endpoint', async t => {
  const cold = Promise.withResolvers(), rustChunk = Promise.withResolvers(), asrChunk = Promise.withResolvers()
  const f = fixture(t, {
    asrReady: cold.promise,
    rustReply: m => m.cmd === 'stream_chunk' ? rustChunk.promise : accepted,
    asrReply: m => m.cmd === 'stream_chunk' ? asrChunk.promise : { text: 'done' },
  })
  const id = f.voice.begin()
  for (const n of [1, 2]) f.voice.pushChunk(id, pcm(n), context)
  const finish = f.submit(id)
  await f.submit(id)
  await tick()
  assert.deepEqual(commands(f.rust), ['stream_start', 'stream_chunk'])
  rustChunk.resolve({ pcmBase64: b64(7), endpointReached: true })
  await tick()
  assert.deepEqual(commands(f.rust), ['stream_start', 'stream_chunk', 'stream_chunk', 'stream_finish'])
  assert.deepEqual(f.releases, [])
  cold.resolve()
  await tick()
  assert.deepEqual(commands(f.asr), ['stream_start', 'stream_chunk'])
  asrChunk.resolve({ text: 'partial' })
  await finish
  assert.equal(f.asr.sent[0].alreadyFiltered, true)
  assert.deepEqual(commands(f.asr), ['stream_start', 'stream_chunk', 'stream_chunk', 'stream_finish'])
  assert.deepEqual(f.asr.sent.slice(1).map(m => m.pcmBase64), [b64(7), b64(7), b64(9)])
  assert.equal(f.rust.sent.at(-1).pcmBase64, b64(3))
  assert.deepEqual(f.pasted, ['done'])
  assert.equal(f.voice.liveStatus().lastSpeakerScore, 0.81)
})

test('stop unblocks finish even before MLX is ready and cannot submit the cancelled audio', async t => {
  const cold = Promise.withResolvers()
  const f = fixture(t, { asrReady: cold.promise })
  const id = f.voice.begin()
  f.voice.pushChunk(id, pcm(1))
  let finished = false
  const pending = f.submit(id).then(() => { finished = true })
  await tick()
  assert.equal(finished, false)
  f.voice.discard(id)
  await tick()
  assert.equal(finished, true)
  cold.resolve()
  await pending
  await tick()
  assert.deepEqual(commands(f.asr), ['stream_cancel'])
  assert.deepEqual(f.pasted, [])
})

test('failed MLX chunk retries only the complete verified audio, including the tail', async t => {
  const delayed = Promise.withResolvers()
  const f = fixture(t, { asrReply: m => m.cmd === 'stream_chunk' ? delayed.promise : { text: 'retry' } })
  const id = f.voice.begin()
  for (const n of [1, 2]) f.voice.pushChunk(id, pcm(n))
  const finish = f.submit(id)
  await tick()
  delayed.resolve({ ok: false, error: 'chunk failed' })
  await finish
  assert.deepEqual(commands(f.asr), ['stream_start', 'stream_chunk', 'stream_cancel', 'transcribe'])
  const retry = f.asr.sent.at(-1)
  assert.equal(retry.alreadyFiltered, true)
  assert.deepEqual(Buffer.from(retry.wavBase64, 'base64').subarray(44), Buffer.concat([pcm(7), pcm(7), pcm(9)]))
  assert.deepEqual(f.pasted, ['retry'])
})

test('a failed Rust feed rejects finish rather than submitting unverified audio', async t => {
  const f = fixture(t, { rustReply: m => m.cmd === 'stream_chunk' ? { ok: false, error: 'filter failed' } : {} })
  const id = f.voice.begin()
  f.voice.pushChunk(id, pcm(1))
  await tick()
  await assert.rejects(f.submit(id), /filter failed/)
  assert.deepEqual(commands(f.rust), ['stream_start', 'stream_chunk', 'stream_cancel'])
  assert.deepEqual(commands(f.asr), ['stream_start', 'stream_cancel'])
  assert.deepEqual(f.pasted, [])
})

test('endpoint wins once; mixed speech cancels the preview and re-transcribes only the verified WAV', async t => {
  const owner = Buffer.from('RIFFowner')
  const f = fixture(t, { rustReply: m => m.cmd === 'stream_finish'
    ? { ...accepted, allSegmentsKept: false, ownerWavBase64: owner.toString('base64') }
    : { pcmBase64: b64(7), endpointReached: true } })
  const id = f.voice.begin()
  for (const n of [1, 2]) f.voice.pushChunk(id, pcm(n), context)
  await tick()
  assert.deepEqual(f.releases, [{ captureId: id }])
  await Promise.all([f.submit(id), f.submit(id)])
  assert.deepEqual(commands(f.asr), ['stream_start', 'stream_chunk', 'stream_chunk', 'stream_cancel', 'transcribe'])
  const retry = f.asr.sent.at(-1)
  assert.equal(retry.alreadyFiltered, true)
  assert.equal(retry.wavBase64, owner.toString('base64'))
  assert.equal(retry.context, 'Apps: Notes')
  assert.deepEqual(f.pasted, ['verified'])
  assert.equal(f.voice.liveStatus().lastSpeakerScore, 0.81)
})

for (const filtered of ['no_speech', 'non_owner']) {
  test(`${filtered} cancels MLX without finalize, polish, paste or send`, async t => {
    const f = fixture(t, { settings: { dictationPolish: true }, rustReply: m => m.cmd === 'stream_finish'
      ? { ...accepted, allSegmentsKept: false, filtered, speakerScore: 0.12 } : { pcmBase64: b64(7) } })
    const id = f.voice.begin()
    f.voice.pushChunk(id, pcm(1))
    await f.submit(id)
    assert.deepEqual(commands(f.asr), ['stream_start', 'stream_chunk', 'stream_cancel'])
    assert.deepEqual(f.pasted, [])
    assert.equal(f.voice.liveStatus().lastFiltered, filtered)
    assert.equal(f.voice.liveStatus().lastSpeakerScore, 0.12)
  })
}

test('custom and host providers can auto-stop without MLX and receive the live PCM plus flushed tail exactly once', async t => {
  for (const sttProvider of [CUSTOM_PROVIDER_ID, 'sensevoice-local', 'deepseek-asr']) {
    const f = fixture(t, { settings: { sttProvider, customSttUrl: 'http://localhost', speakerLock: false, noiseSuppression: false } })
    f.stt.transcribe = async (_, wav) => { f.wavs.push(wav); return { text: 'verified' } }
    const id = f.voice.begin()
    f.voice.pushChunk(id, pcm(1))
    await tick()
    assert.deepEqual(f.releases, [{ captureId: id }])
    await f.submit(id)
    assert.equal(f.rust.sent[0].pauseStopMs, 1200)
    assert.equal(f.rust.sent[0].noiseSuppression, false)
    assert.deepEqual(commands(f.rust), ['stream_start', 'stream_chunk', 'stream_finish'])
    assert.equal(f.asr.starts.length, 0)
    assert.deepEqual(f.wavs.map(w => w.subarray(44)), [Buffer.concat([pcm(7), pcm(9)])])
    assert.deepEqual(f.pasted, ['verified'])
  }
})

test('discarded delayed endpoint cannot affect the next hold; approvals never open a stream', async t => {
  const late = Promise.withResolvers()
  let card
  const f = fixture(t, { approvals: { snapshot: () => ({ id: card, revision: 1 }) }, rustReply: m => m.cmd === 'stream_chunk' ? late.promise : {} })
  const old = f.voice.begin()
  f.voice.pushChunk(old, pcm(1))
  await tick()
  const submitting = f.submit(old)
  f.voice.discard(old)
  const next = f.voice.begin()
  late.resolve({ endpointReached: true, pcmBase64: b64(5) })
  await submitting
  await tick()
  assert.equal(f.voice.liveStatus().state, 'dictating')
  assert.deepEqual(f.releases, [])
  assert.deepEqual(commands(f.rust), ['stream_start', 'stream_chunk', 'stream_cancel'])
  assert.deepEqual(commands(f.asr), ['stream_start', 'stream_cancel'])
  f.voice.discard(next)
  card = 'permission'
  f.voice.pushChunk(f.voice.begin(card), pcm(2))
  await tick()
  assert.equal(f.rust.sent.length, 3)
  assert.equal(f.asr.sent.length, 2)
})

test('missing Rust binary selects Python for status, enrollment, preprocessing and ordinary Qwen streaming', async t => {
  const f = fixture(t, { missing: true, asrReply: m => ({ text: 'fallback', sampleCount: 1, wavBase64: m.wavBase64 }) })
  assert.equal(f.audioCore.available(), false)
  assert.equal(f.stt.voiceprintStatus().voiceprintReady, true)
  assert.equal(f.asr.starts.length, 0)
  assert.equal((await f.stt.enrollVoiceprint(pcm(1))).sampleCount, 1)
  assert.deepEqual((await f.stt.preprocessAudio(pcm(2))).wavBytes, pcm(2))
  await f.stt.clearVoiceprint()
  const id = f.voice.begin()
  f.voice.pushChunk(id, pcm(4))
  await f.submit(id)
  assert.equal(f.asr.sent[3].alreadyFiltered, false)
  assert.deepEqual(commands(f.asr), ['enroll_voiceprint', 'preprocess_audio', 'clear_voiceprint', 'stream_start', 'stream_chunk', 'stream_finish'])
  assert.deepEqual(f.pasted, ['fallback'])
  assert.equal(f.rust.starts.length, 0)
})

test('short single-word utterance gated by live VAD flushes full denoised audio to Qwen on finish', async t => {
  const f = fixture(t, {
    rustReply: m => m.cmd === 'stream_chunk'
      ? { pcmBase64: b64(7), speechDetected: false, isSpeaking: false, trailingSilenceMs: 0, endpointReached: false }
      : { ...accepted, tailPcmBase64: b64(9) },
    asrReply: m => m.cmd === 'stream_finish' ? { text: 'release' } : {},
  })
  const id = f.voice.begin()
  f.voice.pushChunk(id, pcm(1))
  await f.submit(id)
  assert.deepEqual(commands(f.asr), ['stream_start', 'stream_finish'])
  assert.equal(f.asr.sent[1].pcmBase64, Buffer.concat([pcm(7), pcm(9)]).toString('base64'))
  assert.deepEqual(f.pasted, ['release'])
})

function polishFixture(t, outputs, { finalAudio = accepted, settings, imeMemory } = {}) {
  const calls = [], previews = []
  let partial, finalText, vad
  const f = fixture(t, {
    settings: { dictationPolish: true, autoStopOnPause: false, ...settings }, imeMemory,
    rustReply: m => m.cmd === 'stream_finish' ? finalAudio : { pcmBase64: b64(7), ...vad },
    asrReply: m => m.cmd === 'stream_chunk' ? partial : { text: finalText },
  })
  f.ctx.on('voice-enhance/partial', event => previews.push(event.text))
  f.ctx.get = () => ({
    prepareCall(route, signal) {
      return { config: route, async *stream({ messages }) {
        const payload = JSON.parse(messages[0].content[0].text)
        const index = calls.push({ ...payload, signal }) - 1
        yield { type: 'text-delta', text: await outputs[index] }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  })
  const id = f.voice.begin()
  async function chunk(text, stableText, meta = {}, live) {
    partial = { text, stableText }
    vad = { speechDetected: true, isSpeaking: true, ...meta }
    f.voice.pushChunk(id, pcm(1), live)
    await tick()
  }
  function finish(text, live = context) {
    finalText = text
    return f.voice.submitAudioBuffer(id, Buffer.alloc(6400), 'pcm', live, text => f.pasted.push(text), pcm(3))
  }
  return { ...f, calls, previews, chunk, finish, id }
}

const pause = { isSpeaking: false, trailingSilenceMs: 450 }
const sentence = '我们决定下周三下午三点在会议室一起讨论新项目。'
const correction = '不对，我刚才说错了，时间改成下周四上午十点。'
const tail = '请记得带上最新的设计方案'

test('speculative parallel polish launches during pause and is reused at finish without a second LLM call', async t => {
  const f = polishFixture(t, ['今天天气很不错。'])
  await f.chunk('今天天气很不错啊', '', {}, context)
  await f.chunk('今天天气很不错啊', '', pause)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].appName, 'Notes')
  await f.finish('今天天气很不错啊。')
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.pasted, ['今天天气很不错。'])
})

test('VAD onset and pending silence flush every clean PCM chunk exactly once', async t => {
  let step = 0
  const f = fixture(t, { rustReply: m => {
    if (m.cmd === 'stream_finish') return accepted
    if (m.cmd !== 'stream_chunk') return {}
    return { pcmBase64: b64(++step), speechDetected: step >= 4, isSpeaking: step === 4, trailingSilenceMs: step > 4 ? 2800 : 0 }
  } })
  const id = f.voice.begin()
  for (let n = 1; n <= 6; n++) {
    f.voice.pushChunk(id, pcm(n))
    await tick()
  }
  await f.submit(id)
  assert.deepEqual(commands(f.asr), ['stream_start', 'stream_chunk', 'stream_finish'])
  assert.deepEqual(f.asr.sent.slice(1).map(m => Buffer.from(m.pcmBase64, 'base64')), [
    Buffer.concat([1, 2, 3, 4].map(pcm)), Buffer.concat([5, 6, 9].map(pcm)),
  ])
})

test('only a small mixed-speaker interruption with successful live ASR can skip verified offline ASR', async t => {
  for (const [keptSpeechSeconds, rejectedSpeechSeconds, keptSegments, fail, rerun] of [
    [30, 0.5, 1, false, false], [30, 0.6, 1, false, true], [2, 0.4, 1, false, true],
    [30, 0.1, 0, false, true], [30, 0.1, 1, true, true],
  ]) {
    const owner = Buffer.from('RIFFverified').toString('base64')
    const f = fixture(t, {
      rustReply: m => m.cmd === 'stream_finish'
        ? { ...accepted, allSegmentsKept: false, keptSegments, keptSpeechSeconds, rejectedSpeechSeconds, ownerWavBase64: owner }
        : { pcmBase64: b64(7), speechDetected: true },
      asrReply: m => m.cmd === 'stream_finish' && fail ? { ok: false, error: 'decode failed' } : { text: m.cmd },
    })
    const id = f.voice.begin()
    f.voice.pushChunk(id, pcm(1))
    await f.submit(id)
    assert.deepEqual(f.pasted, [rerun ? 'transcribe' : 'stream_finish'])
    assert.equal(f.voice.liveStatus().lastReranOffline, rerun)
    if (rerun) assert.equal(f.asr.sent.at(-1).wavBase64, owner)
    else assert.deepEqual(commands(f.asr), ['stream_start', 'stream_chunk', 'stream_finish'])
  }
})

test('stable clauses serialize, preview the polished prefix plus unpolished speech, revise only the previous clause, then polish only the tail', async t => {
  const first = Promise.withResolvers(), second = Promise.withResolvers()
  const next = '还有其他部门的同事也会参加这次讨论会。'
  const stable = sentence + next + correction
  const f = polishFixture(t, [first.promise, second.promise, '其他部门周四参会。', '请带上最新设计方案。'])
  await f.chunk(stable + tail, stable, {}, context)
  await f.chunk(stable + tail, stable)
  assert.deepEqual(f.calls.map(c => c.spoken), [sentence])
  first.resolve('周三讨论新项目。')
  await tick()
  assert.equal(f.previews.at(-1), '周三讨论新项目。' + next + correction + tail)
  assert.equal(f.calls[1].committedPrefix, '周三讨论新项目。')
  assert.equal(f.calls[1].appName, 'Notes')
  second.resolve('其他部门也会参加。')
  await tick()
  assert.equal(f.calls[2].spoken, '其他部门也会参加。' + correction)
  assert.equal(f.previews.at(-1), '周三讨论新项目。其他部门周四参会。' + tail)
  await f.finish(stable.replace('下周三', '下周三，') + tail, {})
  assert.deepEqual(f.calls.map(c => c.spoken), [sentence, next, '其他部门也会参加。' + correction, tail])
  assert.equal(f.calls[3].committedPrefix, '周三讨论新项目。其他部门周四参会。')
  assert.deepEqual(f.pasted, ['周三讨论新项目。其他部门周四参会。请带上最新设计方案。'])
  const last = f.voice.liveStatus()
  assert.equal(last.lastTargetApp, 'Notes')
  assert.ok(last.lastAsrMs >= 0 && last.lastPolishMs >= 0)
  assert.equal(last.lastReranOffline, false)
})

test('a stable sentence needs an eight-character margin or a 450ms pause; release waits for pending polish without redoing punctuation', async t => {
  const gate = Promise.withResolvers()
  const f = polishFixture(t, [gate.promise])
  await f.chunk(sentence + '1234567', sentence, {}, context)
  await f.chunk(sentence, sentence, { ...pause, trailingSilenceMs: 449 })
  assert.equal(f.calls.length, 0)
  await f.chunk(sentence, sentence, pause)
  assert.equal(f.calls.length, 1)
  const pending = f.finish(sentence + '！')
  await tick()
  assert.deepEqual(f.pasted, [])
  gate.resolve('周三开会。')
  await pending
  assert.deepEqual(f.pasted, ['周三开会。'])
  assert.equal(f.calls.length, 1)
})

test('ASR prefix revision, rejected tail polish and offline owner reruns fall back to whole-utterance dictation', async t => {
  for (const reason of ['revision', 'tail', 'mixed']) {
    const finalAudio = reason === 'mixed' ? { ...accepted, allSegmentsKept: false, ownerWavBase64: b64(2) } : accepted
    const outputs = reason === 'tail' ? ['初稿。', '', '完整润色。'] : ['初稿。', '完整润色。']
    const f = polishFixture(t, outputs, { finalAudio })
    await f.chunk(sentence + tail, sentence, {}, context)
    const final = (reason === 'revision' ? sentence.replace('三', '四') : sentence) + tail
    await f.finish(final)
    assert.equal(f.calls.at(-1).spoken, final)
    assert.deepEqual(f.pasted, ['完整润色。'])
    assert.equal(f.voice.liveStatus().lastReranOffline, reason === 'mixed')
  }
})

test('speculative reuse requires the same app and polish settings, and never runs on a long unstable utterance', async t => {
  for (const change of [{ appName: 'Mail' }, { polishLevel: 'concise' }, { customPolishPrompt: '简洁' }]) {
    const f = polishFixture(t, ['初稿', '定稿'])
    await f.chunk('今天天气很不错', '', pause, context)
    if (!change.appName) Object.assign(f.options, change)
    await f.finish('今天天气很不错', change.appName ? change : context)
    assert.deepEqual(f.pasted, ['定稿'])
    assert.equal(f.calls.length, 2)
  }
  const f = polishFixture(t, [])
  await f.chunk(sentence + tail, '', pause, context)
  assert.equal(f.calls.length, 0)
})

test('speaker lock, a selection and a directive each prevent live polish', async t => {
  const f = polishFixture(t, [])
  await f.chunk(sentence + tail, sentence, { speechDetected: undefined }, context)
  await f.chunk(sentence + tail, sentence, { filtered: 'non_owner' })
  await f.chunk(sentence + tail, sentence, {}, { selectedText: '保留原文' })
  await f.chunk('今天天气很不错', '', pause)
  assert.equal(f.calls.length, 0)
  const g = polishFixture(t, [], { settings: { cancelEmptyDirective: false } })
  const directive = g.voice.submitDirectiveAudio(g.id, pcm(1))
  await g.chunk(sentence + tail, sentence, {}, context)
  await directive
  await g.chunk('今天天气很不错', '', pause)
  assert.equal(g.calls.length, 0)
})

test('unused live polish aborts on discard, filtered audio, empty ASR, snippet and error', async t => {
  for (const reason of ['cancel', 'filtered', 'empty', 'snippet', 'error']) {
    const gate = Promise.withResolvers()
    const finalAudio = reason === 'filtered' ? { ...accepted, filtered: 'non_owner' }
      : reason === 'error' ? { ok: false, error: 'filter failed' } : accepted
    const f = polishFixture(t, [gate.promise], { finalAudio, imeMemory: { matchSnippet: () => reason === 'snippet' ? '快捷短语' : null } })
    if (reason === 'filtered' || reason === 'snippet') await f.chunk('今天天气很不错', '', pause, context)
    else await f.chunk(sentence + tail, sentence, {}, context)
    assert.equal(f.calls[0].signal.aborted, false)
    if (reason === 'cancel') f.voice.discard(f.id)
    else if (reason === 'error') await assert.rejects(f.finish(''), /filter failed/)
    else await f.finish(reason === 'empty' ? '' : sentence + tail)
    assert.equal(f.calls[0].signal.aborted, true)
    assert.deepEqual(f.pasted, reason === 'snippet' ? ['快捷短语'] : [])
    gate.resolve('迟到的润色')
  }
})
