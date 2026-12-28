// Built-in capability / benchmark snapshots.
//
// INDICATIVE SCORES (0-100), synthesized from public evals and vendor claims
// at snapshot time. These feed the `shunter/auto` and `shunter/best`
// strategies. They are NOT gospel: override everything from config
// ("capabilityTable" / "benchmarkTable") and recalibrate for your workload.
//
// capability categories: code, math, reasoning, longform, chat, vision.

export const CAPABILITY = {
  // OpenAI
  'gpt-4o': { code: 88, math: 86, reasoning: 88, longform: 90, chat: 92, vision: 90 },
  'gpt-4o-mini': { code: 78, math: 74, reasoning: 76, longform: 80, chat: 85, vision: 78 },
  'o3-mini': { code: 90, math: 95, reasoning: 93, longform: 82, chat: 80, vision: 55 },

  // Anthropic
  'claude-sonnet-4-5': { code: 95, math: 90, reasoning: 92, longform: 93, chat: 92, vision: 88 },
  'claude-haiku-4-5': { code: 85, math: 80, reasoning: 82, longform: 84, chat: 88, vision: 80 },
  'claude-opus-4-1': { code: 97, math: 93, reasoning: 96, longform: 95, chat: 93, vision: 90 },

  // Google
  'gemini-2.5-pro': { code: 92, math: 94, reasoning: 93, longform: 96, chat: 92, vision: 95 },
  'gemini-2.5-flash': { code: 85, math: 86, reasoning: 84, longform: 90, chat: 88, vision: 88 },

  // DeepSeek
  'deepseek-chat': { code: 90, math: 89, reasoning: 88, longform: 86, chat: 86, vision: 0 },
  'deepseek-reasoner': { code: 91, math: 95, reasoning: 94, longform: 87, chat: 82, vision: 0 },

  // Qwen
  'qwen-max': { code: 88, math: 88, reasoning: 88, longform: 88, chat: 88, vision: 70 },
  'qwen-plus': { code: 80, math: 80, reasoning: 80, longform: 82, chat: 84, vision: 60 },
  'qwen-flash': { code: 68, math: 68, reasoning: 66, longform: 70, chat: 76, vision: 50 },

  // Zhipu / Moonshot
  'glm-4.5': { code: 89, math: 88, reasoning: 88, longform: 84, chat: 86, vision: 0 },
  'glm-4.5-air': { code: 80, math: 78, reasoning: 78, longform: 78, chat: 82, vision: 0 },
  'glm-4-flash': { code: 68, math: 64, reasoning: 64, longform: 66, chat: 76, vision: 0 },
  'kimi-k2-0711-preview': { code: 90, math: 86, reasoning: 88, longform: 90, chat: 88, vision: 0 },
  'moonshot-v1-8k': { code: 74, math: 70, reasoning: 72, longform: 70, chat: 80, vision: 0 },

  // Mistral / xAI / Perplexity
  'mistral-large-latest': { code: 82, math: 78, reasoning: 80, longform: 80, chat: 84, vision: 0 },
  'mistral-small-latest': { code: 70, math: 64, reasoning: 68, longform: 68, chat: 76, vision: 0 },
  'grok-3': { code: 86, math: 90, reasoning: 88, longform: 84, chat: 86, vision: 0 },
  'grok-3-mini': { code: 76, math: 84, reasoning: 82, longform: 72, chat: 78, vision: 0 },
  sonar: { code: 70, math: 62, reasoning: 68, longform: 74, chat: 80, vision: 0 },
  'sonar-pro': { code: 80, math: 70, reasoning: 78, longform: 84, chat: 86, vision: 0 },
  'sonar-reasoning': { code: 82, math: 86, reasoning: 86, longform: 80, chat: 78, vision: 0 },

  // Open-weight
  'llama-3.3-70b-versatile': { code: 82, math: 80, reasoning: 80, longform: 82, chat: 84, vision: 0 },
  'llama-3.1-8b-instant': { code: 62, math: 58, reasoning: 58, longform: 60, chat: 70, vision: 0 },
  'Meta-Llama-3.3-70B-Instruct': { code: 82, math: 80, reasoning: 80, longform: 82, chat: 84, vision: 0 },
  'llama-3.3-70b': { code: 82, math: 80, reasoning: 80, longform: 82, chat: 84, vision: 0 },
  'llama-3.1-8b': { code: 62, math: 58, reasoning: 58, longform: 60, chat: 70, vision: 0 },
  'nvidia/llama-3.3-nemotron-super-49b-v1': { code: 84, math: 84, reasoning: 84, longform: 78, chat: 80, vision: 0 },

  // Chinese vendors
  'hunyuan-turbo': { code: 80, math: 78, reasoning: 78, longform: 80, chat: 82, vision: 60 },
  'hunyuan-lite': { code: 62, math: 58, reasoning: 58, longform: 62, chat: 72, vision: 40 },
  'ernie-4.5-turbo-128k': { code: 82, math: 82, reasoning: 80, longform: 82, chat: 82, vision: 60 },
  'ernie-speed-128k': { code: 66, math: 62, reasoning: 62, longform: 66, chat: 74, vision: 40 },
  'abab6.5s-chat': { code: 70, math: 66, reasoning: 68, longform: 70, chat: 78, vision: 0 },
  'step-2-16k': { code: 80, math: 78, reasoning: 78, longform: 76, chat: 80, vision: 0 }
};

// Single headline score used by the `shunter/best` strategy.
export const BENCHMARK = {};
for (const [model, caps] of Object.entries(CAPABILITY)) {
  const values = Object.values(caps).filter((v) => v > 0);
  BENCHMARK[model] = values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : 50;
}

export const CATEGORY_KEYS = ['code', 'math', 'reasoning', 'longform', 'chat', 'vision'];

export function capabilityOf(model) {
  return CAPABILITY[model] || null;
}

export function benchmarkOf(model) {
  return BENCHMARK[model] ?? null;
}
