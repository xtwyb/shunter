// Built-in provider presets. Pure data: adding a provider to Shunter's
// registry requires no code changes — just append an entry here.
//
// Every field can be overridden per-provider in config.json; a preset simply
// supplies defaults (baseUrl, protocol, auth style, model aliases).
//
// Model lists are best-effort snapshots: vendors rename models frequently.
// Always point `models` at whatever you actually use, and open a PR when a
// default is stale.
//
// categories:
//   global  – international hosted APIs
//   china   – Chinese hosted APIs
//   cloud   – inference clouds / aggregators
//   local   – self-hosted servers

export const PRESETS = {
  // ---------- global ----------
  openai: {
    category: 'global',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    docs: 'https://platform.openai.com/docs/api-reference',
    models: { 'gpt-4o': 'gpt-4o', 'gpt-4o-mini': 'gpt-4o-mini', 'o3-mini': 'o3-mini', '*': 'gpt-4o-mini' }
  },
  anthropic: {
    category: 'global',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    docs: 'https://docs.anthropic.com/en/api/getting-started',
    models: { 'claude-sonnet': 'claude-sonnet-4-5', 'claude-haiku': 'claude-haiku-4-5', 'claude-opus': 'claude-opus-4-1', '*': 'claude-sonnet-4-5' }
  },
  mistral: {
    category: 'global',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    docs: 'https://docs.mistral.ai/api/',
    models: { 'mistral-large': 'mistral-large-latest', 'mistral-small': 'mistral-small-latest', '*': 'mistral-small-latest' }
  },
  xai: {
    category: 'global',
    protocol: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    docs: 'https://docs.x.ai/',
    models: { 'grok-3': 'grok-3', 'grok-3-mini': 'grok-3-mini', '*': 'grok-3-mini' }
  },
  perplexity: {
    category: 'global',
    protocol: 'openai',
    baseUrl: 'https://api.perplexity.ai',
    docs: 'https://docs.perplexity.ai/',
    models: { 'sonar': 'sonar', 'sonar-pro': 'sonar-pro', 'sonar-reasoning': 'sonar-reasoning', '*': 'sonar' }
  },
  nvidia: {
    category: 'global',
    protocol: 'openai',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    docs: 'https://docs.api.nvidia.com/',
    models: { 'nemotron': 'nvidia/llama-3.3-nemotron-super-49b-v1', '*': 'nvidia/llama-3.3-nemotron-super-49b-v1' }
  },
  'gemini-openai': {
    category: 'global',
    protocol: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    docs: 'https://ai.google.dev/gemini-api/docs/openai',
    models: { 'gemini-2.5-pro': 'gemini-2.5-pro', 'gemini-2.5-flash': 'gemini-2.5-flash', '*': 'gemini-2.5-flash' }
  },
  cerebras: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://api.cerebras.ai/v1',
    docs: 'https://inference-docs.cerebras.ai/',
    models: { 'llama-3.3-70b': 'llama-3.3-70b', 'llama-3.1-8b': 'llama-3.1-8b', '*': 'llama-3.1-8b' }
  },
  sambanova: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://api.sambanova.ai/v1',
    docs: 'https://docs.sambanova.ai/',
    models: { 'llama-3.3-70b': 'Meta-Llama-3.3-70B-Instruct', '*': 'Meta-Llama-3.3-70B-Instruct' }
  },

  // ---------- cloud / aggregators ----------
  openrouter: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    docs: 'https://openrouter.ai/docs',
    models: { '*': '*' }
  },
  groq: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    docs: 'https://console.groq.com/docs/',
    models: { 'llama-3.3-70b': 'llama-3.3-70b-versatile', 'llama-3.1-8b': 'llama-3.1-8b-instant', '*': 'llama-3.1-8b-instant' }
  },
  together: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://api.together.xyz/v1',
    docs: 'https://docs.together.ai/',
    models: { '*': '*' }
  },
  fireworks: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    docs: 'https://docs.fireworks.ai/',
    models: { '*': '*' }
  },
  deepinfra: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://api.deepinfra.com/v1/openai',
    docs: 'https://deepinfra.com/docs',
    models: { '*': '*' }
  },
  hyperbolic: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://api.hyperbolic.xyz/v1',
    docs: 'https://docs.hyperbolic.xyz/',
    models: { '*': '*' }
  },
  novita: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://api.novita.ai/v3/openai',
    docs: 'https://novita.ai/docs',
    models: { '*': '*' }
  },
  nebius: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://api.studio.nebius.ai/v1',
    docs: 'https://docs.nebius.com/studio/',
    models: { '*': '*' }
  },
  ovh: {
    category: 'cloud',
    protocol: 'openai',
    baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
    docs: 'https://endpoints.ai.cloud.ovh.net/',
    models: { '*': '*' }
  },

  // ---------- china ----------
  deepseek: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    docs: 'https://api-docs.deepseek.com/',
    models: { 'deepseek-chat': 'deepseek-chat', 'deepseek-reasoner': 'deepseek-reasoner', '*': 'deepseek-chat' }
  },
  'deepseek-anthropic': {
    category: 'china',
    protocol: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic',
    docs: 'https://api-docs.deepseek.com/guides/anthropic_api',
    models: { 'deepseek-chat': 'deepseek-chat', 'deepseek-reasoner': 'deepseek-reasoner', '*': 'deepseek-chat' }
  },
  moonshot: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    docs: 'https://platform.moonshot.cn/docs/api',
    models: { 'kimi-k2': 'kimi-k2-0711-preview', 'moonshot-v1-8k': 'moonshot-v1-8k', '*': 'moonshot-v1-8k' }
  },
  'moonshot-anthropic': {
    category: 'china',
    protocol: 'anthropic',
    baseUrl: 'https://api.moonshot.cn/anthropic',
    docs: 'https://platform.moonshot.cn/docs/api',
    models: { 'kimi-k2': 'kimi-k2-0711-preview', '*': 'kimi-k2-0711-preview' }
  },
  zhipu: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    docs: 'https://open.bigmodel.cn/dev/api',
    models: { 'glm-4.5': 'glm-4.5', 'glm-4.5-air': 'glm-4.5-air', 'glm-4-flash': 'glm-4-flash', '*': 'glm-4-flash' }
  },
  'zhipu-anthropic': {
    category: 'china',
    protocol: 'anthropic',
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    docs: 'https://open.bigmodel.cn/dev/api/anthropic',
    models: { 'glm-4.5': 'glm-4.5', '*': 'glm-4.5' }
  },
  'dashscope-intl': {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    docs: 'https://www.alibabacloud.com/help/en/model-studio/',
    models: { 'qwen-max': 'qwen-max', 'qwen-plus': 'qwen-plus', 'qwen-flash': 'qwen-flash', '*': 'qwen-plus' }
  },
  dashscope: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    docs: 'https://help.aliyun.com/zh/model-studio/',
    models: { 'qwen-max': 'qwen-max', 'qwen-plus': 'qwen-plus', 'qwen-flash': 'qwen-flash', '*': 'qwen-plus' }
  },
  doubao: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    docs: 'https://www.volcengine.com/docs/82379/',
    models: { '*': '*' }
  },
  hunyuan: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    docs: 'https://cloud.tencent.com/document/product/1729',
    models: { 'hunyuan-turbo': 'hunyuan-turbo', 'hunyuan-lite': 'hunyuan-lite', '*': 'hunyuan-lite' }
  },
  qianfan: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    docs: 'https://cloud.baidu.com/doc/AppBuilder/s/',
    models: { 'ernie-4.5': 'ernie-4.5-turbo-128k', 'ernie-speed': 'ernie-speed-128k', '*': 'ernie-speed-128k' }
  },
  spark: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://spark-api-open.xf-yun.com/v1',
    docs: 'https://www.xfyun.cn/doc/spark/Web.html',
    models: { 'spark-lite': 'lite', 'spark-pro': 'generalv3.5', 'spark-max': 'max-32k', '*': 'lite' }
  },
  minimax: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://api.minimax.chat/v1',
    docs: 'https://platform.minimaxi.com/document/',
    models: { 'abab6.5s': 'abab6.5s-chat', '*': 'abab6.5s-chat' }
  },
  stepfun: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://api.stepfun.com/v1',
    docs: 'https://platform.stepfun.com/docs',
    models: { 'step-2-16k': 'step-2-16k', '*': 'step-2-16k' }
  },
  siliconflow: {
    category: 'china',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.com/v1',
    docs: 'https://docs.siliconflow.cn/',
    models: { '*': '*' }
  },

  // ---------- local ----------
  ollama: {
    category: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    docs: 'https://github.com/ollama/ollama/blob/main/docs/openai.md',
    models: { '*': '*' }
  },
  vllm: {
    category: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8000/v1',
    docs: 'https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html',
    models: { '*': '*' }
  },
  lmstudio: {
    category: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    docs: 'https://lmstudio.ai/docs/app/server',
    models: { '*': '*' }
  },
  llamacpp: {
    category: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8080/v1',
    docs: 'https://github.com/ggml-org/llama.cpp/blob/master/docs/server.md',
    models: { '*': '*' }
  },
  sglang: {
    category: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:30000/v1',
    docs: 'https://docs.sglang.ai/backend/server.html',
    models: { '*': '*' }
  },
  tgi: {
    category: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8080/v1',
    docs: 'https://huggingface.co/docs/text-generation-inference/',
    models: { '*': '*' }
  },
  localai: {
    category: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8080/v1',
    docs: 'https://localai.io/docs/',
    models: { '*': '*' }
  },
  jan: {
    category: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:1337/v1',
    docs: 'https://jan.ai/docs/',
    models: { '*': '*' }
  },
  gpt4all: {
    category: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:4891/v1',
    docs: 'https://docs.gpt4all.io/',
    models: { '*': '*' }
  }
};

export const AUTH_STYLES = {
  bearer: null, // default: Authorization: Bearer <token>
  'x-api-key': { header: 'x-api-key', prefix: '' },
  'api-key': { header: 'api-key', prefix: '' },
  'x-goog-api-key': { header: 'x-goog-api-key', prefix: '' },
  none: { header: null, prefix: '' }
};

export function presetNames() {
  return Object.keys(PRESETS).sort();
}

export function getPreset(name) {
  return PRESETS[name] || null;
}
