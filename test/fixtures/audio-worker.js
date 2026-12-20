import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'

// A real line-oriented pipe with independently controllable response latency.
export function makeFakeWorker(handler, ready = Promise.resolve(), { exitDelayMs = 0 } = {}) {
  const sent = [], starts = []
  function spawnImpl(command, args, options) {
    const child = new EventEmitter()
    starts.push({ command, args, options, child })
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    let exitTimer
    const exit = signal => child.emit('exit', signal ? null : 0, signal ?? null)
    child.kill = signal => {
      child.killed = true
      clearTimeout(exitTimer)
      if (exitDelayMs && signal !== 'SIGKILL') exitTimer = setTimeout(() => exit(signal), exitDelayMs)
      else exit(signal)
    }
    ready.then(() => child.stdout.write('{"type":"ready","pid":999}\n'))
    createInterface({ input: child.stdin }).on('line', async line => {
      const msg = JSON.parse(line)
      sent.push(msg)
      const reply = msg.cmd === 'quit' ? {} : await handler(msg)
      child.stdout.write(JSON.stringify({ id: msg.id, ok: true, ...reply }) + '\n')
      if (msg.cmd === 'quit') child.kill()
    })
    return child
  }
  return { sent, starts, spawnImpl }
}
