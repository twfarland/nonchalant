// The real adapters, with no network and no key: every response is a fixture
// under ./fixtures (hand-written to each API's documented format, not
// recorded), served by a fetch the test passes in. A stream is served in small
// uneven chunks so events and words straddle reads.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { spawn } from '@nonchalant/core'
import { durable, memoryStore } from '@nonchalant/durable'
import { agent, initialAgent, SPECS, type Tools } from './agent.ts'
import { ANTHROPIC_VERSION, CLAUDE_MODEL, claudeModel } from './claude.ts'
import { events, readTranscript, words, type Fetch } from './http.ts'
import type { Model } from './llm.ts'
import { openAiModel } from './openai.ts'
import { approvals, calc, search } from './tools.ts'

// ---------- a fetch that replays fixtures ----------

// line endings are normalised so a CRLF checkout serves the same bytes
const fixture = (path: string): string =>
  readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8').replace(/\r/g, '')

type Reply = { file: string; status?: number; chunk?: number; stallAt?: string }
type Request = { url: string; headers: Headers; body: Record<string, unknown> }

interface Server {
  fetch: Fetch
  requests: Request[]
  /** Whether the body of a stalled stream was cancelled. */
  cancelled: () => boolean
}

/**
 * Serves `replies` in order. A reply with `stallAt` stops delivering just before
 * that text and hangs, as a slow model does mid-answer, until it is cancelled.
 */
function server(...replies: Reply[]): Server {
  const requests: Request[] = []
  let cancelled = false
  const fetch: Fetch = async (url, init) => {
    init.signal?.throwIfAborted()
    const reply = replies[requests.length]
    if (reply === undefined) throw new Error(`no fixture for request ${requests.length + 1}`)
    const raw: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}')
    requests.push({ url, headers: new Headers(init.headers), body: raw as Record<string, unknown> })

    const text = fixture(reply.file)
    const end = reply.stallAt === undefined ? text.length : text.indexOf(reply.stallAt)
    const bytes = new TextEncoder().encode(text.slice(0, end))
    const size = reply.chunk ?? 23
    let at = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at < bytes.length) {
          controller.enqueue(bytes.slice(at, at + size))
          at += size
          return
        }
        if (reply.stallAt === undefined) return controller.close()
        return new Promise<void>(() => {}) // the model is still thinking
      },
      cancel() {
        cancelled = true
      },
    })
    const type = reply.file.endsWith('.sse') ? 'text/event-stream' : 'application/json'
    return new Response(body, { status: reply.status ?? 200, headers: { 'content-type': type } })
  }
  return { fetch, requests, cancelled: () => cancelled }
}

const signal = (): AbortSignal => new AbortController().signal

const collect = async (stream: AsyncIterable<string>): Promise<string[]> => {
  const out: string[] = []
  for await (const word of stream) out.push(word)
  return out
}

const waitFor = async (ready: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 2))
  if (!ready()) throw new Error(`never reached: ${what}`)
}

/** Reads `say` until `count` words have arrived, aborts, and reports what came after. */
async function abortAfter(model: Model, count: number): Promise<{ before: string[]; after: string[]; error: unknown }> {
  const controller = new AbortController()
  const seen: string[] = []
  const reading = (async () => {
    for await (const word of model.say('notes', { signal: controller.signal })) seen.push(word)
  })()
  await waitFor(() => seen.length >= count, `${count} words`)
  const before = [...seen]
  controller.abort()
  const error = await reading.then(() => null, (e: unknown) => e)
  return { before, after: seen.slice(before.length), error }
}

const transcript = ['what is 2 + 3 * 4?', 'calc(2 + 3 * 4) → calc says: 2 + 3 * 4 = 14']

// ---------- the shared pieces ----------

describe('the stream reader', () => {
  it('reads event names and multi-line data, and skips comments', async () => {
    const body = new Response(': keep-alive\r\n\r\nevent: a\r\ndata: one\r\ndata: two\r\n\r\ndata: three').body
    const seen = []
    for await (const event of events(body, signal())) seen.push(event)
    expect(seen).toStrictEqual([
      { event: 'a', data: 'one\ntwo' },
      { event: 'message', data: 'three' },
    ])
  })

  it('regroups deltas into whole words', async () => {
    async function* deltas(): AsyncGenerator<string> {
      yield 'An as'
      yield 'ync gen'
      yield 'erator '
      yield ' here'
    }
    expect(await collect(words(deltas()))).toStrictEqual(['An', 'async', 'generator', 'here'])
  })

  it('rebuilds tool calls from transcript lines, parentheses in the args included', () => {
    expect(readTranscript(['q', 'calc((2 + 3) * 4) → calc says: 20', 'loose note'])).toStrictEqual({
      question: 'q',
      calls: [{ tool: 'calc', args: '(2 + 3) * 4', result: 'calc says: 20' }],
      notes: ['loose note'],
    })
  })
})

// ---------- Claude ----------

describe('the Claude adapter', () => {
  it('plans a tool call with native tool use and sends the documented request', async () => {
    const srv = server({ file: 'claude/plan-tool-use.json' })
    const model = claudeModel({ apiKey: 'test-key', fetch: srv.fetch })

    expect(await model.plan(['what is 2 + 3 * 4?'], SPECS, { signal: signal() })).toStrictEqual({ tool: 'calc', args: '2 + 3 * 4' })

    const [request] = srv.requests
    expect(request!.url).toBe('https://api.anthropic.com/v1/messages')
    expect(request!.headers.get('x-api-key')).toBe('test-key')
    expect(request!.headers.get('anthropic-version')).toBe(ANTHROPIC_VERSION)
    expect(request!.headers.get('anthropic-beta')).toBe('server-side-fallback-2026-07-01')
    expect(request!.body).toMatchObject({
      model: CLAUDE_MODEL,
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      messages: [{ role: 'user', content: 'what is 2 + 3 * 4?' }],
    })
    expect(request!.body['tools']).toStrictEqual(SPECS.map((spec) => expect.objectContaining({
      name: spec.name,
      description: spec.describe,
      strict: true,
    })))
  })

  it('replays earlier calls as tool_use and tool_result turns, and answers when no tool is called', async () => {
    const srv = server({ file: 'claude/plan-answer.json' })
    const model = claudeModel({ apiKey: 'k', fetch: srv.fetch })

    expect(await model.plan(transcript, SPECS, { signal: signal() })).toStrictEqual({ answer: '2 + 3 * 4 = 14.' })
    expect(srv.requests[0]!.body['messages']).toStrictEqual([
      { role: 'user', content: 'what is 2 + 3 * 4?' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_nc0', name: 'calc', input: { args: '2 + 3 * 4' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_nc0', content: 'calc says: 2 + 3 * 4 = 14' }] },
    ])
  })

  it('streams the answer as words, skipping thinking and ping events', async () => {
    const srv = server({ file: 'claude/say.sse' })
    const model = claudeModel({ apiKey: 'k', fetch: srv.fetch })

    expect(await collect(model.say('notes', { signal: signal() }))).toStrictEqual(
      ['A', 'process', 'is', 'an', 'async', 'generator', 'with', 'a', 'mailbox.'])
    expect(srv.requests[0]!.body).toMatchObject({ stream: true, messages: [{ role: 'user', content: 'notes' }] })
  })

  it('aborted mid-stream, it cancels the reader and yields nothing more', async () => {
    const srv = server({ file: 'claude/say.sse', stallAt: 'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"ator' })
    const { before, after, error } = await abortAfter(claudeModel({ apiKey: 'k', fetch: srv.fetch }), 5)

    expect(before).toStrictEqual(['A', 'process', 'is', 'an', 'async'])
    expect(after).toStrictEqual([]) // "gener" was mid-word, and stays unsaid
    expect(error).toMatchObject({ name: 'AbortError' })
    expect(srv.cancelled()).toBe(true)
  })

  it('turns an HTTP error body into an error naming the status and type', async () => {
    const srv = server({ file: 'claude/error-429.json', status: 429 })
    const model = claudeModel({ apiKey: 'k', fetch: srv.fetch })

    await expect(model.plan(['q'], SPECS, { signal: signal() })).rejects.toThrow(
      'Claude answered 429: rate_limit_error: Number of request tokens has exceeded your per-minute rate limit.')
  })

  it('turns a refusal into an error naming its category', async () => {
    const srv = server({ file: 'claude/refusal.json' })
    const model = claudeModel({ apiKey: 'k', fetch: srv.fetch })

    await expect(model.plan(['q'], SPECS, { signal: signal() })).rejects.toThrow('Claude declined to answer (cyber)')
  })

  it('leaves the fallback header and field off when fallbacks are switched off', async () => {
    const srv = server({ file: 'claude/plan-answer.json' })
    await claudeModel({ apiKey: 'k', fetch: srv.fetch, fallbacks: false, model: 'claude-haiku-5-5' }).plan(['q'], SPECS, { signal: signal() })

    expect(srv.requests[0]!.headers.has('anthropic-beta')).toBe(false)
    expect(srv.requests[0]!.body['fallbacks']).toBeUndefined()
    expect(srv.requests[0]!.body['model']).toBe('claude-haiku-5-5')
  })
})

// ---------- OpenAI-compatible ----------

describe('the OpenAI-compatible adapter', () => {
  const local = 'http://localhost:11434/v1'

  it('plans a tool call from native tool_calls, with no key for a local server', async () => {
    const srv = server({ file: 'openai/plan-tool-call.json' })
    const model = openAiModel({ model: 'llama3.2', baseUrl: local, fetch: srv.fetch })

    expect(await model.plan(['what is a process?'], SPECS, { signal: signal() })).toStrictEqual({ tool: 'search', args: 'what is a process?' })

    const [request] = srv.requests
    expect(request!.url).toBe('http://localhost:11434/v1/chat/completions')
    expect(request!.headers.has('authorization')).toBe(false)
    expect(request!.body).toMatchObject({ model: 'llama3.2', tool_choice: 'auto', parallel_tool_calls: false })
    expect(request!.body['tools']).toStrictEqual(SPECS.map((spec) => ({
      type: 'function',
      function: { name: spec.name, description: spec.describe, parameters: expect.objectContaining({ required: ['args'] }) },
    })))
  })

  it('replays earlier calls as tool_calls and tool messages, and answers when no tool is called', async () => {
    const srv = server({ file: 'openai/plan-answer.json' })
    const model = openAiModel({ model: 'gpt', apiKey: 'sk-test', fetch: srv.fetch })

    expect(await model.plan(transcript, SPECS, { signal: signal() })).toStrictEqual({ answer: 'A process is an async generator with a mailbox.' })
    expect(srv.requests[0]!.url).toBe('https://api.openai.com/v1/chat/completions')
    expect(srv.requests[0]!.headers.get('authorization')).toBe('Bearer sk-test')
    expect(srv.requests[0]!.body['messages']).toStrictEqual([
      { role: 'system', content: expect.any(String) },
      { role: 'user', content: 'what is 2 + 3 * 4?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_nc0', type: 'function', function: { name: 'calc', arguments: '{"args":"2 + 3 * 4"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_nc0', content: 'calc says: 2 + 3 * 4 = 14' },
    ])
  })

  it('streams the answer as words and stops at [DONE]', async () => {
    const srv = server({ file: 'openai/say.sse', chunk: 17 })
    const model = openAiModel({ model: 'llama3.2', baseUrl: local, fetch: srv.fetch })

    expect(await collect(model.say('notes', { signal: signal() }))).toStrictEqual(['Yields', 'are', 'diffed', 'and', 'sent', 'as', 'patches.'])
    expect(srv.requests[0]!.body).toMatchObject({ stream: true })
  })

  it('aborted mid-stream, it cancels the reader and yields nothing more', async () => {
    const srv = server({ file: 'openai/say.sse', stallAt: 'data: {"id":"chatcmpl-HandWrittenSay","object":"chat.completion.chunk","created":1793232002,"model":"llama3.2","choices":[{"index":0,"delta":{"content":"ches."}' })
    const { before, after, error } = await abortAfter(openAiModel({ model: 'llama3.2', baseUrl: local, fetch: srv.fetch }), 6)

    expect(before).toStrictEqual(['Yields', 'are', 'diffed', 'and', 'sent', 'as'])
    expect(after).toStrictEqual([]) // "pat" was mid-word, and stays unsaid
    expect(error).toMatchObject({ name: 'AbortError' })
    expect(srv.cancelled()).toBe(true)
  })

  it('turns an HTTP error body into an error naming the status and type', async () => {
    const srv = server({ file: 'openai/error-401.json', status: 401 })
    const model = openAiModel({ model: 'gpt', apiKey: 'bad', fetch: srv.fetch })

    await expect(model.say('notes', { signal: signal() })[Symbol.asyncIterator]().next()).rejects.toThrow(
      'The model server answered 401: invalid_request_error: Incorrect API key provided: sk-hand****tten.')
  })
})

// ---------- inside the agent loop ----------

describe('a real adapter in the agent loop', () => {
  const kit = (): Tools & { dispose(): void } => {
    const s = spawn(search, undefined)
    const c = spawn(calc, undefined)
    const a = spawn(approvals, undefined)
    return {
      search: s,
      calc: c,
      approvals: a,
      dispose: () => {
        s[Symbol.dispose]()
        c[Symbol.dispose]()
        a[Symbol.dispose]()
      },
    }
  }
  const run = (id: string, model: Model, tools: Tools) =>
    spawn(durable(agent, { store: memoryStore(), key: (a: { id: string }) => a.id, seed: initialAgent }), { id, model, tools })

  it('calls the tool Claude chose, then streams the answer into state', async () => {
    const tools = kit()
    const srv = server({ file: 'claude/plan-tool-use.json' }, { file: 'claude/plan-answer.json' }, { file: 'claude/say.sse' })
    const p = run('r1', claudeModel({ apiKey: 'k', fetch: srv.fetch }), tools)
    p.cast({ type: 'ask', question: 'what is 2 + 3 * 4?' })

    await waitFor(() => p()?.status === 'done', 'the answer')
    expect(p()!.steps).toStrictEqual([
      { kind: 'question', text: 'what is 2 + 3 * 4?' },
      { kind: 'tool', name: 'calc', args: '2 + 3 * 4', result: 'calc says: 2 + 3 * 4 = 14' },
      { kind: 'answer', text: '2 + 3 * 4 = 14.' },
    ])
    expect(p()!.answer).toHaveLength(9) // one state change per word
    expect(srv.requests).toHaveLength(3)
    expect(tools.calc()?.calls).toBe(1)

    p[Symbol.dispose]()
    tools.dispose()
  })

  it('surfaces an HTTP error as a failed run with its message', async () => {
    const tools = kit()
    const srv = server({ file: 'claude/error-429.json', status: 429 })
    const p = run('r2', claudeModel({ apiKey: 'k', fetch: srv.fetch }), tools)
    p.cast({ type: 'ask', question: 'what is a process?' })

    await waitFor(() => p()?.status === 'failed', 'the failure')
    expect(p()!.error).toContain('Claude answered 429: rate_limit_error')
    expect(tools.search()?.calls).toBe(0)

    p[Symbol.dispose]()
    tools.dispose()
  })
})
