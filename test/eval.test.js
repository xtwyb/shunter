import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/config.js';
import { planEvaluation, runEvaluation, evalTargets } from '../src/eval.js';
import { computeSyncPlan, syncTargets, collectBenchmarks } from '../src/sync.js';

function baseConfig(overrides = {}) {
  return normalizeConfig({
    providers: [
      {
        name: 'p1',
        preset: 'openai',
        baseUrl: 'https://p1.test/v1',
        protocol: 'openai',
        keys: [{ id: 'k1', token: 't1' }],
        models: { 'model-a': 'model-a', 'model-b': 'model-b' }
      }
    ],
    ...overrides
  });
}

// ---- config schema ----

test('evaluation is disabled by default and normalizes bounds', () => {
  const config = baseConfig();
  assert.equal(config.evaluation.enabled, false);
  assert.equal(config.evaluation.maxTokens, 500);
  assert.equal(config.evaluation.timeoutMs, 120_000);
});

test('evaluation must be explicitly enabled and clamps tunables', () => {
  const config = baseConfig({ evaluation: { enabled: true, maxTokens: 1200.7, timeoutMs: 500 } });
  assert.equal(config.evaluation.enabled, true);
  assert.equal(config.evaluation.maxTokens, 1200);
  assert.equal(config.evaluation.timeoutMs, 1000);
});

test('benchmarks sources validate required fields and default off', () => {
  const config = baseConfig();
  assert.deepEqual(config.benchmarks.sources, []);
  assert.equal(config.benchmarks.syncIntervalMs, 0);
  assert.throws(() => baseConfig({ benchmarks: { sources: [{ name: 'x', url: 'ftp://bad' }] } }));
  const withSource = baseConfig({
    benchmarks: { sources: [{ name: 'arena', url: 'https://m.test/lb', modelField: 'model', scoreField: 'elo' }] }
  });
  assert.equal(withSource.benchmarks.sources.length, 1);
  assert.deepEqual(withSource.benchmarks.sources[0].toRange, [0, 100]);
});

// ---- test bank + grading ----

test('planEvaluation reports the bank shape without network calls', () => {
  const plan = planEvaluation(baseConfig(), {});
  assert.ok(plan.questions >= 18);
  for (const cat of ['math', 'reasoning', 'code', 'longform', 'chat', 'vision']) {
    assert.ok(plan.categories.includes(cat), `missing category ${cat}`);
  }
  assert.deepEqual(plan.targets.map((t) => t.model).sort(), ['model-a', 'model-b']);
  assert.ok(plan.estTokensPerModel.input > 0);
  assert.ok(plan.estTokensPerModel.output > 0);
});

test('evalTargets: models filter narrows and dedupes wildcard targets', () => {
  const config = normalizeConfig({
    providers: [
      {
        name: 'wild',
        preset: 'openai',
        baseUrl: 'https://w.test/v1',
        protocol: 'openai',
        keys: [{ id: 'wk', token: 't' }],
        models: { '*': '*' }
      },
      {
        name: 'p1',
        preset: 'openai',
        baseUrl: 'https://p1.test/v1',
        protocol: 'openai',
        keys: [{ id: 'k1', token: 't' }],
        models: { 'm-x': 'model-x', 'm-dup': 'model-x' }
      }
    ]
  });
  const all = evalTargets(config, {});
  // wildcard '*' is not itself a target
  assert.ok(all.every((t) => t.upstreamModel !== '*'));
  // deduped upstream model names per provider
  const p1 = all.filter((t) => t.provider === 'p1');
  assert.equal(p1.length, 1);
  const filtered = evalTargets(config, { models: ['model-x'] });
  assert.ok(filtered.every((t) => t.upstreamModel === 'model-x'));
});

function fakeEvalServer(scores) {
  // fetchImpl returning canned completion per question; emulates an openai
  // provider whose replies are graded deterministically.
  let call = 0;
  return async () => {
    const reply = scores[call++ % scores.length] ?? '';
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: reply } }] }),
      json: async () => ({ choices: [{ message: { content: reply } }] })
    };
  };
}

test('runEvaluation: correct answers score, unreachable questions do not zero capability', async () => {
  const config = baseConfig({ evaluation: { enabled: true } });
  // Bank order: math×3, reasoning×3, … — so 403 scores math Q1 and 丙
  // lands on reasoning Q1 (index 3).
  const fetchImpl = fakeEvalServer([
    '403', 'nope', 'nope', '丙',
    'blank', 'blank', 'blank', 'blank', 'blank', 'blank',
    'blank', 'blank', 'blank', 'blank', 'blank', 'blank',
    'blank', 'blank'
  ]);
  const report = await runEvaluation(config, { fetchImpl, models: ['model-a'] });
  const result = report.results[0];
  assert.equal(result.model, 'model-a');
  assert.equal(result.capability.math, 33); // only 1 of 3 right
  assert.equal(result.capability.reasoning, 33);
  // unreachable/blank questions were answered (returned a string) so they
  // score 0 but count as answered
  assert.ok(result.answered + result.unreachable >= 6);
});

test('runEvaluation: failures mark reachability, not capability', async () => {
  const config = baseConfig({ evaluation: { enabled: true, timeoutMs: 2000 } });
  const fetchImpl = async () => ({ ok: false, status: 500, text: async () => 'boom' });
  const report = await runEvaluation(config, { fetchImpl, models: ['model-a'] });
  const result = report.results[0];
  assert.equal(result.answered, 0);
  assert.equal(result.unreachable, report.questions);
  assert.deepEqual(result.capability, {});
  assert.equal(report.capabilityByModel().size, 0);
});

test('runEvaluation: rotates past denied seats and sticks to the working one', async () => {
  const config = normalizeConfig({
    providers: [
      {
        name: 'pool',
        preset: 'openai',
        baseUrl: 'https://pool.test/v1',
        protocol: 'openai',
        // entitlement-starved seat first (priority 0), healthy seat second
        keys: [
          { id: 'dead-seat', token: 't0', priority: 0 },
          { id: 'good-seat', token: 't1', priority: 1 }
        ],
        models: { 'model-a': 'model-a' }
      }
    ],
    evaluation: { enabled: true }
  });
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const token = opts.headers.authorization;
    calls.push(token);
    if (token.endsWith('t0')) {
      return { ok: false, status: 403, text: async () => '{"error":{"message":"Access to model denied"}}' };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '403' } }] })
    };
  };
  const report = await runEvaluation(config, { fetchImpl, models: ['model-a'] });
  assert.equal(report.results[0].answered, report.questions);
  assert.equal(report.results[0].unreachable, 0);
  // '403' only satisfies math Q1 (the pages question): 1/3 → 33.
  assert.equal(report.results[0].capability.math, 33);
  // Q1 probed both seats, every later question went straight to the good one.
  assert.equal(calls.length, report.questions + 1);
  assert.ok(calls.slice(1).every((t) => t.endsWith('t1')));
});

// ---- sync: precedence and plan computation ----

test('computeSyncPlan never overwrites measured models and respects pricing overwrite flag', () => {
  const raw = {
    pricing: { 'model-a': { input: 1, output: 2 } },
    capabilityTable: { 'model-a': { chat: 90, source: 'measured' } },
    benchmarkTable: { 'model-a': 88, 'model-b': 70 }
  };
  const collected = {
    pricing: {
      'model-a': { input: 10, output: 20 },
      'model-b': { input: 0.1, output: 0.2 }
    },
    benchmarkTable: { 'model-a': 95, 'model-b': 72 }
  };
  // default: fill-missing pricing only, benchmark overwritten, measured skipped
  const plan = computeSyncPlan(raw, collected, {});
  assert.equal(plan.pricingChanges.length, 1); // model-b only
  assert.equal(plan.pricingChanges[0].model, 'model-b');
  assert.deepEqual(plan.benchmarkChanges.map((c) => c.model), ['model-b']);
  assert.deepEqual(plan.skippedMeasured, ['model-a']);
  // explicit overwrite pricing replaces the operator-tuned entry
  const plan2 = computeSyncPlan(raw, collected, { overwritePricing: true });
  assert.equal(plan2.pricingChanges.length, 2);
  const modelA = plan2.pricingChanges.find((c) => c.model === 'model-a');
  assert.deepEqual(modelA.previous, { input: 1, output: 2 });
  // benchmark overwrite off: only new entries
  const plan3 = computeSyncPlan(raw, collected, { overwriteBenchmarks: false });
  assert.equal(plan3.benchmarkChanges.length, 0);
});

test('computeSyncPlan tolerates a null raw config', () => {
  const plan = computeSyncPlan(null, { pricing: { m: { input: 1, output: 1 } }, benchmarkTable: { m: 5 } }, {});
  assert.equal(plan.pricingChanges.length, 1);
  assert.equal(plan.benchmarkChanges.length, 1);
});

test('syncTargets: unique upstream models, respects filter', () => {
  const config = baseConfig();
  assert.deepEqual(syncTargets(config).sort(), ['model-a', 'model-b']);
  assert.deepEqual(syncTargets(config, { models: ['model-a'] }), ['model-a']);
});

test('collectBenchmarks: one broken source does not sink the others', async () => {
  const config = baseConfig({
    benchmarks: {
      sources: [
        { name: 'good', url: 'https://good.test/lb', modelField: 'model', scoreField: 'elo', fromRange: [1000, 1400] },
        { name: 'bad', url: 'https://bad.test/lb', modelField: 'model', scoreField: 'elo' }
      ]
    }
  });
  const fetchImpl = async (url) => {
    if (url === 'https://good.test/lb') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ model: 'model-a', elo: 1200 }, { model: 'model-b', elo: 1300 }] })
      };
    }
    if (url === 'https://bad.test/lb') return { ok: false, status: 503, json: async () => ({}) };
    // openrouter: model-b carries the "-1" router placeholder — must be skipped
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: 'vendor/model-a', pricing: { prompt: '0.000001', completion: '0.000003' } },
          { id: 'vendor/model-b', pricing: { prompt: '-1', completion: '-1' } }
        ]
      })
    };
  };
  const report = await collectBenchmarks(config, { fetchImpl, timeoutMs: 5000 });
  assert.equal(report.errors.length, 1);
  assert.equal(report.errors[0].source, 'bad');
  // elo 1200 in [1000,1400] -> (1200-1000)/400 = 50
  assert.equal(report.benchmarkTable['model-a'], 50);
  assert.equal(report.benchmarkTable['model-b'], 75);
  // negative placeholder pricing never lands (would game the smart strategy)
  assert.equal(report.pricing['model-b'], undefined);
  // 0.000001 USD/token -> 1 USD/M input
  assert.deepEqual(report.pricing['model-a'], { input: 1, output: 3 });
});
