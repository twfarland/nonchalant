// The Model, on any OpenAI-compatible chat completions endpoint: OpenAI itself,
// or a local server (Ollama, vLLM, llama.cpp) by base URL. Same shape as
// claude.ts: native tool calls for `plan`, a streamed completion for `say`.

import {
  argsOf, argsSchema, COMPOSE_SYSTEM, events, field, json, list, PLAN_SYSTEM, post, readTranscript, SAY_SYSTEM, str, words,
  type Fetch,
} from './http.ts'
import type { Model, Plan, ToolSpec } from './llm.ts'

export interface OpenAiConfig {
  /** The model id the server knows, e.g. `llama3.2` on Ollama. */
  model: string
  /** Omit for a local server that takes none. */
  apiKey?: string
  /** Up to and including `/v1`; defaults to `https://api.openai.com/v1`. Ollama is `http://localhost:11434/v1`. */
  baseUrl?: string
  fetch?: Fetch
  headers?: Record<string, string>
}

export function openAiModel(config: OpenAiConfig): Model {
  const fetcher: Fetch = config.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const url = `${(config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`
  const headers: Record<string, string> = {
    ...(config.apiKey === undefined || config.apiKey === '' ? {} : { authorization: `Bearer ${config.apiKey}` }),
    ...config.headers,
  }
  const send = (body: Record<string, unknown>, signal: AbortSignal): Promise<Response> =>
    post(fetcher, 'The model server', url, headers, { model: config.model, ...body }, signal)

  async function* deltas(system: string, text: string, signal: AbortSignal): AsyncGenerator<string> {
    const res = await send({ stream: true, messages: [{ role: 'system', content: system }, { role: 'user', content: text }] }, signal)
    for await (const { data } of events(res.body, signal)) {
      if (data === '[DONE]') return
      const chunk: unknown = JSON.parse(data)
      const error = field(chunk, 'error')
      if (error !== undefined) throw new Error(`The model server's stream failed: ${str(field(error, 'message')) ?? 'no message'}`)
      for (const choice of list(field(chunk, 'choices'))) {
        const delta = field(choice, 'delta')
        refused(field(delta, 'refusal'))
        const content = str(field(delta, 'content'))
        if (content !== undefined) yield content
        finished(field(choice, 'finish_reason'))
      }
    }
  }

  return {
    async plan(transcript, tools, { signal }) {
      const res = await send({
        messages: messages(transcript),
        tools: tools.map(toolDef),
        tool_choice: 'auto',
        parallel_tool_calls: false,
      }, signal)
      return toPlan(await json(res), tools)
    },

    async compose(topic, notes, { signal }) {
      const res = await send({
        messages: [{ role: 'system', content: COMPOSE_SYSTEM }, { role: 'user', content: `Topic: ${topic}\nNotes: ${notes}` }],
      }, signal)
      const choice = list(field(await json(res), 'choices'))[0]
      refused(field(field(choice, 'message'), 'refusal'))
      finished(field(choice, 'finish_reason'))
      return (str(field(field(choice, 'message'), 'content')) ?? '').trim()
    },

    say(text, { signal }) {
      return words(deltas(SAY_SYSTEM, text, signal))
    },
  }
}

// ---------- requests ----------

const toolDef = (spec: ToolSpec): Record<string, unknown> => ({
  type: 'function',
  function: { name: spec.name, description: spec.describe, parameters: argsSchema },
})

/** The transcript as chat turns: each call is an assistant tool_call and the tool message that answered it. */
function messages(transcript: readonly string[]): unknown[] {
  const { question, calls, notes } = readTranscript(transcript)
  const turns: unknown[] = [{ role: 'system', content: PLAN_SYSTEM }, { role: 'user', content: question }]
  calls.forEach((call, i) => {
    const id = `call_nc${i}`
    turns.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id, type: 'function', function: { name: call.tool, arguments: JSON.stringify({ args: call.args }) } }],
    })
    turns.push({ role: 'tool', tool_call_id: id, content: call.result })
  })
  if (notes.length > 0) turns.push({ role: 'user', content: notes.join('\n') })
  return turns
}

// ---------- responses ----------

function toPlan(body: unknown, tools: readonly ToolSpec[]): Plan {
  const choice = list(field(body, 'choices'))[0]
  if (choice === undefined) throw new Error('The model server answered with no choices')
  const message = field(choice, 'message')
  refused(field(message, 'refusal'))
  // some local servers finish with "stop" even when they called a tool, so the
  // calls are read before the finish reason is
  const call = list(field(message, 'tool_calls'))[0]
  if (call !== undefined) {
    const tool = str(field(field(call, 'function'), 'name')) ?? ''
    if (!tools.some((spec) => spec.name === tool)) throw new Error(`The model asked for a tool it was not given: "${tool}"`)
    return { tool, args: argsOf(field(field(call, 'function'), 'arguments')) }
  }
  finished(field(choice, 'finish_reason'))
  return { answer: (str(field(message, 'content')) ?? '').trim() }
}

function refused(refusal: unknown): void {
  if (typeof refusal === 'string' && refusal !== '') throw new Error(`The model declined to answer: ${refusal}`)
}

/** Throws for the finish reasons that mean there is no usable answer; returns for the rest. */
function finished(reason: unknown): void {
  switch (reason) {
    case 'length':
      throw new Error('The model ran out of tokens before it finished')
    case 'content_filter':
      throw new Error('The model server filtered the answer')
    case 'stop':
    case 'tool_calls':
    case 'function_call':
    case null:
    case undefined:
      return
  }
}
