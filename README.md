# Shunter

**Self-hosted AI gateway that routes each request to the right provider and model — automatically.**

[![CI](https://github.com/xtwyb/shunter/actions/workflows/ci.yml/badge.svg)](https://github.com/xtwyb/shunter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-green.svg)](./package.json)

[English](./README.md) | [简体中文](./README.zh-CN.md)

---

Shunter exposes **one OpenAI/Anthropic-compatible endpoint** in front of every LLM you use — OpenAI, Anthropic, DeepSeek, Qwen, 30+ cloud providers, and local runtimes like Ollama and vLLM. You talk to a **virtual model** such as `shunter/auto`; Shunter inspects the task in the request, then picks the cheapest / smartest / strongest available backend for *that* request, and fails over to the next one when a key dies.

It is the open-source, self-hosted answer to OpenRouter's auto-router: your keys, your data, your control, zero lock-in.

<p align="center">
  <img src="https://raw.githubusercontent.com/xtwyb/shunter/shunter/assets/demo.gif" width="900" alt="Shunter demo: task-aware routing, usage analytics and provider management" />
</p>
<p align="center">
  <img src="https://raw.githubusercontent.com/xtwyb/shunter/shunter/assets/dashboard-overview.png" width="32%" alt="Overview: requests, error rate and routing destinations" />
  <img src="https://raw.githubusercontent.com/xtwyb/shunter/shunter/assets/dashboard-usage.png" width="32%" alt="Usage: tokens, cache hit rate and per-provider breakdown" />
  <img src="https://raw.githubusercontent.com/xtwyb/shunter/shunter/assets/dashboard-routing.png" width="32%" alt="Routing preview: per-candidate capability vs cost" />
</p>

## Why Shunter

| | Shunter | LiteLLM / New API | OpenRouter |
| --- | --- | --- | --- |
| Task-aware routing (per-request) | ✅ built-in analyzer + policies | ⚠️ manual / fallbacks only | ✅ but cloud-only |
| Virtual models (`shunter/auto`) | ✅ | ❌ | ✅ |
| Runs anywhere (self-hosted, 1 binary-ish Node process, zero deps) | ✅ | ⚠️ heavy | ❌ SaaS |
| Key failover + health probing + session affinity | ✅ | partial | ✅ |
| Protocol translation (OpenAI ⇄ Anthropic, incl. SSE streams) | ✅ | partial | ✅ |
| Provider coverage via **pure-data presets** (add one = edit a JSON-ish file) | ✅ 42 presets | per-provider code | n/a |
| Usage tracking per key/model/provider | ✅ built-in dashboard | ✅ | ✅ |

## Quick start

```bash
git clone https://github.com/xtwyb/shunter.git && cd shunter
cp config.example.json config.json
export OPENAI_API_KEY_1=sk-... DEEPSEEK_API_KEY=sk-... ANTHROPIC_API_KEY=sk-ant-...
npm start            # node src/index.js --config config.json
```

The virtual models `shunter/auto` (smart), `shunter/cheap` (economic) and `shunter/best` (best) are built in — they exist even when `virtualModels` is omitted. Declare the block to override them, or add your own aliases.

Point any OpenAI-compatible client at `http://127.0.0.1:8787/v1`:

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"shunter/auto","messages":[{"role":"user","content":"refactor this function"}]}'
```

The response headers tell you exactly what Shunter decided:

```
x-shunter-policy: smart                  ← which routing policy fired
x-shunter-routed-to: deepseek/deepseek-chat  ← provider/upstream model
x-shunter-provider: deepseek
x-shunter-key: deepseek-1
```

### Docker

```bash
docker build -t shunter .
docker run -p 8787:8787 \
  -v "$PWD/config.json:/app/config.json:ro" \
  -v shunter-data:/data \
  shunter
```

`config.json` is mounted read-only (it holds secrets). Set `"usage": { "file": "/data/usage.jsonl" }` to persist usage in the volume.

## Integrations

Copy-paste guides live in [`examples/`](./examples/):

| Client | Protocol | Model to request |
| --- | --- | --- |
| [Claude Code](./examples/claude-code/) | Anthropic | `shunter/auto` |
| [Cursor](./examples/cursor/) | OpenAI | `shunter/auto` |
| [OpenAI SDK](./examples/openai-sdk/) (Node & Python) | OpenAI | `shunter/auto` |
| [LangChain](./examples/langchain/) | OpenAI | `shunter/auto` |
| [Ollama as a local backend](./examples/ollama/) | OpenAI | `ollama/llama-local` |

Any client that speaks OpenAI or Anthropic can point at `http://127.0.0.1:8787` with no SDK changes.

## Routing policies

Each request is resolved by one of four configurable policies:

| Policy | Meaning |
| --- | --- |
| `pinned` | The client asked for a specific alias — Shunter serves that exact model (with failover). Default. |
| `economic` | Cheapest live candidate for the request, by blended input+output $/M. |
| `smart` | Best **capability per dollar** for the *detected task* — the signature policy. |
| `best` | Highest overall benchmark score, cost is ignored. |

Assign them globally, per alias, or per virtual model:

```json
{
  "routing": {
    "defaultPolicy": "pinned",
    "policies": { "my-alias": "economic" }
  },
  "virtualModels": {
    "shunter/auto":  { "policy": "smart"  },
    "shunter/cheap": { "policy": "economic" },
    "shunter/best":  { "policy": "best"   }
  }
}
```

**Pin one provider explicitly.** Any request can bypass virtual-model selection with `provider/model`:

```bash
{"model": "deepseek/deepseek-chat", "messages": [...]}
```

The first segment must match a configured provider name; the rest is that provider's model alias (or the wildcard passthrough). Explicit addressing always wins over virtual models — the escape hatch when you need one exact backend.

**Tuning `economic` and `smart`.** `economic` is cheapest-first for light tasks, but escalates for harder ones: at `complexity ≥ cheapThreshold` weak models are pushed back, and at `complexity ≥ strongThreshold` capability dominates and cost only breaks ties. `smart` falls back to `economic` when the analyzer's confidence is below `minConfidence`, rather than acting on a guess.

```json
"routing": {
  "economic": { "cheapThreshold": 0.4, "strongThreshold": 0.75 },
  "smart": { "minConfidence": 0.6 }
}
```

## How task-aware routing works

`smart` never guesses. A lightweight analyzer extracts task signals from the request body — `code`, `math`, `reasoning`, `longform`, `vision` — and scores every live candidate as:

```
score = Σ (capability[signal] × weight[signal]) / blended_$per_M
```

Capabilities and prices ship as built-in tables (override via `capabilityTable` / `benchmarkTable` / per-provider `cost`), so a math-heavy prompt lands on DeepSeek-R1-style models, casual chat lands on cheap 4o-mini-class models, and a refactoring prompt prefers strong code models — automatically, transparently, and per request. Try any prompt in the **Routing preview** of the dashboard before trusting it.

## Provider presets — coverage with zero code

Providers are **data, not code**. Each entry in [`src/data/providers.js`](./src/data/providers.js) declares a `baseUrl`, an auth style, and default model aliases; a config provider just references it:

```json
{ "name": "deepseek", "preset": "deepseek", "keys": [{ "token": "${DEEPSEEK_API_KEY}" }] }
```

42 presets ship today:

- **Global:** OpenAI, Anthropic, Mistral, xAI, Perplexity, NVIDIA, Gemini (OpenAI-compat)
- **Cloud / aggregators:** Cerebras, SambaNova, OpenRouter, Groq, Together, Fireworks, DeepInfra, Hyperbolic, Novita, Nebius, OVH
- **China:** DeepSeek, Moonshot (Kimi), Zhipu (GLM), Qwen/DashScope (+ intl), Doubao, Hunyuan, Qianfan, Spark, MiniMax, StepFun, SiliconFlow
- **Local runtimes:** Ollama, vLLM, LM Studio, llama.cpp, SGLang, TGI, LocalAI, Jan, GPT4All

Any OpenAI-compatible endpoint works even without a preset — `protocol`, `baseUrl`, `models`, `keys` is all you need. Adding a new preset is a pure-data PR that CI validates with snapshot tests.

## One endpoint, both protocols

- **OpenAI protocol:** `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`
- **Anthropic protocol:** `/v1/messages`, `/v1/messages/count_tokens`
- Chat endpoints are served by **any provider protocol** — an OpenAI client can be answered by an Anthropic-only upstream and vice versa, with request bodies, responses, SSE streams, and error shapes fully translated. Claude Code keeps working when the fallback is a local Ollama.
- `/v1/models` lists your aliases **and** virtual models.

## Reliability, built in

- **Key-pool failover:** 5xx / 429 / 401 / 403 / network errors trigger instant switch to the next key with exponential backoff cooldowns; `Retry-After` respected.
- **Active health probing:** failed requests and a background sweep probe every key in its native protocol; dead keys cool down and recover automatically.
- **Session affinity:** an ongoing conversation stays on the same provider/model/key so context and formatting don't jump mid-thread.
- **Load balancing:** new sessions pick the least-loaded key (in-flight → 60s rate → least-recently-used), with priority tiers for primary/backup keys.
- **Token usage tracking:** per provider/model/key, input vs output, JSONL-persisted, queryable via dashboard & `/admin/stats`.

## Admin dashboard & API

Shunter ships a built-in dark-mode dashboard at `/dashboard`:

- **Overview** — request/error-rate/failover counters plus per-key health and where each alias actually landed
- **Usage** — usage time series and per-dimension stats
- **Providers** — add/edit providers from the preset registry and delete individual keys; keys masked on read, persisted atomically to your config file (no restart)
- **Routing** — task-aware routing preview per prompt and a virtual-model editor
- **Settings** — evaluation, routing policy, probe/failover/session-affinity knobs and access tokens (persisted to the config file)

Headless? `GET`/`PUT /admin/config`, `POST /admin/providers`, `DELETE /admin/providers/:name`, `DELETE /admin/providers/:name/keys/:id`, `POST /admin/routing/preview`, `POST /admin/reload`, `GET /admin/stats`, `GET /admin/usage` — protect them with `auth.adminToken`.

**Offline evaluation (opt-in).** Flip `"evaluation": { "enabled": true }` in the config, then `POST /admin/eval` runs the built-in prompt suite against live candidates and persists per-provider scores (`GET /admin/eval/results`). Grading is deterministic and bounded to a few hundred tokens per run, so the cost stays negligible. Scores marked `source: "measured"` take precedence in the built-in tables.

**Benchmark sync.** `POST /admin/sync-benchmarks` refreshes the headline benchmark snapshot from the `benchmarks.sources` you declare (URL + field mapping); measured models are never overwritten. Both features are off by default and never spend tokens unless you turn them on.

## Configuration

Config is a single JSON file (`SHUNTER_CONFIG` or `--config`), with `${ENV_VAR}` / `${ENV_VAR:-default}` expansion so secrets never live in the file. Highlights:

| Field | Purpose |
| --- | --- |
| `listen` | host/port (default `127.0.0.1:8787`) |
| `auth.clientKeys` | gateway client auth (OpenAI `Authorization` / Anthropic `x-api-key`) |
| `auth.adminToken` | protects `/admin/*` |
| `providers[].preset` | inherit a provider registry entry; override `models`, `baseUrl`, `headers`, `query`, `cost`, `authStyle` freely |
| `providers[].models` | alias → upstream model map (`"*": "*"` = passthrough) |
| `providers[].urlModel` | for endpoints that take the model in the URL: `.../models/{model}/invoke` |
| `virtualModels` | virtual aliases + per-model policy (built-in triple when omitted) |
| `routing` | default policy + per-alias policies |
| `pricing` / `capabilityTable` / `benchmarkTable` | global overrides for the built-in price and capability tables |
| `evaluation` | opt-in offline evaluation (`enabled`, `maxTokens`, `timeoutMs`) |
| `benchmarks` | headline-score sources for `/admin/sync-benchmarks` (`sources`, `syncIntervalMs`) |
| `failover` / `probe` / `sessionAffinity` / `usage` | reliability & observability knobs (sensible defaults) |

Full annotated sample: [`config.example.json`](./config.example.json).

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, tests, and PR expectations.

- **Add a provider:** edit [`src/data/providers.js`](./src/data/providers.js) — a few lines of data, no routing logic. Preset snapshot tests in CI validate URL assembly and auth headers for every entry.
- **Add a model's price/benchmark:** extend [`src/data/pricing.js`](./src/data/pricing.js) / [`src/data/benchmarks.js`](./src/data/benchmarks.js).
- **Improve the router:** the analyzer and policies live in [`src/analyzer.js`](./src/analyzer.js) and [`src/strategy/`](./src/strategy/) — pure functions, fully unit-tested, easy to reason about.

```bash
npm test    # 112 tests, node --test, zero external devDeps
```

## License

[MIT](./LICENSE)
