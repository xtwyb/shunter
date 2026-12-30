# Examples

Copy-paste recipes for pointing popular clients at Shunter. Every guide assumes Shunter is running on `http://127.0.0.1:8787` (the default) and that you either left `auth.clientKeys` empty or created one client key.

| Client | Protocol | Model to request | Guide |
| --- | --- | --- | --- |
| Claude Code | Anthropic | `shunter/auto` | [claude-code](./claude-code/) |
| Cursor | OpenAI | `shunter/auto` | [cursor](./cursor/) |
| OpenAI SDK (Node & Python) | OpenAI | `shunter/auto` | [openai-sdk](./openai-sdk/) |
| LangChain | OpenAI | `shunter/auto` | [langchain](./langchain/) |
| Ollama as a local backend | OpenAI (upstream) | `ollama/llama-local` | [ollama](./ollama/) |

## Which model name should I use?

- `shunter/auto` — task-aware routing (`smart`). Best default for mixed workloads.
- `shunter/cheap` — cheapest live model that still clears the task bar (`economic`).
- `shunter/best` — highest-scoring model, cost ignored (`best`).
- `provider/model` — pin one exact backend, e.g. `deepseek/deepseek-chat`. Explicit addressing always wins over virtual models.

All three virtual models are built in, even when `virtualModels` is omitted from the config.

## One endpoint, both protocols

- OpenAI-style clients: `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`
- Anthropic-style clients: `POST /v1/messages`, `/v1/messages/count_tokens`

Either protocol can be served by any configured upstream; Shunter translates chat requests, SSE streams, and error shapes both ways. See the [main README](../README.md) for configuration and routing policies.
