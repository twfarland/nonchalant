# Model fixtures

Hand-written to each API's documented wire format, not recorded from a live
service: no API key was used to make them. `adapters.test.ts` replays them
through an injected `fetch`, so the tests need no network and no key.

- `claude/` is the Anthropic Messages API (`anthropic-version: 2026-10-21`):
  JSON response bodies, and `say.sse` as the server-sent event sequence a
  `stream: true` request returns.
- `openai/` is OpenAI-compatible chat completions: JSON response bodies, and
  `say.sse` as the `data:` chunks a `stream: true` request returns, ending in
  `[DONE]`.
