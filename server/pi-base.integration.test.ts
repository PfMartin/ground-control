// @vitest-environment node
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { describe, expect, it } from 'vitest'
import { openPiTransport, type AgentTransport } from '../src/transport'
import { ChatController } from '../src/controller'
import type { Frame } from '../src/protocol'

const backend = process.env.PI_SSE_INTEGRATION_URL
const token = process.env.PI_SSE_INTEGRATION_TOKEN ?? '0123456789abcdef-secret'

describe.skipIf(!backend)('real pi-base SSE transport integration', () => {
  it('handles a startup dialog and streams a prompt through a path-prefix proxy', async () => {
    const proxy = createServer((incoming, outgoing) => {
      const target = new URL((incoming.url ?? '/').replace(/^\/pi\//, '/'), backend)
      const upstream = httpRequest(target, { method: incoming.method, headers: { ...incoming.headers, host: target.host } }, (response) => {
        outgoing.writeHead(response.statusCode ?? 500, response.headers)
        response.pipe(outgoing)
      })
      upstream.on('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end() })
      outgoing.on('close', () => upstream.destroy())
      incoming.pipe(upstream)
    })
    proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening')
    const port = (proxy.address() as { port: number }).port
    const frames: Frame[] = []
    let error = ''
    let client: AgentTransport | undefined
    let controller: ChatController | undefined
    const next = async (predicate: (frame: Frame) => boolean) => {
      for (let i = 0; i < 500; i++) {
        if (error) throw new Error(error)
        const index = frames.findIndex(predicate)
        if (index >= 0) return frames.splice(index, 1)[0]
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error('Timed out waiting for Pi event')
    }
    try {
      client = await openPiTransport(`http://127.0.0.1:${port}/pi/`, token, 131072, {
        onOpen() {}, onClose() {}, onError() { error = 'stream failed' }, onProtocolError(message) { error = message }, onFrame(frame) { frames.push(frame) },
      }, new AbortController().signal)
      client.start()
      expect(await next((frame) => frame.type === 'extension_ui_request')).toMatchObject({ id: 'startup-dialog', method: 'confirm' })
      await client.send({ type: 'extension_ui_response', id: 'startup-dialog', confirmed: true })
      await next((frame) => frame.type === 'server_ready')
      await client.send({ type: 'prompt', id: 'p1', message: 'hello' })
      expect(await next((frame) => frame.type === 'response' && frame.id === 'p1')).toMatchObject({ success: true })
      expect(await next((frame) => frame.type === 'message_update')).toMatchObject({ assistantMessageEvent: { delta: 'hello 😀\u2028world' } })
      await next((frame) => frame.type === 'agent_settled')
      client.close()

      controller = new ChatController(null)
      const backendId = controller.getSnapshot().data.selectedBackendId!
      controller.updateBackend(backendId, 'Integration', `http://127.0.0.1:${port}/pi/`)
      await controller.connect(token)
      const wait = async (condition: () => boolean) => {
        for (let i = 0; i < 500; i++) {
          if (condition()) return
          if (controller?.getSnapshot().status === 'error') throw new Error(controller.getSnapshot().notice ?? 'Controller error')
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        throw new Error('Timed out waiting for controller')
      }
      await wait(() => controller!.getSnapshot().dialogs.length === 1)
      expect(controller.replyDialog('startup-dialog', { confirmed: true })).toBe(true)
      await wait(() => controller!.getSnapshot().canSend)
      expect(controller.send('hello')).toBe(true)
      await wait(() => controller!.getSnapshot().data.conversations[backendId]?.[0]?.status === 'complete' && controller!.getSnapshot().canSend)
    } finally {
      controller?.disconnect()
      client?.close()
      proxy.closeAllConnections()
      await new Promise<void>((resolve, reject) => proxy.close((error) => error ? reject(error) : resolve()))
    }
  }, 15000)
})
