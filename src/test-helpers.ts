import { vi } from 'vitest'
import type { AgentTransport, TransportFactory, TransportHandlers } from './transport'

export function fakeTransports() {
  const connections: { url: string; token: string; maxBytes: number; handlers: TransportHandlers; start: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn<AgentTransport['send']>>; signal: AbortSignal }[] = []
  const factory: TransportFactory = async (url, token, maxBytes, handlers, signal) => {
    const connection = { url, token, maxBytes, handlers, signal, start: vi.fn(), close: vi.fn(), send: vi.fn<AgentTransport['send']>((_frame, onDispatch) => { onDispatch?.(); return Promise.resolve() }) }
    connections.push(connection)
    return connection
  }
  return { factory, connections }
}

export const readyFrame = { type: 'server_ready', protocolVersion: 1, connectionId: 'connection' } as const
