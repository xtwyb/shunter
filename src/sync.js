// Benchmark/pricing sync: pulls fresh public data into config tables so the
// strategy layer stops working from static snapshots.
//
// Built-in source: OpenRouter's public models API (no auth) for per-token
// pricing. Custom sources (config `benchmarks.sources`) supply headline
// benchmark scores — LMArena mirrors, Artificial Analysis exports, anything
// reachable as JSON with { model, score } rows.
//
// Precedence contract with the offline evaluation harness (src/eval.js):
// measured data wins. A capabilityTable entry carrying
// `source: "measured"` is never overwritten by a sync — the operator ran a
// real evaluation on their real channels, and no website knows better.

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

// Unique upstream model names the gateway actually exposes — sync never
// bloats config with hundreds of unrelated entries from the public APIs.
export function syncTargets(config, { models } = {}) {
  const filter = Array.isArray(models) && models.length ? new Set(models) : null;
  const names = new Set();
  for (const provider of config.providers) {
    for (const upstreamModel of Object.values(provider.models || {})) {
      if (!upstreamModel || upstreamModel === '*') continue;
      if (filter && !filter.has(upstreamModel)) continue;
      names.add(upstreamModel);
    }
  }
  return [...names];
}

function toPerMillion(usdPerToken) {
  const n = Number(usdPerToken);
  // OpenRouter marks router/pseudo models (e.g. openrouter/auto) with -1 or
  // "any" placeholders — non-positive or non-finite values must never become
  // pricing, or a negative cost would game the smart strategy.
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 1e6 * 1e6) / 1e6; // USD per 1M tokens, µ-cent precision
}

async function fetchOpenRouterPricing(targets, { fetchImpl, timeoutMs }) {
  const res = await fetchImpl(OPENROUTER_MODELS_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`openrouter: HTTP ${res.status}`);
  const body = await res.json();
  const rows = Array.isArray(body?.data) ? body.data : [];
  const byId = new Map();
  const byBare = new Map();
  for (const row of rows) {
    if (typeof row?.id !== 'string') continue;
    byId.set(row.id, row);
    const bare = row.id.includes('/') ? row.id.split('/').pop() : row.id;
    if (!byBare.has(bare)) byBare.set(bare, row); // first match wins
  }
  const pricing = {};
  for (const target of targets) {
    const row = byId.get(target) ?? byBare.get(target);
    if (!row) continue;
    const input = toPerMillion(row.pricing?.prompt);
    const output = toPerMillion(row.pricing?.completion);
    if (input == null || output == null) continue;
    pricing[target] = { input, output };
  }
  return pricing;
}

function scaleScore(value, source) {
  const fromRange = Array.isArray(source.fromRange) ? source.fromRange : null;
  const [toMin, toMax] = Array.isArray(source.toRange) ? source.toRange : [0, 100];
  if (fromRange && fromRange[1] > fromRange[0]) {
    const t = (value - fromRange[0]) / (fromRange[1] - fromRange[0]);
    return Math.min(toMax, Math.max(toMin, Math.round(toMin + t * (toMax - toMin))));
  }
  return Math.min(toMax, Math.max(toMin, Math.round(value)));
}

async function fetchCustomSource(source, targets, { fetchImpl, timeoutMs }) {
  const res = await fetchImpl(source.url, {
    headers: { accept: 'application/json', ...(source.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  const rows = Array.isArray(body) ? body : (Array.isArray(body?.data) ? body.data : null);
  if (!rows) throw new Error('payload is neither an array nor { data: [...] }');
  const wanted = new Set(targets);
  const scores = {};
  for (const row of rows) {
    const name = row?.[source.modelField];
    const raw = Number(row?.[source.scoreField]);
    if (typeof name !== 'string' || !wanted.has(name) || !Number.isFinite(raw)) continue;
    scores[name] = scaleScore(raw, source);
  }
  return scores;
}

// Phase 1: gather fresh data from every source. Errors are per-source — one
// unreachable mirror must not sink the OpenRouter pricing sync.
export async function collectBenchmarks(config, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const targets = syncTargets(config, options);
  const report = { pricing: {}, benchmarkTable: {}, errors: [], targets };

  try {
    report.pricing = await fetchOpenRouterPricing(targets, { fetchImpl, timeoutMs });
  } catch (err) {
    report.errors.push({ source: 'openrouter', error: err.message });
  }
  for (const source of config.benchmarks.sources) {
    try {
      Object.assign(report.benchmarkTable, await fetchCustomSource(source, targets, { fetchImpl, timeoutMs }));
    } catch (err) {
      report.errors.push({ source: source.name, error: err.message });
    }
  }
  return report;
}

// Phase 2: decide the diff against the raw config. Measured models keep
// their benchmark entry; pricing follows the overwrite flag (operators often
// hand-tune pricing deliberately, so default is fill-missing-only).
export function computeSyncPlan(raw, collected, { overwritePricing = false, overwriteBenchmarks = true } = {}) {
  const measured = new Set(
    Object.entries(raw?.capabilityTable || {})
      .filter(([, caps]) => caps && caps.source === 'measured')
      .map(([model]) => model)
  );
  const pricingChanges = [];
  const benchmarkChanges = [];
  const skippedMeasured = [];
  for (const [model, price] of Object.entries(collected.pricing)) {
    const existing = raw?.pricing?.[model];
    if (existing && !overwritePricing) continue;
    pricingChanges.push({ model, price, previous: existing || null });
  }
  for (const [model, score] of Object.entries(collected.benchmarkTable)) {
    if (measured.has(model)) {
      skippedMeasured.push(model);
      continue;
    }
    const existing = raw?.benchmarkTable?.[model];
    if (existing != null && !overwriteBenchmarks) continue;
    benchmarkChanges.push({ model, score, previous: existing ?? null });
  }
  return { pricingChanges, benchmarkChanges, skippedMeasured };
}
