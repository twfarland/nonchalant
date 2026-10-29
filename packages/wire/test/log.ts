// The host process the M4 model describes (spec/quint/wire.qnt): a log that
// each client cast `add` appends its id to (a host-local add appends 0), a
// `get` call answering the log's length, and casts that crash or end it.
// The view is how tests see the host side without looking the process up
// (which would spawn one).

import type { Call, Cast, Definition, Proc } from '@nonchalant/core'

export type LogState = { log: number[] }

export type LogMsg =
  | Cast<{ type: 'add'; id: number }>
  | Cast<{ type: 'crash' }>
  | Cast<{ type: 'stop' }>
  | Call<{ type: 'get' }, number>

export type Logs = { log: Definition<LogState, LogMsg, void> }

export interface HostView {
  alive: boolean
  log: number[]
  /** the client cast ids every instance received, in order */
  received: number[]
}

export const hostView = (): HostView => ({ alive: false, log: [], received: [] })

export const logProc = (view: HostView): Proc<LogState, LogMsg, void> => async function* (self) {
  let log: number[] = []
  view.alive = true
  view.log = log
  try {
    yield { log }
    for await (const msg of self) {
      switch (msg.type) {
        case 'add':
          log = [...log, msg.id]
          view.log = log
          if (msg.id > 0) view.received = [...view.received, msg.id]
          break
        case 'crash':
          throw new Error('crash')
        case 'stop':
          return
        case 'get':
          msg.reply(log.length)
          continue
      }
      yield { log }
    }
  } finally {
    view.alive = false
  }
}
