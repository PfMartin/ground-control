import { parseServerFrame, serializeClientFrame, type ClientFrame, type Frame } from './protocol'

export interface TransportHandlers {
  onOpen: () => void
  onClose: (code?: number) => void
  onError: () => void
  onProtocolError: (message: string) => void
  onFrame: (frame: Frame) => void
}
export interface AgentTransport {
  start(): void
  send(frame: ClientFrame, onDispatch?: () => boolean | void): Promise<void>
  close(): void
}
export type TransportFactory = (baseUrl: string, token: string, maxBytes: number, handlers: TransportHandlers, signal: AbortSignal) => Promise<AgentTransport>
export type DeliveryOutcome = 'not_sent' | 'rejected' | 'unknown'
export class DeliveryError extends Error {
  constructor(message: string, readonly outcome: DeliveryOutcome) { super(message) }
}

const MAX_EVENT_BYTES = 16 * 1024 * 1024
const DELIVERY_TIMEOUT = 30_000
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Decode SSE one line at a time, keeping a bounded byte buffer across chunks. */
class EventDecoder {
  private pieces: Uint8Array[] = []
  private lineBytes = 0
  private eventBytes = 0
  private data: string[] = []
  private skipLF = false
  constructor(private readonly onEvent: (data: string) => void) {}
  push(chunk: Uint8Array) {
    if (!chunk.length) return
    let start = 0
    if (this.skipLF) { if (chunk[0] === 10) start = 1; this.skipLF = false }
    for (let i = start; i < chunk.length; i++) {
      const byte = chunk[i]
      if (byte !== 10 && byte !== 13) continue
      this.add(chunk.subarray(start, i))
      this.finishLine()
      if (byte === 13) {
        if (i + 1 < chunk.length && chunk[i + 1] === 10) i++
        else if (i + 1 === chunk.length) this.skipLF = true
      }
      start = i + 1
    }
    this.add(chunk.subarray(start))
  }
  private add(part: Uint8Array) {
    if (!part.length) return
    this.lineBytes += part.length
    this.eventBytes += part.length
    if (this.eventBytes > MAX_EVENT_BYTES) throw new Error('Server event exceeds the 16 MiB limit.')
    this.pieces.push(part)
  }
  private finishLine() {
    const bytes = new Uint8Array(this.lineBytes)
    let position = 0
    for (const piece of this.pieces) { bytes.set(piece, position); position += piece.length }
    this.pieces = []; this.lineBytes = 0
    const line = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (!line) {
      if (this.data.length) this.onEvent(this.data.join('\n'))
      this.data = []; this.eventBytes = 0
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') this.data.push(value)
  }
  finish() {
    if (this.lineBytes || this.data.length) throw new Error('Event stream ended with an incomplete event.')
  }
}

/** Each stream owns one Pi session; command delivery is serialized. */
export const openPiTransport: TransportFactory = async (baseUrl, token, maxBytes, handlers, signal) => {
  const lifetime = new AbortController()
  let closed = false
  const abort = () => { closed = true; lifetime.abort() }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  let response: Response
  try {
    response = await fetch(new URL('sessions', baseUrl), {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: lifetime.signal,
    })
  } catch {
    signal.removeEventListener('abort', abort)
    if (signal.aborted) throw new DOMException('Connection cancelled', 'AbortError')
    throw new Error('Session request failed. Check the server URL, TLS, CORS, and allowed origin.')
  }
  if (signal.aborted) { signal.removeEventListener('abort', abort); lifetime.abort(); throw new DOMException('Connection cancelled', 'AbortError') }
  if (!response.ok || !response.body || !/^text\/event-stream(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) {
    lifetime.abort(); signal.removeEventListener('abort', abort)
    if (!response.ok) throw new Error(`Session request failed (HTTP ${response.status}). Check authentication and server configuration.`)
    throw new Error('Invalid event stream response.')
  }
  const body = response.body
  let started = false
  let sessionId: string | null = null
  let tail: Promise<void> = Promise.resolve()
  let deliveryFailed = false
  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', abort)
    lifetime.abort()
  }
  const pump = async () => {
    const reader = body.getReader()
    const decoder = new EventDecoder((raw) => {
      const frame = parseServerFrame(raw)
      if (!sessionId) {
        if (frame.type !== 'session' || typeof frame.sessionId !== 'string' || !SESSION_ID.test(frame.sessionId)) throw new Error('Invalid session event.')
        sessionId = frame.sessionId
        return
      }
      if (frame.type === 'session') throw new Error('Duplicate session event.')
      if (!closed) handlers.onFrame(frame)
    })
    try {
      while (!closed) {
        let result: ReadableStreamReadResult<Uint8Array>
        try { result = await reader.read() } catch {
          if (!closed && !lifetime.signal.aborted) { close(); handlers.onError() }
          return
        }
        if (result.done) {
          decoder.finish()
          if (!sessionId) throw new Error('Event stream ended before the session event.')
          if (!closed) { close(); handlers.onClose() }
          return
        }
        decoder.push(result.value)
      }
    } catch (error) {
      if (closed || lifetime.signal.aborted) return
      close()
      handlers.onProtocolError(error instanceof Error ? error.message : 'Invalid event stream.')
    } finally { reader.releaseLock() }
  }
  const deliver = async (serialized: string, onDispatch?: () => boolean | void) => {
    if (closed || !sessionId) throw new DeliveryError('Session is not open; command was not sent.', 'not_sent')
    const request = new AbortController()
    const cancel = () => request.abort()
    lifetime.signal.addEventListener('abort', cancel, { once: true })
    if (lifetime.signal.aborted) cancel()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (onDispatch?.() === false) throw new DeliveryError('Command expired before delivery.', 'not_sent')
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { request.abort(); reject(new DeliveryError('Command delivery timed out.', 'unknown')) }, DELIVERY_TIMEOUT)
      })
      const result = await Promise.race([fetch(new URL(`sessions/${encodeURIComponent(sessionId)}/commands`, baseUrl), {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: serialized,
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: request.signal,
      }), timeout])
      if (result.status !== 202) throw new DeliveryError(`Command request failed (HTTP ${result.status}).`, result.status >= 400 && result.status < 500 ? 'rejected' : 'unknown')
    } catch (error) {
      if (error instanceof DeliveryError) throw error
      throw new DeliveryError('Command delivery failed.', 'unknown')
    } finally {
      if (timer) clearTimeout(timer)
      lifetime.signal.removeEventListener('abort', cancel)
    }
  }
  return {
    start: () => { if (!started && !closed) { started = true; handlers.onOpen(); void pump() } },
    send: (frame, onDispatch) => {
      const serialized = serializeClientFrame(frame, maxBytes)
      const current = tail.then(async () => {
        if (deliveryFailed) throw new DeliveryError('Earlier delivery failed; command was not sent.', 'not_sent')
        try { await deliver(serialized, onDispatch) }
        catch (error) {
          if (!(error instanceof DeliveryError && error.message === 'Command expired before delivery.')) deliveryFailed = true
          throw error
        }
      })
      tail = current.catch(() => {})
      return current
    },
    close,
  }
}
