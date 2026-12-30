# Claude Code → Shunter

Claude Code speaks the Anthropic protocol and only needs three environment variables to use Shunter.

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=sk-shunter-client   # value from auth.clientKeys[]; any value if you left it empty
export ANTHROPIC_MODEL=shunter/auto             # optional: let Shunter pick per request
export ANTHROPIC_SMALL_FAST_MODEL=shunter/cheap # optional: cheap model for background tasks

claude
```

Run `claude` from a fresh shell (or restart it) so the variables are picked up.

## Pinning a specific model

Two options:

- Request a Claude alias that you mapped in Shunter's `providers[].models`.
- Use explicit addressing: `ANTHROPIC_MODEL=deepseek/deepseek-chat`.

Explicit `provider/model` addressing bypasses virtual-model selection and always wins.

## Choosing the upstream

Claude Code sends tool definitions, thinking blocks, and `anthropic-beta` headers. An Anthropic-protocol upstream (a real Anthropic-compatible endpoint) preserves all of that most faithfully. OpenAI-protocol upstreams work too — Shunter translates the request and stream — but provider-specific betas may be dropped by the translator.

## Auto mode notice

Claude Code's auto mode can perform safety checks server-side, as part of the model request itself. That only works when the request reaches the official Anthropic API with the `safeguards` field and `anthropic-beta` header intact, and when the response still contains `safeguard_results`.

When your session is routed to a third-party model (DeepSeek, Qwen, GLM, a local Ollama, …), those fields cannot be honored, so Claude Code falls back to its own classifier requests and shows a notice naming the gateway. This is expected, not a Shunter bug:

- Press Enter to keep using auto mode (classifier requests are billed as token usage).
- To avoid classifier billing and the future behavior change, switch to `acceptEdits` or `manual` with `Shift+Tab`.
- Server-side checks require an official `api.anthropic.com` upstream. See [Auto mode classifier billing](https://code.claude.com/docs/en/auto-mode-classifier-billing).

## Verify

```bash
curl -s http://127.0.0.1:8787/v1/messages \
  -H 'content-type: application/json' \
  -H 'anthropic-version: 2023-06-01' \
  -d '{"model":"shunter/auto","max_tokens":64,"messages":[{"role":"user","content":"hello"}]}'
```

Response headers include `x-shunter-policy`, `x-shunter-routed-to`, `x-shunter-provider`, and `x-shunter-key`, so you can see exactly where the request went.
