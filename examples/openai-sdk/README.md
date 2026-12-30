# OpenAI SDK → Shunter

Shunter is a drop-in OpenAI-compatible endpoint. Change `baseURL` and the model name; everything else stays the same.

## Node.js

```bash
npm install openai
```

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: process.env.SHUNTER_CLIENT_KEY || 'not-needed'
});

const res = await client.chat.completions.create({
  model: 'shunter/auto',
  messages: [{ role: 'user', content: 'Refactor this function and explain the trade-offs.' }]
});

console.log(res.choices[0].message.content);
```

Streaming works unchanged:

```js
const stream = await client.chat.completions.create({
  model: 'shunter/cheap',
  messages: [{ role: 'user', content: 'Summarize this changelog.' }],
  stream: true
});

for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}
```

## Python

```bash
pip install openai
```

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key=os.environ.get("SHUNTER_CLIENT_KEY", "not-needed"),
)

res = client.chat.completions.create(
    model="shunter/auto",
    messages=[{"role": "user", "content": "Explain this stack trace."}],
)

print(res.choices[0].message.content)
```

## What Shunter adds

- Per-request model choice based on the task, not a hardcoded deployment.
- Key-pool failover and cooldowns when an upstream returns 5xx/429/401.
- Cross-protocol routing: an OpenAI request may be served by an Anthropic upstream, and vice versa.
- Usage tracking per provider, model, and key, visible in the dashboard.

## Next steps

- Try `model: "provider/model"` to pin one backend.
- Open `http://127.0.0.1:8787` to inspect routing, usage, and key health.
- Read the [routing policies](../../README.md#routing-policies) to tune `economic` and `smart`.
