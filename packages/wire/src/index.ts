// @nonchalant/wire — protocol rev 3 (docs/PROTOCOL.md): eight ops carrying
// state patches of plain data, never markup, never code. Isomorphic, DOM-free.
// The conformance vectors under spec/vectors/ are the cross-language contract.

export { encode, decodeClient, decodeHost, PROTOCOL } from './protocol.ts'
export type { ClientMsg, HostMsg } from './protocol.ts'
export { memoryPair } from './transport.ts'
export type { Transport, TransportHandlers, MemoryLink, MemoryPairOpts, LinkEnd } from './transport.ts'
export { expose } from './host.ts'
export { retryable } from './screen.ts'
export type { Exposable, ExposeOpts, Rate } from './host.ts'
export { connect, WireError } from './client.ts'
export type { Connection, ConnectOpts } from './client.ts'
export { webSocketTransport, broadcastChannelTransport, portTransport, workerEndpoint } from './transports.ts'
export type { WebSocketTransportOpts, MessageEndpoint } from './transports.ts'
