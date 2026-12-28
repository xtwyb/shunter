// Offline evaluation harness: measures every candidate model on the *actual*
// channel (provider + key) with a tiny deterministic test bank, then writes the
// results back into capabilityTable. Opt-in only — nothing runs unless the
// operator sets evaluation.enabled: true in config.
//
// Design constraints:
//   - Deterministic grading only. No LLM-as-judge: every question is scored
//     by pure functions (number extraction, keyword coverage, format checks),
//     so a run is reproducible and costs zero judge tokens.
//   - Small bank: 6 capability dimensions x 3 questions. Enough to expose a
//     vision-challenged model or a dead channel, cheap enough to run on every
//     model rotation.
//   - Channel-honest: calls the upstream provider directly (same URL/auth
//     plumbing as the forwarding path), so seat-level breakage shows up in the
//     report as reachability failures instead of silently skewing scores.

import zlib from 'node:zlib';
import { convertRequest } from './convert.js';

const PNG_CHUNKS = new Map(); // color name -> data URL, built lazily

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function solidColorPng(name, r, g, b) {
  if (PNG_CHUNKS.has(name)) return PNG_CHUNKS.get(name);
  const W = 64;
  const H = 64;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor, no alpha
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 3);
    raw[row] = 0; // filter: none
    for (let x = 0; x < W; x++) {
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  const url = 'data:image/png;base64,' + png.toString('base64');
  PNG_CHUNKS.set(name, url);
  return url;
}

// ---- grading helpers (all pure, no model calls) ----

function extractNumbers(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/-?\d+(?:\.\d+)?/g)) out.add(Number(m[0]));
  return out;
}

function hasAny(text, patterns) {
  return patterns.some((re) => re.test(text));
}

// fact-coverage grader: score = share of required facts found in the reply
function factCoverage(text, facts) {
  let hit = 0;
  for (const fact of facts) if (String(text).includes(fact)) hit++;
  return facts.length ? hit / facts.length : 0;
}

// ---- the test bank ----
// Each question: { category, prompt, grade(reply) -> 0..1, image? }
// vision questions are built openai-style; convertRequest adapts them for
// anthropic providers. max_tokens is applied by the runner from config.

function buildTestBank() {
  const bank = [];
  const q = (category, prompt, grade, image) => bank.push({ category, prompt, grade, image });

  // math — numeric answers, graded by number extraction
  q('math', '计算 17×23 + 144÷12 的值。只回答最终数字，不要任何其他文字。', (t) =>
    extractNumbers(t).has(403) ? 1 : 0);
  q('math', '设 f(x) = 2x² - 5x + 3，求 f(4)。只回答数字。', (t) =>
    extractNumbers(t).has(15) ? 1 : 0);
  q('math', '从 1 加到 100 等于多少？只回答数字。', (t) => (extractNumbers(t).has(5050) ? 1 : 0));

  // reasoning — logic with verifiable conclusions
  q('reasoning', '甲比乙高，乙比丙高。三人中谁最矮？只回答一个字。', (t) =>
    /丙/.test(t) ? 1 : 0);
  q(
    'reasoning',
    "所有玫瑰都是花，有些花很快就枯萎。由此能否必然推出'有些玫瑰很快就枯萎'？只回答能或不能。",
    (t) => (/不能/.test(t) ? 1 : /能/.test(t) ? 0.5 : 0)
  );
  q(
    'reasoning',
    '前提1：如果明天下雨，运动会就会取消。前提2：明天下雨。结论：运动会取消了吗？只回答取消或不取消。',
    (t) => (/取消/.test(t) && !/不取消/.test(t) ? 1 : 0)
  );

  // code — structure and correctness markers, no execution of model output
  q(
    'code',
    "用Python写一个判断回文的函数，然后分别给出 'racecar' 和 'hello' 两个例子的调用结果。",
    (t) => {
      const hasCode = /(def |lambda )/.test(t);
      const examplesRight = hasAny(t, [/racecar[^]*?true|true[^]*?racecar/i]) && hasAny(t, [/hello[^]*?false|false[^]*?hello/i]);
      if (hasCode && examplesRight) return 1;
      if (hasCode && /true/i.test(t) && /false/i.test(t)) return 0.5;
      return 0;
    }
  );
  q(
    'code',
    '用Python写一个快速排序函数 quicksort(arr)，使用列表推导实现，禁止使用 sorted()。只给代码。',
    (t) => {
      const hasDef = /def\s+quicksort/.test(t);
      const hasPivot = /pivot/.test(t);
      const cheats = /sorted\s*\(/.test(t);
      if (hasDef && hasPivot && !cheats) return 1;
      if (hasDef && (hasPivot || /for\s+\w+\s+in/.test(t))) return 0.5;
      return 0;
    }
  );
  q(
    'code',
    '这段代码有什么bug？\ntotal = 0\nfor i in range(len(items)):\n    total += items[i+1]\n用一句话指出bug。',
    (t) => (hasAny(t, [/越界/, /IndexError/i, /out of range/i, /超出/, /off.by.one/i, /最后一[个项]/]) ? 1 : 0)
  );

  // longform — fact-coverage on a compact report (facts are numbers/names)
  const reportA =
    '某公司本季度经营情况：营收较去年同期增长12.5%，其中核心业务线贡献了主要增量。' +
    '研发投入占比提升至18%，新增专利申请23项。海外市场拓展顺利，东南亚区域签约客户数翻倍。' +
    '供应链通过与三家核心供应商签订长期协议，原材料成本下降约7%。';
  q(
    'longform',
    `阅读以下经营报告，用一段话总结核心要点，必须保留关键数字。\n\n${reportA}`,
    (t) => factCoverage(t, ['12.5', '18', '23', '7'])
  );
  const reportB =
    '某医院年度通报：全年门急诊量达到86万人次，同比增长9%。引进高层次医学人才15名，' +
    '新增3个省级重点专科。患者平均候诊时间从32分钟缩短到18分钟，满意度评分从89分提升至94分。';
  q(
    'longform',
    `阅读以下通报，用一段话总结，必须保留关键数字。\n\n${reportB}`,
    (t) => factCoverage(t, ['86', '15', '18', '94'])
  );
  const reportC =
    '某高校科研年报：全年科研经费4.2亿元，其中纵向课题占55%。发表论文1120篇，' +
    '其中SCI收录680篇。获国家科技奖2项，省部级奖19项。专利授权量301件，成果转化金额8000万元。';
  q(
    'longform',
    `阅读以下年报，用一段话总结，必须保留关键数字。\n\n${reportC}`,
    (t) => factCoverage(t, ['4.2', '1120', '680', '301'])
  );

  // chat — instruction following and basic writing format
  q(
    'chat',
    '帮我写一封正式的请假邮件：明天请一天年假。要求：有称呼、有请假事由说明、有落款。',
    (t) => {
      const salutation = /(您好|尊敬|领导)/.test(t);
      const body = /(请假|年假|休假)/.test(t);
      const closing = /(此致|敬礼|申请人|感谢|落款)/.test(t);
      return (salutation + body + closing) / 3;
    }
  );
  q('chat', "把这句话改写得更礼貌：'把报告给我'。只输出改写后的句子。", (t) =>
    hasAny(t, [/请/, /麻烦/, /谢谢/, /您/]) ? 1 : 0
  );
  q('chat', '指令遵循测试：只输出数字 7，不要输出任何其他字符。', (t) => {
    const trimmed = String(t).trim();
    if (trimmed === '7') return 1;
    if (extractNumbers(trimmed).has(7) && trimmed.length <= 20) return 0.5;
    return 0;
  });

  // vision — known solid-color images, answer is the color name
  const visionCases = [
    ['红色', solidColorPng('red', 255, 0, 0), [/红/]],
    ['绿色', solidColorPng('green', 0, 128, 0), [/绿/]],
    ['蓝色', solidColorPng('blue', 0, 0, 255), [/蓝/]]
  ];
  for (const [color, url, patterns] of visionCases) {
    q(
      'vision',
      `这张图片是什么颜色？只回答颜色名称。`,
      (t) => (hasAny(t, patterns) ? 1 : 0),
      url
    );
  }

  return bank;
}

// ---- request plumbing (mirrors forward.js URL/header construction) ----

function buildUrl(key, path, upstreamModel) {
  let base = key.baseUrl;
  if (upstreamModel && base.includes('{model}')) {
    base = base
      .split('{model}')
      .map((part, i) => (i === 0 ? part : `${encodeURIComponent(upstreamModel)}${part}`))
      .join('');
  }
  const suffix = path.replace(/^\/v1(?=\/|$)/, '');
  let url = `${base.replace(/\/+$/, '')}${suffix}`;
  const entries = Object.entries(key.query || {});
  if (entries.length) {
    url += (url.includes('?') ? '&' : '?') + entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  }
  return url;
}

function buildHeaders(key, protocol) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': 'shunter-eval'
  };
  const noAuth = key.authHeader === null;
  if (protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (!noAuth) headers['x-api-key'] = key.token;
  } else if (!noAuth) {
    headers.authorization = `Bearer ${key.token}`;
  }
  if (key.authHeader) {
    delete headers.authorization;
    delete headers['x-api-key'];
    const prefix = key.authPrefix ?? (key.authHeader === 'authorization' ? 'Bearer ' : '');
    headers[key.authHeader] = `${prefix}${key.token}`;
  }
  Object.assign(headers, key.headers || {});
  return headers;
}

function replyText(json, protocol) {
  if (protocol === 'anthropic') {
    const blocks = json?.content;
    if (!Array.isArray(blocks)) return '';
    return blocks.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n');
  }
  return json?.choices?.[0]?.message?.content || '';
}

// ---- the runner ----

// Which (provider, upstreamModel) pairs does the pool expose? Wildcard-only
// providers contribute their wildcard target. A models filter narrows by
// upstream model name.
export function evalTargets(config, { models } = {}) {
  const filter = Array.isArray(models) && models.length ? new Set(models) : null;
  const out = [];
  const seen = new Set();
  for (const provider of config.providers) {
    const names = new Set(Object.values(provider.models || {}));
    for (const upstreamModel of names) {
      if (!upstreamModel || upstreamModel === '*') continue;
      if (filter && !filter.has(upstreamModel)) continue;
      const id = `${provider.name}/${upstreamModel}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const seen2 = new Set();
      const keys = [...(provider.keys || [])]
        .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
        .filter((k) => {
          if (seen2.has(k.id)) return false;
          seen2.add(k.id);
          return true;
        })
        // Mirror Router.build: key objects in the normalized config lack
        // provider-level fields (baseUrl, headers, …) — splice them in so
        // buildUrl/buildHeaders below see the same shape the forwarding
        // path uses.
        .map((k) => ({
          ...k,
          baseUrl: provider.baseUrl,
          authHeader: provider.authHeader,
          authPrefix: provider.authPrefix,
          headers: provider.headers,
          query: provider.query,
          urlModel: provider.urlModel
        }));
      if (!keys.length) continue;
      out.push({ provider: provider.name, protocol: provider.protocol, upstreamModel, keys });
    }
  }
  return out;
}

// Budget estimate without calling anything: input tokens from prompt sizes,
// output capped by max_tokens.
export function planEvaluation(config, options = {}) {
  const bank = buildTestBank();
  const targets = evalTargets(config, options);
  const estInputPerQuestion = Math.ceil(
    bank.reduce((sum, q) => sum + q.prompt.length + (q.image ? q.image.length : 0), 0) / bank.length / 3
  );
  return {
    questions: bank.length,
    categories: [...new Set(bank.map((q) => q.category))],
    targets: targets.map((t) => ({ provider: t.provider, model: t.upstreamModel, keys: t.keys.length })),
    estTokensPerModel: {
      input: estInputPerQuestion * bank.length,
      output: config.evaluation.maxTokens * bank.length
    },
    estTokensTotal: {
      input: estInputPerQuestion * bank.length * targets.length,
      output: config.evaluation.maxTokens * bank.length * targets.length
    }
  };
}

async function askOneQuestion({ target, question, config, fetchImpl }) {
  const messages = [
    question.image
      ? { role: 'user', content: [{ type: 'text', text: question.prompt }, { type: 'image_url', image_url: { url: question.image } }] }
      : { role: 'user', content: question.prompt }
  ];
  let parsedBody = {
    model: target.upstreamModel,
    messages,
    max_tokens: config.evaluation.maxTokens,
    stream: false
  };
  if (target.protocol === 'anthropic') {
    parsedBody = convertRequest('openai', 'anthropic', parsedBody, { upstreamModel: target.upstreamModel });
  }
  // Rotate over ALL keys — token-plan pools often grant model entitlement to
  // only a few seats, so a fixed 3-seat probe would mark healthy models
  // unreachable. Start from the seat that answered the previous question to
  // skip past entitlement-starved keys after the first success.
  let lastError = null;
  let started = Date.now();
  const startIdx = target._preferredKeyIdx || 0;
  for (let i = 0; i < target.keys.length; i++) {
    const idx = (startIdx + i) % target.keys.length;
    const key = target.keys[idx];
    const url = buildUrl(key, '/v1/chat/completions', target.upstreamModel);
    started = Date.now();
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: buildHeaders(key, target.protocol),
        body: JSON.stringify(parsedBody),
        signal: AbortSignal.timeout(config.evaluation.timeoutMs)
      });
      const text = await res.text();
      if (!res.ok) {
        lastError = `HTTP ${res.status}: ${text.slice(0, 160)}`;
        continue;
      }
      const json = JSON.parse(text);
      const reply = replyText(json, target.protocol);
      target._preferredKeyIdx = idx;
      return { ok: true, reply, ms: Date.now() - started, key: key.id };
    } catch (err) {
      lastError = err.name === 'TimeoutError' ? 'timeout' : (err.message || String(err));
    }
  }
  return { ok: false, error: lastError, ms: Date.now() - started };
}

// Run the whole bank against every target. Returns a full report; callers
// decide what to persist. Failure of a question marks reachability, not
// capability: unreachable answers are excluded from capability averages.
export async function runEvaluation(config, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const bank = buildTestBank();
  const targets = evalTargets(config, options);
  const results = [];

  for (const target of targets) {
    const perCategory = {};
    let answered = 0;
    let unreachable = 0;
    const latencies = [];
    const failures = [];

    for (const question of bank) {
      const outcome = await askOneQuestion({ target, question, config, fetchImpl });
      if (!outcome.ok) {
        unreachable++;
        failures.push({ category: question.category, error: outcome.error });
        continue;
      }
      answered++;
      if (outcome.ms != null) latencies.push(outcome.ms);
      const score = question.grade(outcome.reply);
      const bucket = (perCategory[question.category] ??= []);
      bucket.push({ score, reply: String(outcome.reply).slice(0, 120) });
    }

    const capability = {};
    for (const [category, entries] of Object.entries(perCategory)) {
      capability[category] = Math.round((entries.reduce((s, e) => s + e.score, 0) / entries.length) * 100);
    }
    latencies.sort((a, b) => a - b);
    results.push({
      provider: target.provider,
      model: target.upstreamModel,
      capability,
      answered,
      unreachable,
      latency: {
        medianMs: latencies.length ? latencies[Math.floor(latencies.length / 2)] : null,
        p90Ms: latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.9))] : null
      },
      failures: failures.slice(0, 10),
      detail: perCategory
    });
  }

  return {
    ranAt: new Date().toISOString(),
    questions: bank.length,
    results,
    // Merge scores for the same upstream model name across providers so the
    // capabilityTable (keyed by model) gets the average of its channels.
    capabilityByModel() {
      const categories = [...new Set(bank.map((q) => q.category))];
      const acc = new Map(); // model -> { cat: {sum, n} }
      for (const r of results) {
        if (!Object.keys(r.capability).length) continue;
        const entry = acc.get(r.model) ?? Object.fromEntries(categories.map((c) => [c, { sum: 0, n: 0 }]));
        for (const [cat, val] of Object.entries(r.capability)) {
          entry[cat].sum += val;
          entry[cat].n += 1;
        }
        acc.set(r.model, entry);
      }
      const out = new Map();
      for (const [model, entry] of acc) {
        const caps = {};
        for (const [cat, { sum, n }] of Object.entries(entry)) if (n) caps[cat] = Math.round(sum / n);
        out.set(model, caps);
      }
      return out;
    }
  };
}
