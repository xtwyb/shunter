import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';

const BUCKET_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };
const CARRY_LIMIT = 256 * 1024;

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function makeUsage(input, output, total, cached) {
  const i = num(input);
  const o = num(output);
  const t = num(total);
  const c = num(cached);
  if (i === null && o === null && t === null) {
    return { input: 0, output: 0, total: 0, cached: 0, known: false };
  }
  const inputTokens = i ?? 0;
  const outputTokens = o ?? 0;
  return {
    input: inputTokens,
    output: outputTokens,
    total: t ?? inputTokens + outputTokens,
    cached: c ?? 0,
    known: true
  };
}

function cachedInputOf(protocol, usage) {
  if (protocol === 'anthropic') return usage.cache_read_input_tokens;
  return usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens;
}

export function usageFromJson(protocol, obj) {
  if (!obj || typeof obj !== 'object') return makeUsage(null, null, null);
  const usage = obj.usage && typeof obj.usage === 'object' ? obj.usage : null;
  if (!usage) return makeUsage(null, null, null);
  if (protocol === 'anthropic') {
    return makeUsage(usage.input_tokens, usage.output_tokens, usage.total_tokens, cachedInputOf(protocol, usage));
  }
  return makeUsage(usage.prompt_tokens, usage.completion_tokens, usage.total_tokens, cachedInputOf(protocol, usage));
}

// Pass-through transform that scans SSE `data:` lines for usage fields without
// altering the bytes the client receives.
export class UsageTap extends Transform {
  constructor(protocol) {
    super();
    this.protocol = protocol;
    this.carry = null;
    this.input = null;
    this.output = null;
    this.total = null;
    this.cached = null;
    this.seen = false;
  }

  _transform(chunk, encoding, callback) {
    try {
      this.scan(chunk);
    } catch {
      // stats must never break the proxy
    }
    this.push(chunk);
    callback();
  }

  _flush(callback) {
    try {
      if (this.carry && this.carry.length) this.handleLine(this.carry.toString('utf8'));
    } catch {
      // ignore
    }
    this.carry = null;
    callback();
  }

  scan(chunk) {
    const buf = this.carry && this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    let start = 0;
    let index;
    while ((index = buf.indexOf(10, start)) !== -1) {
      this.handleLine(buf.toString('utf8', start, index));
      start = index + 1;
    }
    this.carry = buf.subarray(start);
    if (this.carry.length > CARRY_LIMIT) this.carry = null;
  }

  handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      return;
    }
    this.extract(obj);
  }

  extract(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (this.protocol === 'openai') {
      const usage = obj.usage;
      if (usage && typeof usage === 'object') {
        const i = num(usage.prompt_tokens);
        if (i !== null) this.input = i;
        const o = num(usage.completion_tokens);
        if (o !== null) this.output = o;
        const t = num(usage.total_tokens);
        if (t !== null) this.total = t;
        const c = num(cachedInputOf(this.protocol, usage));
        if (c !== null) this.cached = c;
        if (i !== null || o !== null || t !== null) this.seen = true;
      }
      return;
    }
    if (obj.type === 'message_start' && obj.message?.usage) {
      const usage = obj.message.usage;
      const i = num(usage.input_tokens);
      if (i !== null) this.input = i;
      const o = num(usage.output_tokens);
      if (o !== null) this.output = o;
      const c = num(usage.cache_read_input_tokens);
      if (c !== null) this.cached = c;
      this.seen = true;
    } else if (obj.type === 'message_delta' && obj.usage) {
      const o = num(obj.usage.output_tokens);
      if (o !== null) {
        this.output = o; // cumulative count
        this.seen = true;
      }
      const i = num(obj.usage.input_tokens);
      if (i !== null) this.input = i;
    }
  }

  result() {
    if (!this.seen) return makeUsage(null, null, null);
    const inputTokens = this.input ?? 0;
    const outputTokens = this.output ?? 0;
    return {
      input: inputTokens,
      output: outputTokens,
      total: this.total ?? inputTokens + outputTokens,
      cached: this.cached ?? 0,
      known: true
    };
  }
}

function newAgg() {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    usageMissingRequests: 0
  };
}

function addAgg(agg, rec) {
  agg.requests++;
  agg.inputTokens += rec.input || 0;
  agg.outputTokens += rec.output || 0;
  agg.totalTokens += rec.total || (rec.input || 0) + (rec.output || 0);
  agg.cachedInputTokens += rec.cached || 0;
  if (!rec.known) agg.usageMissingRequests++;
}

function hitRate(agg) {
  return agg.inputTokens > 0 ? agg.cachedInputTokens / agg.inputTokens : 0;
}

function groupAdd(map, name, rec) {
  let agg = map.get(name);
  if (!agg) {
    agg = newAgg();
    map.set(name, agg);
  }
  addAgg(agg, rec);
}

function groupsOut(map, nameKey) {
  return [...map.entries()]
    .map(([name, agg]) => ({ [nameKey]: name, ...agg }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}

export function parseTime(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const str = String(value).trim();
  if (/^\d+$/.test(str)) return Number(str);
  const ms = Date.parse(str);
  return Number.isNaN(ms) ? fallback : ms;
}

export class UsageStore {
  constructor({ enabled = true, file = 'data/usage.jsonl' } = {}) {
    this.enabled = enabled;
    this.file = file || '';
    this.records = [];
    this.stream = null;
    if (this.enabled && this.file) this.open();
  }

  open() {
    try {
      fs.mkdirSync(path.dirname(path.resolve(this.file)), { recursive: true });
      try {
        const text = fs.readFileSync(this.file, 'utf8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const rec = JSON.parse(line);
            if (rec && typeof rec.ts === 'number') this.records.push(rec);
          } catch {
            // skip torn/corrupt line
          }
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      this.stream = fs.createWriteStream(this.file, { flags: 'a' });
      this.stream.on('error', () => {
        this.stream = null;
      });
    } catch {
      this.stream = null;
    }
  }

  record({ protocol, model, upstreamModel, provider, key, streamed, usage }) {
    if (!this.enabled) return;
    const rec = {
      ts: Date.now(),
      protocol,
      model,
      upstreamModel,
      provider,
      key,
      streamed: !!streamed,
      input: usage?.input ?? 0,
      output: usage?.output ?? 0,
      total: usage?.total ?? 0,
      cached: usage?.cached ?? 0,
      known: !!usage?.known
    };
    this.records.push(rec);
    if (this.stream) {
      try {
        this.stream.write(`${JSON.stringify(rec)}\n`);
      } catch {
        // disk errors are non-fatal for the gateway
      }
    }
  }

  totals() {
    const agg = newAgg();
    for (const rec of this.records) addAgg(agg, rec);
    return { ...agg, cacheHitRate: hitRate(agg) };
  }

  query({ from, to, bucket = 'hour', provider, model, key } = {}) {
    const now = Date.now();
    const toMs = parseTime(to, now + 1);
    const fromMs = parseTime(from, toMs - 24 * 3_600_000);
    const bucketName = BUCKET_MS[bucket] ? bucket : 'hour';
    const unit = BUCKET_MS[bucketName];

    const summary = newAgg();
    const buckets = new Map();
    const byProvider = new Map();
    const byModel = new Map();
    const byKey = new Map();
    const byProtocol = new Map();
    const byRoute = new Map();

    for (const rec of this.records) {
      if (!(rec.ts >= fromMs && rec.ts < toMs)) continue;
      if (provider && rec.provider !== provider) continue;
      if (model && rec.model !== model) continue;
      if (key && rec.key !== key) continue;

      addAgg(summary, rec);
      const start = Math.floor(rec.ts / unit) * unit;
      let bucketAgg = buckets.get(start);
      if (!bucketAgg) {
        bucketAgg = newAgg();
        buckets.set(start, bucketAgg);
      }
      addAgg(bucketAgg, rec);
      groupAdd(byProvider, rec.provider, rec);
      groupAdd(byModel, rec.model, rec);
      groupAdd(byKey, rec.key, rec);
      groupAdd(byProtocol, rec.protocol, rec);
      // Client-facing alias → concrete backend: shows where virtual models
      // actually sent traffic, per-request, without extra bookkeeping.
      groupAdd(byRoute, `${rec.model} → ${rec.provider}/${rec.upstreamModel}`, rec);
    }

    return {
      enabled: this.enabled,
      range: {
        from: new Date(fromMs).toISOString(),
        to: new Date(toMs).toISOString(),
        bucket: bucketName
      },
      summary: { ...summary, cacheHitRate: hitRate(summary) },
      buckets: [...buckets.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([start, agg]) => ({ start: new Date(start).toISOString(), ...agg })),
      byProvider: groupsOut(byProvider, 'provider'),
      byModel: groupsOut(byModel, 'model'),
      byKey: groupsOut(byKey, 'key'),
      byProtocol: groupsOut(byProtocol, 'protocol'),
      byRoute: groupsOut(byRoute, 'route')
    };
  }

  async close() {
    if (!this.stream) return;
    const stream = this.stream;
    this.stream = null;
    await new Promise((resolve) => stream.end(resolve));
  }
}
