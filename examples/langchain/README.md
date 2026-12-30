# LangChain → Shunter

Because Shunter exposes an OpenAI-compatible API, LangChain's `ChatOpenAI` works with only `base_url` and `model` changes.

## Python

```bash
pip install langchain-openai
```

```python
import os
from langchain_openai import ChatOpenAI

llm = ChatOpenAI(
    model="shunter/auto",
    base_url="http://127.0.0.1:8787/v1",
    api_key=os.environ.get("SHUNTER_CLIENT_KEY", "not-needed"),
    temperature=0.2,
)

print(llm.invoke("Write a SQL query that finds duplicate invoices.").content)
```

Tool calling:

```python
from langchain_core.tools import tool

@tool
def get_weather(city: str) -> str:
    """Return the current weather for a city."""
    return f"sunny in {city}"

llm_with_tools = llm.bind_tools([get_weather])
print(llm_with_tools.invoke("What is the weather in Shanghai?"))
```

## JavaScript / TypeScript

```bash
npm install @langchain/openai
```

```ts
import { ChatOpenAI } from '@langchain/openai';

const llm = new ChatOpenAI({
  model: 'shunter/auto',
  configuration: { baseURL: 'http://127.0.0.1:8787/v1' },
  apiKey: process.env.SHUNTER_CLIENT_KEY ?? 'not-needed'
});

const res = await llm.invoke('Summarize the incident report in three bullets.');
console.log(res.content);
```

## Notes

- Use `shunter/auto` for mixed workloads, `shunter/cheap` for high-volume summarization, `shunter/best` for hard reasoning.
- Pin a backend with `model="deepseek/deepseek-chat"` when a chain depends on a specific model's behavior.
- Streaming (`streaming=True` / `streaming: true`) passes through Shunter unchanged.
- If a chain relies on provider-specific fields, check that the upstream supports them; OpenAI-protocol upstreams may ignore Anthropic-only betas.
