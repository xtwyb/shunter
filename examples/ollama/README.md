# Ollama as a local fallback

Use a local Ollama model as another candidate in Shunter's pool — handy as a zero-cost fallback when cloud keys are rate-limited, or for prompts that must stay on-device.

## 1. Run Ollama

```bash
ollama serve
ollama pull llama3.1:8b
```

Ollama exposes an OpenAI-compatible endpoint at `http://127.0.0.1:11434/v1`.

## 2. Add the provider to Shunter

```json
{
  "providers": [
    {
      "name": "ollama",
      "preset": "ollama",
      "authStyle": "none",
      "models": { "llama-local": "llama3.1:8b" },
      "keys": [{ "id": "ollama-local", "token": "not-needed" }]
    }
  ]
}
```

`authStyle: "none"` makes Shunter send no credentials. The `models` map exposes `llama-local` as the alias clients use.

## 3. Request it

Pin the local model explicitly:

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"ollama/llama-local","messages":[{"role":"user","content":"hello"}]}'
```

Or let `shunter/auto` consider it by adding price and capability entries:

```json
{
  "pricing": {
    "llama-local": { "input": 0.0, "output": 0.0 }
  },
  "capabilityTable": {
    "llama-local": { "chat": 60, "code": 45, "math": 35, "reasoning": 40, "longform": 55, "vision": 0 }
  },
  "benchmarkTable": {
    "llama-local": 45
  }
}
```

With a zero price, `economic` will prefer it for light tasks; `smart` will use it when its capability-per-dollar beats the cloud candidates. Numbers are yours to calibrate — measure, don't guess.

## Notes

- Local models are usually slower. Set `timeouts.bodyMs` high enough for your hardware.
- If you want it strictly as a fallback, give the provider a higher `priority` number (lower priority is preferred) or keep it out of `shunter/auto` and pin it per request.
- Health probes use the provider's native protocol; no extra configuration is needed for Ollama.
