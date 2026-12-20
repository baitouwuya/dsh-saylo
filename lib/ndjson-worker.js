import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

// A Rust finish can contain both the denoised tail and the verified WAV.
const maxFrameBytes = 16 * 1024 * 1024

function readFrames(stdout, name, receive, stop) {
  let partial = '', size = 0
  stdout.setEncoding('utf8')
  stdout.on('data', chunk => {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start)
      const part = end < 0 ? chunk.slice(start) : chunk.slice(start, end)
      size += Buffer.byteLength(part)
      if (size > maxFrameBytes) return stop(new Error(`${name} NDJSON frame too large`))
      partial += part
      if (end < 0) return
      const line = partial.trim()
      partial = ''
      size = 0
      start = end + 1
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { return stop(new Error(`${name} sent invalid NDJSON`)) }
      if (!msg || typeof msg !== 'object') return stop(new Error(`${name} sent invalid NDJSON`))
      receive(msg)
    }
  })
  stdout.on('error', stop)
}

// Rust and MLX both speak the same resident, request-id-based stdio protocol.
export function createWorker(ctx, { name, command, args = [], cwd, env, available, spawnImpl = spawn, requestTimeoutMs = 30000 }) {
  let current, disposed = false

  function start() {
    if (!available()) throw new Error(`${name} runtime is not installed`)
    const cmd = typeof command === 'function' ? command() : command
    const child = spawnImpl(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, windowsHide: true })
    const ready = Promise.withResolvers(), done = Promise.withResolvers(), pending = new Map()
    const worker = current = { ready: ready.promise, pending, write, stop, done: done.promise }
    const boot = setTimeout(() => stop(new Error(`${name} startup timed out`)), 15000)
    let killTimer

    function drained() {
      worker.drain?.resolve()
      worker.drain = undefined
    }

    function write(message, end = false) {
      const line = JSON.stringify(message)
      if (Buffer.byteLength(line) > maxFrameBytes) throw new Error(`${name} NDJSON frame too large`)
      try {
        if (!child.stdin.writable) throw new Error(`${name} worker stdin closed`)
        if (end) child.stdin.end(line + '\n')
        else if (!child.stdin.write(line + '\n')) worker.drain = Promise.withResolvers()
      } catch (error) {
        stop(error)
      }
    }

    // Failure releases callers immediately, but only the child's exit releases
    // the process slot. A successful kill() just means the signal was sent.
    function fail(error) {
      worker.error = error
      clearTimeout(boot)
      drained()
      ready.reject(error)
      for (const request of pending.values()) request.reject(error)
    }
    function stop(error) {
      if (worker.error) return
      fail(error)
      killTimer = setTimeout(() => child.kill('SIGKILL'), 1000)
      child.kill('SIGTERM')
    }
    function exited(code, signal) {
      if (current !== worker) return
      if (!worker.error) fail(new Error(`${name} worker exited (${code ?? signal})`))
      clearTimeout(killTimer)
      current = undefined
      done.resolve()
    }
    readFrames(child.stdout, name, msg => {
      if (worker.error) return
      if (msg.type === 'ready') {
        clearTimeout(boot)
        ready.resolve()
        return
      }
      const request = pending.get(msg.id)
      if (!request) return
      if (msg.ok) request.resolve(msg)
      else request.reject(new Error(msg.error || `${name} request failed`))
    }, stop)
    child.stderr.on('data', chunk => ctx.logger?.debug?.(`[${name}] ${chunk.toString('utf8').trim().slice(0, 300)}`))
    child.stdin.on('drain', drained)
    const closed = () => { if (!disposed) stop(new Error(`${name} worker stdin closed`)) }
    child.stdin.on('close', closed)
    child.stdin.on('finish', closed)
    child.stdin.on('error', stop)
    child.on('error', stop)
    child.once('exit', exited)
    child.once('close', exited)
    return worker
  }

  async function send(cmd, fields = {}, timeoutMs = requestTimeoutMs, signal, stream) {
    signal?.throwIfAborted()
    const id = randomUUID(), request = Promise.withResolvers()
    const onAbort = () => request.reject(signal.reason)
    let worker, timer
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      // Only new requests can wait for a replacement. Existing streams belong
      // to the exact process that received stream_start.
      while (!stream?.worker && current?.error && !disposed) {
        await Promise.race([current.done, request.promise])
      }
      signal?.throwIfAborted()
      if (disposed) throw new Error(`${name} disposed`)
      if (stream?.cancelled) throw new Error(`${name} stream cancelled`)
      worker = stream?.worker ?? current ?? start()
      if (stream) stream.worker = worker
      if (worker.error) throw worker.error
      await Promise.race([worker.ready, request.promise])
      timer = setTimeout(() => worker.stop(new Error(`${name} ${cmd} timed out after ${timeoutMs}ms`)), timeoutMs)
      worker.pending.set(id, request)
      while (worker.drain) await Promise.race([worker.drain.promise, request.promise])
      signal?.throwIfAborted()
      if (worker.error) throw worker.error
      if (disposed) throw new Error(`${name} disposed`)
      if (stream?.cancelled) throw new Error(`${name} stream cancelled`)
      // Resolve queued PCM only at the write boundary: finish can still merge
      // a preview that is waiting for stdin to drain.
      const payload = typeof fields === 'function' ? fields() : fields
      if (!payload) return
      worker.write({ id, cmd, ...payload })
      return await request.promise
    } finally {
      clearTimeout(timer)
      worker?.pending.delete(id)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  function openStream(fields, signal, startTimeout) {
    const streamId = randomUUID(), stream = {}, unsent = new Set()
    let closed = false, starting = true
    let queue = send('stream_start', { streamId, ...fields }, startTimeout, signal, stream)
      .then(() => { starting = false })
    // Feeds are fire-and-forget to the microphone. Preserve any failure for finish().
    queue.catch(() => {})
    const audio = pcm => ({ streamId, ...pcm?.length && { pcmBase64: pcm.toString('base64') } })
    return {
      id: streamId,
      feed(bytes, consume) {
        if (closed || !bytes?.length) return
        const pcm = Buffer.from(bytes)
        unsent.add(pcm)
        queue = queue.then(async () => {
          if (!unsent.has(pcm)) return
          const response = await send('stream_chunk', () => {
            if (unsent.delete(pcm)) return audio(pcm)
          }, requestTimeoutMs, signal, stream)
          if (response && !stream.cancelled && !signal?.aborted) await consume?.(response)
        })
        queue.catch(() => {})
        return queue
      },
      async finish(tail) {
        if (closed) throw new Error('Stream closed')
        closed = true
        // During startup the first feed primes the stream. Preserve its ordered
        // consumer with one follower; a larger backlog absorbs the head too.
        if (unsent.size > (starting ? 2 : 1)) {
          const chunks = [...unsent]
          unsent.clear()
          if (tail?.length) chunks.push(tail)
          tail = Buffer.concat(chunks)
        }
        await queue
        return send('stream_finish', audio(tail), requestTimeoutMs, signal, stream)
      },
      cancel() {
        if (stream.cancelled) return
        closed = stream.cancelled = true
        if (stream.worker && !stream.worker.error) send('stream_cancel', { streamId }, 2000).catch(() => {})
      },
    }
  }

  async function dispose() {
    const worker = current
    if (disposed) return worker?.done
    disposed = true
    if (!worker || worker.error) return worker?.done
    const timer = setTimeout(() => worker.stop(new Error(`${name} shutdown timed out`)), 1500)
    if (worker.drain) await worker.drain.promise
    if (!worker.error) worker.write({ id: randomUUID(), cmd: 'quit' }, true)
    await worker.done
    clearTimeout(timer)
  }
  return { send, openStream, dispose, get running() { return !!current }, get idle() { return !current?.error && current?.pending.size === 0 } }
}
