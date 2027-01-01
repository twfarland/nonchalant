// Host-side message screening, as one pure pipeline: shape check, then the
// gateway's admit, then principal namespacing. One malformed message from one
// client must not be able to crash a process every other client is watching.

import type { Json } from '@nonchalant/core'
import type { Exposable } from './host.ts'
import { isRecord } from './protocol.ts'

/** An error as the wire carries it: its message, and the id of the call it rejects if any. */
export const errorJson = (e: unknown, id?: number): Json => {
  const base: { message: string; id?: number } = { message: e instanceof Error ? e.message : String(e) }
  if (id !== undefined) base.id = id
  return base as Json
}

/**
 * A refusal that may pass if asked again later, as a rate limit's does. A
 * lookup refused with one raises with `retry: true`, and the reference client
 * looks up again after a backoff instead of waiting for a reconnect.
 */
export const retryable = (message: string): Error => Object.assign(new Error(message), { retry: true })

/** A refused lookup as the wire carries it: errorJson, plus `retry: true` when the refusal was retryable. */
export const refusalJson = (e: unknown): Json => {
  const base = errorJson(e) as { [key: string]: Json }
  return e instanceof Error && (e as { retry?: unknown }).retry === true ? { ...base, retry: true } : base
}

/**
 * A string `callId` moved into `principal`'s namespace. The JSON pair is
 * injective: no principal and id can recombine into another's.
 */
export const namespaceCallId = (msg: Json, principal: string | undefined): Json =>
  principal !== undefined && isRecord(msg) && typeof msg['callId'] === 'string'
    ? { ...msg, callId: JSON.stringify([principal, msg['callId']]) }
    : msg

/** How a client message arrived: as a cast (no answer) or a call (answered once). */
export type Op = 'cast' | 'call'

/** The call types `gate` declares for `name`, if it declares any; an inherited key (`__proto__`) declares nothing. */
const declaredCalls = (gate: Pick<Exposable, 'calls'>, name: string): readonly string[] | undefined => {
  const calls = gate.calls
  if (calls === undefined || !Object.hasOwn(calls, name)) return undefined
  const list = calls[name]
  return Array.isArray(list) ? list : undefined
}

/** The message to deliver to the process `gate` looked up under `name`, or an Error saying why not. */
export function screen(msg: unknown, name: string, op: Op, gate: Pick<Exposable, 'admit' | 'principal' | 'calls'>): Json | Error {
  if (!isRecord(msg) || typeof msg['type'] !== 'string') return new Error('invalid message: expected an object with a string type')
  const calls = declaredCalls(gate, name)
  if (calls !== undefined && calls.includes(msg['type']) !== (op === 'call'))
    return new Error(op === 'call' ? 'message refused: not a call' : 'message refused: a call member cannot be cast')
  let admitted: Json | undefined = msg as Json
  try {
    if (gate.admit !== undefined) admitted = gate.admit(name, msg as { type: string } & { [key: string]: Json }, { op })
  } catch {
    admitted = undefined
  }
  if (admitted === undefined) return new Error('message refused')
  return namespaceCallId(admitted, gate.principal)
}
