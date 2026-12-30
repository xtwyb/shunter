# Shunter

**自托管的 AI 网关：根据每个请求的任务内容，自动分配合适的供应商与模型。**

[![CI](https://github.com/xtwyb/shunter/actions/workflows/ci.yml/badge.svg)](https://github.com/xtwyb/shunter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-green.svg)](./package.json)

[English](./README.md) | [简体中文](./README.zh-CN.md)

---

Shunter 在你所有的 LLM 前面暴露**一个 OpenAI / Anthropic 兼容端点**——OpenAI、Anthropic、DeepSeek、通义千问等 30+ 云端供应商，以及 Ollama / vLLM 等本地运行时。客户端只需请求**虚拟模型**（如 `shunter/auto`），Shunter 会分析请求中的任务特征，为*这一次请求*挑选最便宜 / 最智能 / 最强的可用后端；某个 Key 失效时自动切换到下一个。

它是 OpenRouter auto-router 的开源、自托管答案：你的 Key、你的数据、你的控制权，零锁定。

<p align="center">
  <img src="https://raw.githubusercontent.com/xtwyb/shunter/shunter/assets/demo.gif" width="900" alt="Shunter 演示：任务感知路由、用量分析与供应商管理" />
</p>
<p align="center">
  <img src="https://raw.githubusercontent.com/xtwyb/shunter/shunter/assets/dashboard-overview.png" width="32%" alt="总览：请求数、错误率与路由去向" />
  <img src="https://raw.githubusercontent.com/xtwyb/shunter/shunter/assets/dashboard-usage.png" width="32%" alt="用量：Token、缓存命中率与分供应商统计" />
  <img src="https://raw.githubusercontent.com/xtwyb/shunter/shunter/assets/dashboard-routing.png" width="32%" alt="路由预览：候选模型的能力与成本对比" />
</p>

## 为什么选 Shunter

| | Shunter | LiteLLM / New API | OpenRouter |
| --- | --- | --- | --- |
| 任务感知路由（逐请求） | ✅ 内置分析器 + 策略 | ⚠️ 仅手动 / fallback | ✅ 但仅云端 |
| 虚拟模型（`shunter/auto`） | ✅ | ❌ | ✅ |
| 随处部署（自托管、单 Node 进程、零依赖） | ✅ | ⚠️ 笨重 | ❌ SaaS |
| Key 故障切换 + 健康探测 + 会话亲和 | ✅ | 部分 | ✅ |
| 双向协议转换（OpenAI ⇄ Anthropic，含 SSE 流） | ✅ | 部分 | ✅ |
| 供应商接入即**纯数据预设**（新增一条 = 改一个数据文件） | ✅ 42 个预设 | 每家要写代码 | n/a |
| 按供应商/模型/Key 的用量统计 | ✅ 内置面板 | ✅ | ✅ |

## 快速开始

```bash
git clone https://github.com/xtwyb/shunter.git && cd shunter
cp config.example.json config.json
export OPENAI_API_KEY_1=sk-... DEEPSEEK_API_KEY=sk-... ANTHROPIC_API_KEY=sk-ant-...
npm start            # node src/index.js --config config.json
```

三个虚拟模型 `shunter/auto`（smart）、`shunter/cheap`（economic）、`shunter/best`（best）为内置能力——不写 `virtualModels` 也可直接使用。声明该段可覆盖默认或追加自定义别名。

任意 OpenAI 兼容客户端指向 `http://127.0.0.1:8787/v1`：

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"shunter/auto","messages":[{"role":"user","content":"重构这个函数"}]}'
```

响应头会告诉你 Shunter 做了什么决定：

```
x-shunter-policy: smart                       ← 生效的路由策略
x-shunter-routed-to: deepseek/deepseek-chat    ← 供应商/上游模型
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

`config.json` 以只读方式挂载（内含密钥）。将 `"usage": { "file": "/data/usage.jsonl" }` 写入配置即可把用量持久化到数据卷。

## 接入示例

可直接复制的接入指南在 [`examples/`](./examples/)：

| 客户端 | 协议 | 请求的模型 |
| --- | --- | --- |
| [Claude Code](./examples/claude-code/) | Anthropic | `shunter/auto` |
| [Cursor](./examples/cursor/) | OpenAI | `shunter/auto` |
| [OpenAI SDK](./examples/openai-sdk/)（Node / Python） | OpenAI | `shunter/auto` |
| [LangChain](./examples/langchain/) | OpenAI | `shunter/auto` |
| [Ollama 作为本地后端](./examples/ollama/) | OpenAI | `ollama/llama-local` |

任何兼容 OpenAI 或 Anthropic 的客户端都可以直接指向 `http://127.0.0.1:8787`，无需改 SDK。

## 路由策略

每个请求由四种可配置策略之一裁决：

| 策略 | 含义 |
| --- | --- |
| `pinned` | 客户端指定了具体别名——网关按该模型服务（含故障切换）。默认。 |
| `economic` | 按混合输入+输出 $/M 选最便宜的存活候选。 |
| `smart` | 按*识别出的任务*选**性价比最高**的候选——招牌策略。 |
| `best` | 综合基准分最高者，不计成本。 |

可全局默认、按别名、或按虚拟模型指定：

```json
{
  "routing": {
    "defaultPolicy": "pinned",
    "policies": { "my-alias": "economic" }
  },
  "virtualModels": {
    "shunter/auto":  { "policy": "smart"    },
    "shunter/cheap": { "policy": "economic" },
    "shunter/best":  { "policy": "best"     }
  }
}
```

**显式锁定单个供应商。** 任意请求都可用 `provider/model` 绕过虚拟模型选择：

```bash
{"model": "deepseek/deepseek-chat", "messages": [...]}
```

第一段必须是已配置的供应商名，其余部分是该供应商的模型别名（或通配透传）。显式寻址永远优先于虚拟模型——需要“就要这个后端”时的逃生通道。

**调节 `economic` 与 `smart`。** `economic` 对轻任务仍是最便宜优先，但会随难度升级：`complexity ≥ cheapThreshold` 时把弱模型压后，`complexity ≥ strongThreshold` 时能力优先、成本只做平局裁决。`smart` 在分析器置信度低于 `minConfidence` 时回退到 `economic`，不基于误判下注。

```json
"routing": {
  "economic": { "cheapThreshold": 0.4, "strongThreshold": 0.75 },
  "smart": { "minConfidence": 0.6 }
}
```

## 任务感知路由如何工作

`smart` 从不瞎猜。轻量分析器从请求体提取任务信号——`code`（代码）、`math`（数学）、`reasoning`（推理）、`longform`（长文）、`vision`（视觉）——然后为每个存活候选打分：

```
score = Σ (能力[信号] × 权重[信号]) / 混合_$每百万
```

能力与价格以内置数据表随包发布（可用 `capabilityTable` / `benchmarkTable` / 供应商级 `cost` 覆盖），于是数学密集的提问会落到 DeepSeek-R1 一类的推理模型，闲聊会落到便宜的 4o-mini 档位，重构需求则优先强代码模型——全自动、全透明、逐请求生效。可在管理台 **Routing 预览** 里先试后用。

## 供应商预设——零代码全覆盖

供应商是**数据，不是代码**。[`src/data/providers.js`](./src/data/providers.js) 中每个条目只声明 `baseUrl`、鉴权风格与默认模型别名；配置里引用即可：

```json
{ "name": "deepseek", "preset": "deepseek", "keys": [{ "token": "${DEEPSEEK_API_KEY}" }] }
```

内置 42 个预设：

- **国际：** OpenAI、Anthropic、Mistral、xAI、Perplexity、NVIDIA、Gemini（OpenAI 兼容）
- **云端/聚合：** Cerebras、SambaNova、OpenRouter、Groq、Together、Fireworks、DeepInfra、Hyperbolic、Novita、Nebius、OVH
- **国内：** DeepSeek、Moonshot（Kimi）、智谱（GLM）、通义/DashScope（含国际版）、豆包、混元、千帆、讯飞星火、MiniMax、阶跃、SiliconFlow
- **本地运行时：** Ollama、vLLM、LM Studio、llama.cpp、SGLang、TGI、LocalAI、Jan、GPT4All

没有预设的任意 OpenAI 兼容端点同样可用——`protocol`、`baseUrl`、`models`、`keys` 四个字段即可。新增预设是纯数据 PR，CI 快照测试自动校验 URL 拼接与鉴权头。

## 一个端点，两种协议

- **OpenAI 协议：** `/v1/chat/completions`、`/v1/completions`、`/v1/embeddings`
- **Anthropic 协议：** `/v1/messages`、`/v1/messages/count_tokens`
- 聊天端点可由**任意协议**的供应商服务——OpenAI 客户端可以打到只有 Anthropic 协议的上游，反之亦然；请求体、响应体、SSE 流、错误格式全量互译。本地 Ollama 兜底时 Claude Code 也照常工作。
- `/v1/models` 同时列出你的别名与虚拟模型。

## 可靠性，开箱即用

- **Key 池故障切换：** 5xx / 429 / 401 / 403 / 网络错误即刻切到下一个 Key，指数退避冷却，尊重 `Retry-After`。
- **主动健康探测：** 请求失败与后台巡检会按各自原生协议探测每个 Key；失效 Key 自动冷却、自动恢复。
- **会话亲和：** 进行中的会话固定在相同供应商/模型/Key 上，上下文与格式不会中途跳变。
- **负载均衡：** 新会话选负载最轻的 Key（在途请求 → 近 60s 速率 → 最久未用），支持主备 Key 优先级分层。
- **Token 用量统计：** 按供应商/模型/Key、输入/输出分开计量，JSONL 持久化，面板与 `/admin/stats` 可查。

## 管理台与管理 API

内置深色管理台位于 `/dashboard`：

- **Overview** —— 请求数/错误率/故障切换计数，Key 健康，以及每个别名实际落到了哪个后端
- **Usage** —— 用量时序与分维度统计
- **Providers** —— 从预设注册表添加/编辑供应商，并可删除单个 Key；读取时 Key 掩码、原子写回配置文件（无需重启）
- **Routing** —— 任务感知路由预览与虚拟模型编辑器
- **Settings** —— 评测、路由策略、探活/故障切换/会话粘性等开关与访问令牌（写回配置文件）

无界面场景用 `GET`/`PUT /admin/config`、`POST /admin/providers`、`DELETE /admin/providers/:name`、`DELETE /admin/providers/:name/keys/:id`、`POST /admin/routing/preview`、`POST /admin/reload`、`GET /admin/stats`、`GET /admin/usage`，用 `auth.adminToken` 保护。

**离线评测（默认关闭）。** 在配置中打开 `"evaluation": { "enabled": true }` 后，`POST /admin/eval` 会用内置题目集对存活候选实测打分并持久化（`GET /admin/eval/results` 查看）。判卷是确定性的，单次只消耗几百 token，成本可忽略；标记为 `source: "measured"` 的分数会在内置表中优先采用。

**基准同步。** `POST /admin/sync-benchmarks` 按你声明的 `benchmarks.sources`（URL + 字段映射）刷新公开基准快照，实测过的模型不会被覆盖。两个功能默认都不启用，不打开就不会产生任何真实调用。

## 配置

配置是单个 JSON 文件（`SHUNTER_CONFIG` 或 `--config`），支持 `${ENV_VAR}` / `${ENV_VAR:-默认值}` 展开，密钥不落盘。要点：

| 字段 | 用途 |
| --- | --- |
| `listen` | 监听地址（默认 `127.0.0.1:8787`） |
| `auth.clientKeys` | 网关客户端鉴权（OpenAI `Authorization` / Anthropic `x-api-key`） |
| `auth.adminToken` | 保护 `/admin/*` |
| `providers[].preset` | 继承预设注册表条目，可随意覆盖 `models`、`baseUrl`、`headers`、`query`、`cost`、`authStyle` |
| `providers[].models` | 别名 → 上游模型映射（`"*": "*"` = 原样透传） |
| `providers[].urlModel` | 模型放 URL 的端点：`.../models/{model}/invoke` |
| `virtualModels` | 虚拟别名 + 按模型策略（不配置时内置三件套） |
| `routing` | 默认策略 + 按别名策略 |
| `pricing` / `capabilityTable` / `benchmarkTable` | 覆盖内置价格与能力表 |
| `evaluation` | 可选的离线评测（`enabled`、`maxTokens`、`timeoutMs`） |
| `benchmarks` | `/admin/sync-benchmarks` 的基准数据源（`sources`、`syncIntervalMs`） |
| `failover` / `probe` / `sessionAffinity` / `usage` | 可靠性与可观测性参数（默认即合理） |

完整示例：[`config.example.json`](./config.example.json)。

## 参与贡献

开发环境、测试和 PR 要求见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

- **加供应商：** 改 [`src/data/providers.js`](./src/data/providers.js)——几行数据，零路由逻辑。CI 预设快照测试自动校验每个条目的 URL 拼接与鉴权头。
- **加模型价格/基准：** 扩展 [`src/data/pricing.js`](./src/data/pricing.js) / [`src/data/benchmarks.js`](./src/data/benchmarks.js)。
- **改进路由器：** 分析器与策略位于 [`src/analyzer.js`](./src/analyzer.js) 与 [`src/strategy/`](./src/strategy/)——纯函数、全单测、易于推理。

```bash
npm test    # 112 个测试，node --test，零外部 dev 依赖
```

## 许可证

[MIT](./LICENSE)
