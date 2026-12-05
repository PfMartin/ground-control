import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeliveryError, openPiTransport, type TransportHandlers } from './transport'

const sessionId = 'c11a6f2b-aa1e-4163-9a9f-e4a3ae155fe9'
function handlers(): TransportHandlers { return { onOpen: vi.fn(), onClose: vi.fn(), onError: vi.fn(), onFrame: vi.fn(), onProtocolError: vi.fn() } }
function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
  const response = new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
  const push = (text: string) => controller.enqueue(new TextEncoder().encode(text))
  return { response, controller, push }
}
const session = `data: ${JSON.stringify({ type: 'session', sessionId })}\n\n`
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('browser Pi SSE transport', () => {
  it('uses authenticated POSTs, handles fragmented events and preserves path prefixes', async () => {
    const source = stream()
    const fetch = vi.fn().mockResolvedValueOnce(source.response).mockResolvedValue(new Response(null, { status: 202 }))
    vi.stubGlobal('fetch', fetch)
    const events = handlers(); const abort = new AbortController()
    const adapter = await openPiTransport('https://example.test/proxy/', 'private-token', 1024, events, abort.signal)
    const [url, options] = fetch.mock.calls[0]
    expect(url.toString()).toBe('https://example.test/proxy/sessions')
    expect(options).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer private-token' }, credentials: 'omit', cache: 'no-store', redirect: 'error' })
    expect(options).not.toHaveProperty('body')
    source.push(session + ': keepalive\r\n\r\n')
    const bytes = new TextEncoder().encode('data: {"type":"server_ready",\r\ndata: "protocolVersion":1,"text":"😀"}\r\n\r\n')
    for (const byte of bytes) source.controller.enqueue(Uint8Array.of(byte))
    expect(events.onFrame).not.toHaveBeenCalled()
    adapter.start()
    await vi.waitFor(() => expect(events.onFrame).toHaveBeenCalledOnce())
    expect(events.onOpen).toHaveBeenCalledOnce()
    expect(events.onFrame).toHaveBeenCalledWith({ type: 'server_ready', protocolVersion: 1, text: '😀' })
    await adapter.send({ type: 'prompt', id: 'a', message: 'hi' })
    const [commandUrl, command] = fetch.mock.calls[1]
    expect(commandUrl.toString()).toBe(`https://example.test/proxy/sessions/${sessionId}/commands`)
    expect(command).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer private-token', 'Content-Type': 'application/json' }, credentials: 'omit', cache: 'no-store', redirect: 'error' })
    expect(JSON.parse(command.body)).toEqual({ type: 'prompt', id: 'a', message: 'hi' })
    adapter.close()
  })
  it('rejects auth failures, invalid content types and cancelled opening', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })))
    await expect(openPiTransport('http://127.0.0.1/', 'secret', 100, handlers(), new AbortController().signal)).rejects.toThrow('HTTP 401')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('oops', { status: 200, headers: { 'Content-Type': 'text/html' } })))
    await expect(openPiTransport('http://127.0.0.1/', 'secret', 100, handlers(), new AbortController().signal)).rejects.toThrow('Invalid event stream')
    const abort = new AbortController(); abort.abort()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('cancelled')))
    await expect(openPiTransport('http://127.0.0.1/', 'secret', 100, handlers(), abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
  it.each([
    ['invalid session', 'data: {"type":"session","sessionId":"bad"}\n\n'],
    ['early frame', 'data: {"type":"server_ready"}\n\n'],
    ['bad JSON', `${session}data: {bad\n\n`],
    ['duplicate session', session + session],
    ['truncated event', `${session}data: {"type":"unfinished"}`],
  ])('reports %s as a protocol error', async (_label, payload) => {
    const source = stream(); vi.stubGlobal('fetch', vi.fn().mockResolvedValue(source.response))
    const events = handlers(); const adapter = await openPiTransport('https://example.test/', 'secret', 1024, events, new AbortController().signal)
    adapter.start(); source.push(payload); source.controller.close()
    await vi.waitFor(() => expect(events.onProtocolError).toHaveBeenCalledOnce())
    expect(events.onClose).not.toHaveBeenCalled()
  })
  it('bounds event bytes and reports an oversized stream', async () => {
    const source = stream(); vi.stubGlobal('fetch', vi.fn().mockResolvedValue(source.response))
    const events = handlers(); const adapter = await openPiTransport('https://example.test/', 'secret', 1024, events, new AbortController().signal)
    adapter.start(); source.push(session); source.controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1).fill(97))
    await vi.waitFor(() => expect(events.onProtocolError).toHaveBeenCalledWith(expect.stringContaining('16 MiB')))
  })
  it('serializes requests and classifies rejection versus uncertain delivery', async () => {
    const source = stream()
    let complete!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => { complete = resolve })
    const fetch = vi.fn().mockResolvedValueOnce(source.response).mockReturnValueOnce(pending).mockResolvedValueOnce(new Response(null, { status: 413 }))
    vi.stubGlobal('fetch', fetch)
    const events = handlers(); const adapter = await openPiTransport('https://example.test/', 'secret', 1024, events, new AbortController().signal)
    adapter.start(); source.push(session + 'data: {"type":"server_ready"}\n\n')
    await vi.waitFor(() => expect(events.onFrame).toHaveBeenCalled())
    const first = adapter.send({ type: 'prompt', id: 'a', message: 'hi' })
    const second = adapter.send({ type: 'abort', id: 'b' })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    complete(new Response(null, { status: 202 })); await first
    await expect(second).rejects.toMatchObject({ outcome: 'rejected' })
    const third = adapter.send({ type: 'abort', id: 'c' })
    await expect(third).rejects.toMatchObject({ outcome: 'not_sent' })
    expect(fetch).toHaveBeenCalledTimes(3)
    adapter.close()
  })
  it('skips an expired queued dialog without blocking later commands', async () => {
    const source = stream(); let complete!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => { complete = resolve })
    const fetch = vi.fn().mockResolvedValueOnce(source.response).mockReturnValueOnce(pending).mockResolvedValue(new Response(null, { status: 202 }))
    vi.stubGlobal('fetch', fetch)
    const events = handlers(); const adapter = await openPiTransport('https://example.test/', 'secret', 1024, events, new AbortController().signal)
    adapter.start(); source.push(session + 'data: {"type":"server_ready"}\n\n')
    await vi.waitFor(() => expect(events.onFrame).toHaveBeenCalled())
    const first = adapter.send({ type: 'prompt', id: 'a', message: 'hi' })
    const expired = adapter.send({ type: 'extension_ui_response', id: 'dialog', confirmed: true }, () => false)
    const rejected = expect(expired).rejects.toMatchObject({ outcome: 'not_sent' })
    const last = adapter.send({ type: 'abort', id: 'b' })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    complete(new Response(null, { status: 202 }))
    await first; await rejected; await last
    expect(fetch).toHaveBeenCalledTimes(3)
    adapter.close()
  })
  it('reports EOF once and ignores intentional abort', async () => {
    const source = stream(); vi.stubGlobal('fetch', vi.fn().mockResolvedValue(source.response))
    const events = handlers(); const abort = new AbortController()
    const adapter = await openPiTransport('https://example.test/', 'secret', 1024, events, abort.signal)
    adapter.start(); source.push(session); source.controller.close()
    await vi.waitFor(() => expect(events.onClose).toHaveBeenCalledOnce())
    abort.abort(); adapter.close()
    expect(events.onError).not.toHaveBeenCalled()
    expect(events.onClose).toHaveBeenCalledOnce()
    const source2 = stream(); vi.stubGlobal('fetch', vi.fn().mockResolvedValue(source2.response))
    const events2 = handlers(); const abort2 = new AbortController()
    const adapter2 = await openPiTransport('https://example.test/', 'secret', 1024, events2, abort2.signal)
    adapter2.start(); source2.push(session); abort2.abort(); source2.controller.close()
    await Promise.resolve(); await Promise.resolve()
    expect(events2.onClose).not.toHaveBeenCalled()
    expect(events2.onProtocolError).not.toHaveBeenCalled()
  })
  it('times out a stalled delivery without sending queued commands', async () => {
    const source = stream(); const fetch = vi.fn().mockResolvedValueOnce(source.response).mockReturnValue(new Promise(() => {}))
    vi.stubGlobal('fetch', fetch)
    const events = handlers(); const adapter = await openPiTransport('https://example.test/', 'secret', 1024, events, new AbortController().signal)
    adapter.start(); source.push(session + 'data: {"type":"server_ready"}\n\n')
    await vi.waitFor(() => expect(events.onFrame).toHaveBeenCalled())
    vi.useFakeTimers()
    const first = adapter.send({ type: 'prompt', id: 'a', message: 'hi' }); const rejected = expect(first).rejects.toMatchObject({ outcome: 'unknown' })
    const second = adapter.send({ type: 'abort', id: 'b' }); const notSent = expect(second).rejects.toBeInstanceOf(DeliveryError)
    await vi.advanceTimersByTimeAsync(30_000)
    await rejected; await notSent
    expect(fetch).toHaveBeenCalledTimes(2)
    adapter.close()
  })
})
