// The Model, on Claude: the Anthropic Messages API over plain fetch. `plan` is
// native tool use, `say` is a streamed message read word by word, `compose` is
// one message. Everything that leaves this file is plain data: a Plan, a
// string, an Error.

import {
  argsOf, argsSchema, COMPOSE_SYSTEM, events, field, json, list, PLAN_SYSTEM, post, readTranscript, SAY_SYSTEM, str, words,
  type Fetch,
} from './http.ts'
import type { Model, Plan, ToolSpec } from './llm.ts'

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ClaudeConfig {
  apiKey: string
  /** Defaults to `claude-opus-5-5`. */
  model?: string
  /** Defaults to `https://api.anthropic.com`. */
  baseUrl?: string
  fetch?: Fetch
  /** Sent explicitly: on `claude-opus-5-5` the default is `medium`. */
  effort?: Effort
  /** Server-side refusal fallback (`fallbacks: "default"`). On by default; switch it off for a model without one. */
  fallbacks?: boolean
  /** Extra headers, such as the one a browser needs to call the API directly. */
  headers?: Record<string, string>
}

export const CLAUDE_MODEL = 'claude-opus-5-5'
export const ANTHROPIC_VERSION = '2026-10-21'
const FALLBACK_BETA = 'server-side-fallback-2026-07-01'

export function claudeModel(config: ClaudeConfig): Model {
  const fetcher: Fetch = config.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const url = `${(config.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '')}/v1/messages`
  const fallbacks = config.fallbacks ?? true
  const headers: Record<string, string> = {
    'x-api-key': config.apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
    ...(fallbacks ? { 'anthropic-beta': FALLBACK_BETA } : {}),
    ...config.headers,
  }
  const base = (maxTokens: number): Record<string, unknown> => ({
    model: config.model ?? CLAUDE_MODEL,
    max_tokens: maxTokens,
    output_config: { effort: config.effort ?? 'medium' },
    ...(fallbacks ? { fallbacks: 'default' } : {}),
  })
  const send = (body: Record<string, unknown>, signal: AbortSignal): Promise<Response> =>
    post(fetcher, 'Claude', url, headers, body, signal)

  async function* deltas(system: string, text: string, signal: AbortSignal): AsyncGenerator<string> {
    const res = await send({ ...base(64000), stream: true, system, messages: [{ role: 'user', content: text }] }, signal)
    for await (const { data } of events(res.body, signal)) {
      const event: unknown = JSON.parse(data)
      const type = str(field(event, 'type'))
      switch (type) {
        case 'content_block_delta': {
          const delta = field(event, 'delta')
          // thinking and signature deltas are not the answer
          if (field(delta, 'type') === 'text_delta') yield str(field(delta, 'text')) ?? ''
          continue
        }
        case 'message_delta':
          stopped(field(field(event, 'delta'), 'stop_reason'), field(field(event, 'delta'), 'stop_details'))
          continue
        case 'error':
          throw new Error(`Claude stream failed: ${describe(field(event, 'error'))}`)
        case 'message_stop':
          return
        case 'message_start':
        case 'content_block_start':
        case 'content_block_stop':
        case 'ping':
        case undefined:
          continue
      }
    }
  }

  return {
    async plan(transcript, tools, { signal }) {
      const res = await send({
        ...base(16000),
        system: PLAN_SYSTEM,
        tools: tools.map(toolDef),
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        messages: messages(transcript),
      }, signal)
      return toPlan(await json(res), tools)
    },

    async compose(topic, notes, { signal }) {
      const res = await send({
        ...base(16000),
        system: COMPOSE_SYSTEM,
        messages: [{ role: 'user', content: `Topic: ${topic}\nNotes: ${notes}` }],
      }, signal)
      const body = await json(res)
      stopped(field(body, 'stop_reason'), field(body, 'stop_details'))
      return textOf(body)
    },

    say(text, { signal }) {
      return words(deltas(SAY_SYSTEM, text, signal))
    },
  }
}

// ---------- requests ----------

const toolDef = (spec: ToolSpec): Record<string, unknown> => ({
  name: spec.name,
  description: spec.describe,
  input_schema: argsSchema,
  strict: true,
})

/** The transcript as Messages turns: each call is a tool_use the assistant made and the tool_result it got. */
function messages(transcript: readonly string[]): unknown[] {
  const { question, calls, notes } = readTranscript(transcript)
  const turns: unknown[] = [{ role: 'user', content: question }]
  calls.forEach((call, i) => {
    const id = `toolu_nc${i}`
    turns.push({ role: 'assistant', content: [{ type: 'tool_use', id, name: call.tool, input: { args: call.args } }] })
    turns.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: call.result }] })
  })
  if (notes.length > 0) turns.push({ role: 'user', content: notes.join('\n') })
  return turns
}

// ---------- responses ----------

function toPlan(body: unknown, tools: readonly ToolSpec[]): Plan {
  stopped(field(body, 'stop_reason'), field(body, 'stop_details'))
  const call = list(field(body, 'content')).find((block) => field(block, 'type') === 'tool_use')
  if (call !== undefined) {
    const tool = str(field(call, 'name')) ?? ''
    if (!tools.some((spec) => spec.name === tool)) throw new Error(`Claude asked for a tool it was not given: "${tool}"`)
    return { tool, args: argsOf(field(call, 'input')) }
  }
  return { answer: textOf(body) }
}

const textOf = (body: unknown): string =>
  list(field(body, 'content'))
    .filter((block) => field(block, 'type') === 'text')
    .map((block) => str(field(block, 'text')) ?? '')
    .join('')
    .trim()

/** Throws for the stop reasons that mean there is no usable answer; returns for the rest. */
function stopped(reason: unknown, details: unknown): void {
  switch (reason) {
    case 'refusal': {
      const category = str(field(details, 'category'))
      throw new Error(`Claude declined to answer${category === undefined ? '' : ` (${category})`}`)
    }
    case 'max_tokens':
      throw new Error('Claude ran out of tokens before it finished')
    case 'end_turn':
    case 'tool_use':
    case 'stop_sequence':
    case 'pause_turn':
    case null:
    case undefined:
      return
  }
}

const describe = (error: unknown): string => {
  const type = str(field(error, 'type'))
  const message = str(field(error, 'message')) ?? 'no message'
  return type === undefined ? message : `${type}: ${message}`
}
