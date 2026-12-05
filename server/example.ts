import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export const DEMO_TOKEN = 'local-example-token'
export const DEMO_ORIGIN = 'http://127.0.0.1:5173'
export interface ExampleServer { server: Server; close: () => Promise<void> }
const MAX_BYTES = 131072
const MAX_CONNECTIONS = 20
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

type Active = { id: string; text: string; position: number; timer?: ReturnType<typeof setTimeout>; dialogId?: string; started: boolean }
interface Session { origin: string | undefined; response: ServerResponse; command: (raw: string) => void; close: () => void }

/** A loopback-only protocol demonstration, not an AI backend or production service. */
export function createExampleServer(port = 8787, origin = DEMO_ORIGIN, token = DEMO_TOKEN): ExampleServer {
  const sessions = new Map<string, Session>()
  let shuttingDown = false
  const makeSession = (id: string, response: ServerResponse, requestOrigin: string | undefined): Session => {
    let active: Active | null = null
    let closed = false
    const send = (frame: object) => {
      if (closed) return
      const data = `data: ${JSON.stringify(frame)}\n\n`
      if (response.writableLength + Buffer.byteLength(data) > MAX_OUTPUT_BYTES) { close(); return }
      response.write(data)
    }
    const heartbeat = setInterval(() => { if (!closed && response.writableLength + 13 <= MAX_OUTPUT_BYTES) response.write(': keepalive\n\n') }, 15_000)
    heartbeat.unref()
    const finish = (run: Active, aborted: boolean) => {
      if (active !== run) return
      if (run.timer) clearTimeout(run.timer)
      if (run.started) send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: run.text.slice(0, run.position) }], stopReason: aborted ? 'aborted' : 'stop' } })
      send({ type: 'agent_end', willRetry: false }); send({ type: 'agent_settled', aborted }); active = null
    }
    const startResponse = (run: Active, text: string) => {
      if (active !== run) return
      run.text = text; run.started = true
      send({ type: 'message_start', message: { role: 'assistant', content: [] } })
      const chunk = () => {
        if (active !== run || closed) return
        if (run.position >= run.text.length) {
          send({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: run.text } })
          finish(run, false); return
        }
        const delta = run.text.slice(run.position, run.position + 12); run.position += delta.length
        send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } })
        run.timer = setTimeout(chunk, 30)
      }
      chunk()
    }
    const close = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      if (active?.timer) clearTimeout(active.timer)
      active = null; sessions.delete(id)
      response.end()
    }
    response.once('close', close)
    response.on('error', close)
    const command = (raw: string) => {
      let value: unknown
      try { value = JSON.parse(raw) } catch { send({ type: 'server_error', code: 'INVALID_COMMAND' }); return }
      if (!value || typeof value !== 'object' || Array.isArray(value)) { send({ type: 'server_error', code: 'INVALID_COMMAND' }); return }
      const command = value as Record<string, unknown>
      if (typeof command.id !== 'string' || !command.id || command.id.length > 128) { send({ type: 'server_error', code: 'INVALID_COMMAND' }); return }
      const commandId = command.id
      const keys = Object.keys(command)
      if (command.type === 'extension_ui_response') {
        const valid = keys.length === 3 && active?.dialogId === commandId && (typeof command.confirmed === 'boolean' || command.cancelled === true)
        if (!valid || !active) { send({ type: 'server_error', code: 'INVALID_COMMAND' }); return }
        const run = active; run.dialogId = undefined
        startResponse(run, `**Dialog result:** ${command.cancelled === true ? 'cancelled' : command.confirmed ? 'confirmed' : 'declined'}\n\n_This is a local demo, not an AI response._`); return
      }
      if (command.type === 'prompt' && keys.length === 3 && typeof command.message === 'string' && command.message.length > 0 && command.message.length <= MAX_BYTES) {
        if (active) { send({ type: 'response', command: 'prompt', id: commandId, success: false, error: 'Agent is busy.' }); return }
        const input = command.message
        const run: Active = { id: commandId, text: '', position: 0, started: false }; active = run
        send({ type: 'response', command: 'prompt', id: commandId, success: true, data: { disposition: 'started' } })
        send({ type: 'agent_start' }); send({ type: 'message_start', message: { role: 'user', content: input } }); send({ type: 'message_end', message: { role: 'user', content: input } })
        if (input === '/demo-dialog') {
          run.dialogId = randomUUID()
          send({ type: 'extension_ui_request', id: run.dialogId, method: 'confirm', title: 'Example extension dialog', message: 'Would you like to confirm this demonstration?' })
        } else startResponse(run, `**Example response**\n\nYou said:\n\n${input}\n\n_This is a local demo, not an AI response._`)
        return
      }
      if (command.type === 'abort' && keys.length === 2) { if (active) finish(active, true); send({ type: 'response', command: 'abort', id: commandId, success: true }); return }
      if (command.type === 'new_session' && keys.length === 2) {
        if (active) send({ type: 'response', command: 'new_session', id: commandId, success: false, error: 'Agent is busy.' })
        else send({ type: 'response', command: 'new_session', id: commandId, success: true, data: { cancelled: false } })
        return
      }
      send({ type: 'server_error', code: 'INVALID_COMMAND' })
    }
    const session = { origin: requestOrigin, response, command, close }
    sessions.set(id, session)
    send({ type: 'session', sessionId: id })
    send({ type: 'server_ready', protocolVersion: 1, connectionId: randomUUID() })
    return session
  }
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const path = new URL(request.url ?? '/', 'http://example.invalid').pathname
    const create = path === '/sessions'
    const match = /^\/sessions\/([0-9a-f-]{36})\/commands$/.exec(path)
    if (!create && !match) { response.writeHead(404).end(); request.resume(); return }
    const requestOrigin = request.headers.origin
    if (requestOrigin && requestOrigin !== origin) { response.writeHead(403).end(); request.resume(); return }
    if (requestOrigin) { response.setHeader('Access-Control-Allow-Origin', requestOrigin); response.setHeader('Vary', 'Origin') }
    if (request.method === 'OPTIONS' && requestOrigin) { response.writeHead(204, { 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' }).end(); return }
    if (request.method !== 'POST') { response.writeHead(405, { Allow: 'POST, OPTIONS' }).end(); request.resume(); return }
    if (shuttingDown) { response.writeHead(503).end(); request.resume(); return }
    if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); request.resume(); return }
    if (create) {
      if ((request.headers['content-length'] && request.headers['content-length'] !== '0') || request.headers['transfer-encoding']) { response.writeHead(400).end(); request.resume(); return }
      if (sessions.size >= MAX_CONNECTIONS) { response.writeHead(503).end(); return }
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store, no-transform', 'X-Accel-Buffering': 'no' })
      makeSession(randomUUID(), response, requestOrigin)
      return
    }
    const id = match![1]; const session = sessions.get(id)
    if (!session || session.origin !== requestOrigin) { response.writeHead(404).end(); request.resume(); return }
    if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers['content-type'] ?? '')) { response.writeHead(415).end(); request.resume(); return }
    const chunks: Buffer[] = []; let size = 0
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const data = chunk as Buffer; size += data.length
      if (size > MAX_BYTES) { response.writeHead(413).end(); request.resume(); return }
      chunks.push(data)
    }
    if (sessions.get(id) !== session) { response.writeHead(404).end(); return }
    session.command(Buffer.concat(chunks).toString('utf8'))
    response.writeHead(202, { 'Cache-Control': 'no-store' }).end()
  }
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => { if (!response.destroyed) { if (!response.headersSent) response.writeHead(500); response.end() } })
  })
  server.listen(port, '127.0.0.1')
  return { server, close: async () => {
    shuttingDown = true
    for (const session of sessions.values()) session.close()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  } }
}
