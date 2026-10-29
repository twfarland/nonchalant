// What both real adapters share: one POST, one SSE reader, one way to turn a
// non-2xx into an Error the agent loop shows, and narrowing from `unknown`, so
// a response is plain data by the time it leaves an adapter.

/** The slice of `fetch` the adapters use; a test passes a function that replays a fixture. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

// ---------- narrowing ----------

export const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

export const field = (x: unknown, key: string): unknown => (isRecord(x) ? x[key] : undefined)

export const str = (x: unknown): string | undefined => (typeof x === 'string' ? x : undefined)

export const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : [])

export function parseJson(raw: string): unknown {
  try {
    const value: unknown = JSON.parse(raw)
    return value
  } catch {
    return undefined
  }
}

// ---------- the transcript ----------

export type ToolCall = { tool: string; args: string; result: string }

/**
 * The agent keeps its transcript as strings: the question, then one
 * `tool(args) → result` line per call. An adapter rebuilds the provider's
 * native tool-call history from it, so the journal stays plain strings.
 */
export function readTranscript(transcript: readonly string[]): { question: string; calls: ToolCall[]; notes: string[] } {
  const calls: ToolCall[] = []
  const notes: string[] = []
  for (const line of transcript.slice(1)) {
    const m = /^(\w+)\(([\s\S]*?)\) → ([\s\S]*)$/.exec(line)
    if (m === null) notes.push(line)
    else calls.push({ tool: m[1]!, args: m[2]!, result: m[3]! })
  }
  return { question: transcript[0] ?? '', calls, notes }
}

// ---------- prompts ----------

export const PLAN_SYSTEM =
  'You are the planning step of an agent. Call at most one tool per turn when the question needs one; ' +
  'once the tool results answer it, reply with the answer in a sentence or two and no tool call.'
export const SAY_SYSTEM = 'Rewrite the notes you are given as a short, plain answer for the user. Output only the answer.'
export const COMPOSE_SYSTEM = 'Write one short paragraph on the topic from the notes you are given. Output only the paragraph.'

/** Every tool here takes one string; the schema says so, in both dialects. */
export const argsSchema = {
  type: 'object',
  properties: { args: { type: 'string', description: "the tool's whole input, as one string" } },
  required: ['args'],
  additionalProperties: false,
} as const

/** A tool call's input, whatever the model sent: `{ args }` as an object, or as a JSON string of one. */
export function argsOf(input: unknown): string {
  const value = typeof input === 'string' ? parseJson(input) : input
  const args = field(value, 'args')
  if (typeof args === 'string') return args
  if (typeof args === 'number' || typeof args === 'boolean') return String(args)
  throw new Error(`the model called a tool without a usable "args": ${JSON.stringify(input) ?? String(input)}`)
}

// ---------- requests ----------

export async function post(
  fetcher: Fetch,
  who: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  const res = await fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) throw await failure(who, res)
  return res
}

/** Both dialects put `{ error: { type?, message } }` in an error body; anything else is quoted as text. */
async function failure(who: string, res: Response): Promise<Error> {
  const raw = await res.text().catch(() => '')
  const error = field(parseJson(raw), 'error')
  const message = str(field(error, 'message'))
  const type = str(field(error, 'type'))
  const detail = message === undefined ? raw.slice(0, 200) : type === undefined ? message : `${type}: ${message}`
  return new Error(`${who} answered ${res.status}: ${detail}`)
}

export async function json(res: Response): Promise<unknown> {
  return parseJson(await res.text())
}

// ---------- streams ----------

export type SseEvent = { event: string; data: string }

/**
 * Server-sent events off a fetch body. Abort cancels the reader (a fetch that
 * ignores its signal still stops), and so does a consumer that stops early:
 * the `finally` runs on `return()`, which is what a disposed process sends
 * down its `for await`.
 */
export async function* events(body: ReadableStream<Uint8Array> | null, signal: AbortSignal): AsyncGenerator<SseEvent> {
  signal.throwIfAborted()
  if (body === null) return
  const reader = body.getReader()
  const stop = (): void => {
    reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '')
      for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
        const event = parseEvent(buffer.slice(0, end))
        buffer = buffer.slice(end + 2)
        if (event !== null) yield event
      }
    }
    // a cancelled read resolves as done; that is not the end of the answer
    signal.throwIfAborted()
    const last = parseEvent(buffer + decoder.decode())
    if (last !== null) yield last
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
}

function parseEvent(block: string): SseEvent | null {
  let event = 'message'
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const name = colon === -1 ? line : line.slice(0, colon)
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (name === 'event') event = value
    else if (name === 'data') data.push(value)
  }
  return data.length === 0 ? null : { event, data: data.join('\n') }
}

/**
 * Token deltas regrouped into words, the chunk shape the stub yields and the
 * page joins with spaces. A word split across deltas comes out whole.
 */
export async function* words(deltas: AsyncIterable<string>): AsyncGenerator<string> {
  let carry = ''
  for await (const delta of deltas) {
    const parts = (carry + delta).split(/\s+/)
    carry = parts.pop() ?? ''
    for (const word of parts) if (word !== '') yield word
  }
  if (carry !== '') yield carry
}
