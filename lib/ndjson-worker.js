import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

// Rust and MLX both speak the same resident, request-id-based stdio protocol.
export function createWorker(ctx, { name, command, args = [], cwd, env, available, spawnImpl = spawn, requestTimeoutMs = 30000 }) {
  let current, disposed = false

  function start() {
    if (!available()) throw new Error(`${name} runtime is not installed`)
    const cmd = typeof command === 'function' ? command() : command
    const child = spawnImpl(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, windowsHide: true })
    const ready = Promise.withResolvers(), done = Promise.withResolvers(), pending = new Map()
    const worker = current = { child, ready, pending, stop, done: done.promise }
    const boot = setTimeout(() => stop(new Error(`${name} startup timed out`)), 15000)
    boot.unref()
    function stop(error) {
      if (current !== worker) return
      current = undefined
      clearTimeout(boot)
      done.resolve()
      ready.reject(error)
      for (const request of pending.values()) request.reject(error)
      if (!child.killed && child.exitCode == null) child.kill()
    }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', line => {
      if (!line.trim()) return
      let msg
      try { msg = JSON.parse(line) } catch { return stop(new Error(`${name} sent invalid NDJSON`)) }
      if (msg.type === 'ready') {
        clearTimeout(boot)
        ready.resolve()
        return
      }
      const request = pending.get(msg.id)
      if (!request) return
      if (msg.ok) request.resolve(msg)
      else request.reject(new Error(msg.error || `${name} request failed`))
    })
    child.stderr.on('data', chunk => ctx.logger?.debug?.(`[${name}] ${chunk.toString('utf8').trim().slice(0, 300)}`))
    lines.on('error', stop)
    child.stdin.on('error', stop)
    child.on('error', stop)
    child.on('exit', (code, signal) => stop(new Error(`${name} worker exited (${code ?? signal})`)))
    return worker
  }

  async function send(cmd, fields = {}, timeoutMs = requestTimeoutMs, signal) {
    signal?.throwIfAborted()
    if (disposed) throw new Error(`${name} disposed`)
    const worker = current ?? start()
    const id = randomUUID(), request = Promise.withResolvers()
    const onAbort = () => request.reject(signal.reason)
    let timer
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      // Stop must also unblock an in-flight finish during cold startup.
      await Promise.race([worker.ready.promise, request.promise])
      signal?.throwIfAborted()
      if (worker !== current || disposed) throw new Error(`${name} worker stopped`)
      timer = setTimeout(() => request.reject(new Error(`${name} ${cmd} timed out after ${timeoutMs}ms`)), timeoutMs)
      timer.unref()
      worker.pending.set(id, request)
      worker.child.stdin.write(JSON.stringify({ id, cmd, ...fields }) + '\n')
      return await request.promise
    } finally {
      clearTimeout(timer)
      worker.pending.delete(id)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  function openStream(fields, signal, startTimeout) {
    const streamId = randomUUID()
    let closed = false, cancelled = false
    let queue = send('stream_start', { streamId, ...fields }, startTimeout, signal)
    const worker = current
    // Feeds are fire-and-forget to the microphone. Preserve the rejection on
    // the chain for finish(), even when it happens before the next feed.
    queue.catch(() => {})
    function write(cmd, pcm) {
      signal?.throwIfAborted()
      if (cancelled || worker !== current) throw new Error(`${name} stream cancelled`)
      return send(cmd, { streamId, ...pcm?.length && { pcmBase64: pcm.toString('base64') } }, requestTimeoutMs, signal)
    }
    return {
      id: streamId,
      feed(bytes, consume) {
        if (closed || !bytes?.length) return
        const pcm = Buffer.from(bytes)
        queue = queue.then(async () => {
          const response = await write('stream_chunk', pcm)
          if (!cancelled && !signal?.aborted) await consume(response)
        })
        queue.catch(() => {})
        return queue
      },
      async finish(tail) {
        if (closed) throw new Error('Stream closed')
        // Seal admission only. Work accepted before this call must still run.
        closed = true
        await queue
        return write('stream_finish', tail)
      },
      cancel() {
        if (cancelled) return
        closed = cancelled = true
        if (worker && worker === current) send('stream_cancel', { streamId }, 2000).catch(() => {})
      },
    }
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    const worker = current
    if (!worker) return
    // Quit is valid even while the worker is booting. Wait for actual exit,
    // not just the reply, so native destructors can finish on a hot reload.
    const timer = setTimeout(() => worker.stop(new Error(`${name} shutdown timed out`)), 1500)
    worker.child.stdin.end(JSON.stringify({ id: randomUUID(), cmd: 'quit' }) + '\n')
    await worker.done
    clearTimeout(timer)
  }
  return { send, openStream, dispose, get running() { return !!current }, get idle() { return current?.pending.size === 0 } }
}
