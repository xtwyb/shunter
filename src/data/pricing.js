// Built-in pricing snapshot — USD per 1M tokens (input, output).
//
// INDICATIVE DATA, verify against the vendor's official pricing page before
// relying on it. Vendors change prices often. Override any entry in config
// (provider "cost" or global "pricing"), and open a PR when defaults drift.
//
// Models with no known price (typically self-hosted) are treated as free.

export const PRICING = {
  // OpenAI
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'o3-mini': { input: 1.1, output: 4.4 },

  // Anthropic
  'claude-sonnet-4-5': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  'claude-opus-4-1': { input: 15, output: 75 },

  // Google
  'gemini-2.5-pro': { input: 1.25, output: 10 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },

  // DeepSeek
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },

  // Alibaba Qwen
  'qwen-max': { input: 1.6, output: 6.4 },
  'qwen-plus': { input: 0.4, output: 1.2 },
  'qwen-flash': { input: 0.09, output: 0.9 },

  // Zhipu
  'glm-4.5': { input: 0.6, output: 2.2 },
  'glm-4.5-air': { input: 0.2, output: 0.9 },
  'glm-4-flash': { input: 0.07, output: 0.07 },

  // Moonshot
  'moonshot-v1-8k': { input: 1.2, output: 1.2 },
  'kimi-k2-0711-preview': { input: 0.55, output: 2.2 },

  // Mistral / xAI / Perplexity
  'mistral-large-latest': { input: 2, output: 6 },
  'mistral-small-latest': { input: 0.1, output: 0.3 },
  'grok-3': { input: 3, output: 15 },
  'grok-3-mini': { input: 0.3, output: 0.5 },
  sonar: { input: 1, output: 1 },
  'sonar-pro': { input: 3, output: 15 },
  'sonar-reasoning': { input: 2.2, output: 5.5 },

  // Open-weight models on inference clouds (rough midpoint across hosts)
  'llama-3.3-70b-versatile': { input: 0.59, output: 0.79 },
  'llama-3.1-8b-instant': { input: 0.05, output: 0.08 },
  'Meta-Llama-3.3-70B-Instruct': { input: 0.6, output: 0.8 },
  'llama-3.3-70b': { input: 0.6, output: 0.8 },
  'llama-3.1-8b': { input: 0.06, output: 0.08 },

  // Chinese vendors
  'hunyuan-turbo': { input: 0.8, output: 2 },
  'hunyuan-lite': { input: 0.15, output: 0.4 },
  'ernie-4.5-turbo-128k': { input: 0.8, output: 3.2 },
  'ernie-speed-128k': { input: 0.2, output: 0.6 },
  'abab6.5s-chat': { input: 0.35, output: 0.35 },
  'step-2-16k': { input: 3, output: 9 },
  'nvidia/llama-3.3-nemotron-super-49b-v1': { input: 0.3, output: 0.6 }
};

export function priceOf(model) {
  return PRICING[model] || null;
}

export function blendedCostPerM(price) {
  if (!price) return 0;
  return (price.input || 0) + (price.output || 0);
}
