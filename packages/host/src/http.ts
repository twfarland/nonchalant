// The HTTP face: GET /schema, everything else to the app's own handlers (a 404
// on a server the host made), and the upgrade gate (path, then origin, then
// authorization) a WebSocket must pass.

import type { IncomingMessage, RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { PROTOCOL } from '@nonchalant/wire'
import type { OriginPolicy } from './types.ts'

export type UpgradeStatus = 400 | 401 | 403 | 404 | 500

/** The request target's path, or null when it is not a URL at all (`http://[`): the parser passes such targets on. */
export const pathnameOf = (request: IncomingMessage): string | null => {
  try {
    return new URL(request.url ?? '/', 'http://localhost').pathname
  } catch {
    return null
  }
}

const REASONS: Record<UpgradeStatus, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  500: 'Internal Server Error',
}

/** The raw response that refuses an upgrade: the socket has not become a WebSocket, so it still speaks HTTP. */
export const refusal = (status: UpgradeStatus): string =>
  `HTTP/1.1 ${status} ${REASONS[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`

export const rejectUpgrade = (socket: Duplex, status: UpgradeStatus): void => {
  if (socket.destroyed) return
  socket.write(refusal(status))
  socket.destroy()
}

/** The ws:// URL for a bound address; an IPv6 literal needs brackets to sit before a port. */
export const wsUrl = (address: AddressInfo, path: string): string =>
  `ws://${address.address.includes(':') ? `[${address.address}]` : address.address}:${address.port}${path}`

/**
 * An origin served from this machine: a loopback host on any port. A
 * DNS-rebinding page keeps its own hostname as its origin, so it never
 * passes this even when its name resolves to 127.0.0.1.
 */
export const loopbackOrigin = (origin: string): boolean => {
  try {
    const { protocol, hostname } = new URL(origin)
    return (protocol === 'http:' || protocol === 'https:') &&
      (hostname === 'localhost' || hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname))
  } catch {
    return false
  }
}

/**
 * An array policy is an exact allowlist, so a client that sends no Origin
 * fails it. With no policy, a browser page may connect only from a loopback
 * origin; a client that sends no Origin (not a browser) is let through.
 */
export const originAllowed = async (
  policy: readonly string[] | OriginPolicy | undefined,
  origin: string | undefined,
  request: IncomingMessage,
): Promise<boolean> =>
  policy === undefined
    ? origin === undefined || loopbackOrigin(origin)
    : typeof policy === 'function'
      ? await policy(origin, request)
      : origin !== undefined && policy.includes(origin)

/** Why an upgrade is refused, or undefined to accept it. The first failing check decides: target, path, origin, authorization. */
export async function screenUpgrade(
  request: IncomingMessage,
  path: string,
  policy: readonly string[] | OriginPolicy | undefined,
  authorize: (request: IncomingMessage) => Promise<boolean>,
): Promise<UpgradeStatus | undefined> {
  const pathname = pathnameOf(request)
  if (pathname === null) return 400
  if (pathname !== path) return 404
  const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined
  if (!await originAllowed(policy, origin, request)) return 403
  if (!await authorize(request)) return 401
  return undefined
}

export const notFound: RequestListener = (_req, res) => {
  res.statusCode = 404
  res.end()
}

/** GET /schema serves the name whitelist and a throwing authorize is a 500; any other request, a target that is not a URL included, goes to `otherwise`. */
export const schemaRoute = (
  names: readonly string[],
  authorize: (request: IncomingMessage) => Promise<boolean>,
  otherwise: RequestListener = notFound,
): RequestListener => (req, res) => {
  if (req.method !== 'GET' || pathnameOf(req) !== '/schema') {
    otherwise(req, res)
    return
  }
  void (async () => {
    if (!await authorize(req)) {
      res.statusCode = 401
      res.end()
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ protocol: PROTOCOL, names }))
  })().catch(() => {
    res.statusCode = 500
    res.end()
  })
}
