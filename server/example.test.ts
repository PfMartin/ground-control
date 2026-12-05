// @vitest-environment node
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { openPiTransport, type AgentTransport } from '../src/transport'
import type { Frame } from '../src/protocol'
import { createExampleServer, DEMO_ORIGIN, DEMO_TOKEN } from './example'

const waitFor = async (frames: Frame[], predicate: (frame: Frame) => boolean): Promise<Frame> => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const index = frames.findIndex(predicate)
    if (index >= 0) return frames.splice(index, 1)[0]
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for example event')
}

describe('example Pi SSE backend', () => {
  it('authenticates requests, isolates streams, and runs prompts, dialogs, abort and reset', async () => {
    const example = createExampleServer(0)
    await once(example.server, 'listening')
    const address = example.server.address()
    if (!address || typeof address === 'string') throw new Error('No TCP address')
    const base = `http://127.0.0.1:${address.port}/`
    const headers = { Origin: DEMO_ORIGIN, Authorization: `Bearer ${DEMO_TOKEN}` }
    const frames: Frame[] = []; const secondFrames: Frame[] = []
    let one: AgentTransport | undefined; let two: AgentTransport | undefined
    try {
      expect((await fetch(`${base}sessions`, { method: 'POST', headers: { ...headers, Authorization: 'Bearer wrong' } })).status).toBe(401)
      expect((await fetch(`${base}sessions`, { method: 'POST', headers: { ...headers, Origin: 'https://evil.test' } })).status).toBe(403)
      const preflight = await fetch(`${base}sessions`, { method: 'OPTIONS', headers: { Origin: DEMO_ORIGIN, 'Access-Control-Request-Method': 'POST' } })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe(DEMO_ORIGIN)
      const connect = (events: Frame[]) => openPiTransport(base, DEMO_TOKEN, 131072, {
        onOpen() {}, onClose() {}, onError() { throw new Error('stream error') }, onProtocolError(message) { throw new Error(message) }, onFrame(frame) { events.push(frame) },
      }, new AbortController().signal)
      one = await connect(frames); two = await connect(secondFrames); one.start(); two.start()
      await waitFor(frames, (frame) => frame.type === 'server_ready')
      await waitFor(secondFrames, (frame) => frame.type === 'server_ready')
      await one.send({ type: 'prompt', id: 'p', message: '**hello**' })
      expect(await waitFor(frames, (frame) => frame.type === 'response' && frame.id === 'p')).toMatchObject({ success: true, data: { disposition: 'started' } })
      await waitFor(frames, (frame) => frame.type === 'agent_settled')
      const updates = frames.filter((frame) => frame.type === 'message_update').map((frame) => frame.assistantMessageEvent as Record<string, unknown>)
      expect(updates.filter((event) => event.type === 'text_delta').map((event) => event.delta).join('')).toContain('**hello**')
      expect(secondFrames.some((frame) => frame.id === 'p')).toBe(false)
      await one.send({ type: 'prompt', id: 'dialog-prompt', message: '/demo-dialog' })
      const dialog = await waitFor(frames, (frame) => frame.type === 'extension_ui_request')
      expect(dialog).toMatchObject({ method: 'confirm' })
      await one.send({ type: 'extension_ui_response', id: dialog.id as string, confirmed: false })
      await waitFor(frames, (frame) => frame.type === 'agent_settled')
      await one.send({ type: 'prompt', id: 'long', message: 'x'.repeat(1000) })
      await waitFor(frames, (frame) => frame.type === 'agent_start')
      await one.send({ type: 'abort', id: 'stop' })
      expect(await waitFor(frames, (frame) => frame.type === 'response' && frame.id === 'stop')).toMatchObject({ success: true })
      await one.send({ type: 'new_session', id: 'reset' })
      expect(await waitFor(frames, (frame) => frame.id === 'reset')).toMatchObject({ success: true, data: { cancelled: false } })
      await one.send({ type: 'abort', id: 'unknown', unexpected: true } as never)
      expect(await waitFor(frames, (frame) => frame.type === 'server_error')).toMatchObject({ code: 'INVALID_COMMAND' })
      expect(() => one!.send({ type: 'prompt', id: 'huge', message: 'x'.repeat(131073) })).toThrow()
    } finally { one?.close(); two?.close(); await example.close() }
  })
  it('enforces session origin, body size, and invalidates closed streams', async () => {
    const example = createExampleServer(0); await once(example.server, 'listening')
    const address = example.server.address() as { port: number }; const base = `http://127.0.0.1:${address.port}/`
    const headers = { Origin: DEMO_ORIGIN, Authorization: `Bearer ${DEMO_TOKEN}` }
    const abort = new AbortController()
    try {
      const stream = await fetch(`${base}sessions`, { method: 'POST', headers, signal: abort.signal })
      const reader = stream.body!.getReader()
      const result = await reader.read()
      const match = /"sessionId":"([^"]+)"/.exec(new TextDecoder().decode(result.value))
      if (!match) throw new Error('Missing session id')
      const url = `${base}sessions/${match[1]}/commands`
      expect((await fetch(url, { method: 'POST', headers: { Authorization: headers.Authorization, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(404)
      expect((await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: 'x'.repeat(131073) })).status).toBe(413)
      abort.abort(); await reader.cancel().catch(() => {})
      let status = 202
      for (let i = 0; i < 50 && status !== 404; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        status = (await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}' })).status
      }
      expect(status).toBe(404)
    } finally { abort.abort(); await example.close() }
  })
})
