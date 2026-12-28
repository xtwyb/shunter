import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePolicy, planRouting, rankCandidates, listStrategies } from '../src/strategy/index.js';
import { blendedCostPerM } from '../src/data/pricing.js';
import { normalizeConfig } from '../src/config.js';

const config = { routing: {}, pricing: {}, capabilityTable: {}, benchmarkTable: {} };

function candidate(keyId, model, extra = {}) {
  return {
    key: { id: keyId, provider: 'p', ...extra },
    upstreamModel: model,
    alias: model
  };
}

test('lists the three scoring strategies', () => {
  const names = listStrategies().map((s) => s.name);
  assert.deepEqual(names.sort(), ['best', 'economic', 'smart']);
});

test('resolvePolicy: vmodel policy wins, then per-alias, then default, then pinned', () => {
  assert.equal(resolvePolicy({ routing: {} }, 'x', { policy: 'best' }), 'best');
  assert.equal(resolvePolicy({ routing: { policies: { x: 'smart' } } }, 'x', null), 'smart');
  assert.equal(resolvePolicy({ routing: { defaultPolicy: 'economic' } }, 'x', null), 'economic');
  assert.equal(resolvePolicy({}, 'x', null), 'pinned');
});

test('economic: cheaper model ranks first', () => {
  const pool = [candidate('a', 'gpt-4o'), candidate('b', 'gpt-4o-mini')];
  const ranked = rankCandidates(pool, 'economic', { config, profile: null, alias: 'm' });
  assert.equal(ranked[0].upstreamModel, 'gpt-4o-mini');
  assert.equal(ranked[0].strategyRank, 0);
  assert.equal(ranked[1].upstreamModel, 'gpt-4o');
  assert.ok(ranked[0].strategyExplain.costPerM < ranked[1].strategyExplain.costPerM);
});

test('economic: unknown prices count as free and sort first', () => {
  const pool = [candidate('a', 'gpt-4o'), candidate('b', 'my-selfhosted-model')];
  const ranked = rankCandidates(pool, 'economic', { config, profile: null, alias: 'm' });
  assert.equal(ranked[0].upstreamModel, 'my-selfhosted-model');
  assert.equal(ranked[0].strategyExplain.priced, false);
});

test('best: highest benchmark ranks first', () => {
  const pool = [candidate('a', 'gpt-4o-mini'), candidate('b', 'claude-opus-4-1')];
  const ranked = rankCandidates(pool, 'best', { config, profile: null, alias: 'm' });
  assert.equal(ranked[0].upstreamModel, 'claude-opus-4-1');
  assert.ok(ranked[0].strategyExplain.benchmark > ranked[1].strategyExplain.benchmark);
});

test('smart: capability-per-dollar for the detected task', () => {
  // A math task: deepseek-reasoner (cheap, math 95) should beat
  // claude-opus-4-1 (expensive, math 93) on value.
  const pool = [candidate('a', 'claude-opus-4-1'), candidate('b', 'deepseek-reasoner')];
  const ranked = planRouting(
    pool.map((c) => ({ ...c })),
    'smart',
    {
      config,
      protocol: 'openai',
      alias: 'm',
      parsedBody: { messages: [{ role: 'user', content: 'solve this differential equation, prove the theorem' }] }
    }
  );
  assert.equal(ranked[0].upstreamModel, 'deepseek-reasoner');
  assert.ok(ranked[0].strategyExplain.value > ranked[1].strategyExplain.value);
});

test('smart without task signals weighs chat capability against cost', () => {
  // Plain conversation: chat capability per dollar. gpt-4o-mini (chat 85 at
  // ~$0.75/M blended) beats gpt-4o (chat 92 at ~$12.5/M) on value.
  const pool = [candidate('a', 'gpt-4o'), candidate('b', 'gpt-4o-mini')];
  const ranked = planRouting(pool, 'smart', { config, protocol: 'openai', alias: 'm', parsedBody: { messages: [] } });
  assert.equal(ranked[0].upstreamModel, 'gpt-4o-mini');
});

test('pinned / unknown policies keep the original order untouched', () => {
  const pool = [candidate('a', 'gpt-4o'), candidate('b', 'gpt-4o-mini')];
  const ranked = rankCandidates(pool, 'pinned', { config, profile: null, alias: 'm' });
  assert.equal(ranked[0].upstreamModel, 'gpt-4o');
  assert.equal(ranked[0].strategyRank, undefined);
});

test('config cost overrides beat built-in pricing', () => {
  const custom = {
    routing: {},
    pricing: {},
    capabilityTable: {},
    benchmarkTable: {},
    providers: []
  };
  const pool = [candidate('a', 'gpt-4o'), candidate('b', 'gpt-4o-mini', { cost: { 'gpt-4o-mini': { input: 999, output: 999 } } })];
  const ranked = rankCandidates(pool, 'economic', { config: custom, profile: null, alias: 'm' });
  // gpt-4o ($2.5/$10) now undercuts the overridden gpt-4o-mini ($999)
  assert.equal(ranked[0].upstreamModel, 'gpt-4o');
});

test('economic: hard tasks demand a strong model, light tasks stay cheapest', () => {
  const cfg = {
    routing: { economic: { cheapThreshold: 0.4, strongThreshold: 0.75 } },
    pricing: {
      weak: { input: 0.1, output: 0.1 },
      strong: { input: 10, output: 10 }
    },
    capabilityTable: { weak: { code: 30 }, strong: { code: 90 } },
    benchmarkTable: {}
  };
  const weights = { code: 1, math: 0, reasoning: 0, longform: 0, chat: 0, vision: 0 };
  const pool = () => [candidate('a', 'weak'), candidate('b', 'strong')];

  const light = rankCandidates(pool(), 'economic', {
    config: cfg,
    profile: { complexity: 0.1, confidence: 0.9, weights },
    alias: 'm'
  });
  assert.equal(light[0].upstreamModel, 'weak');
  assert.equal(light[0].strategyExplain.tier, 'cheap');

  const hard = rankCandidates(pool(), 'economic', {
    config: cfg,
    profile: { complexity: 0.9, confidence: 0.9, weights },
    alias: 'm'
  });
  assert.equal(hard[0].upstreamModel, 'strong');
  assert.equal(hard[0].strategyExplain.tier, 'strong');

  const medium = rankCandidates(pool(), 'economic', {
    config: cfg,
    profile: { complexity: 0.5, confidence: 0.9, weights },
    alias: 'm'
  });
  // balanced tier: the weak model (capability 30 < 40) sinks behind the strong one
  assert.equal(medium[0].upstreamModel, 'strong');
  assert.equal(medium[0].strategyExplain.tier, 'balanced');
});

test('smart: low-confidence classification falls back to economic', () => {
  const cfg = {
    routing: { smart: { minConfidence: 0.6 } },
    pricing: { weak: { input: 0.1, output: 0.1 }, strong: { input: 10, output: 10 } },
    capabilityTable: { weak: { chat: 90 }, strong: { chat: 95 } },
    benchmarkTable: {}
  };
  const ranked = rankCandidates([candidate('a', 'weak'), candidate('b', 'strong')], 'smart', {
    config: cfg,
    profile: { complexity: 0.1, confidence: 0.1, weights: { chat: 1 } },
    alias: 'm'
  });
  assert.equal(ranked[0].upstreamModel, 'weak');
  assert.equal(ranked[0].strategyExplain.fallback, 'low-confidence');
  assert.equal(ranked[0].strategyExplain.policy, 'economic');
});

test('config validates routing thresholds', () => {
  const base = {
    providers: [
      {
        name: 'p',
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:1/v1',
        models: { m: 'm' },
        keys: [{ token: 't' }]
      }
    ]
  };
  const good = normalizeConfig({ ...base, routing: { economic: { cheapThreshold: 0.3, strongThreshold: 0.8 } } });
  assert.deepEqual(good.routing.economic, { cheapThreshold: 0.3, strongThreshold: 0.8 });
  assert.equal(good.routing.smart.minConfidence, 0.6);
  assert.throws(() => normalizeConfig({ ...base, routing: { economic: { cheapThreshold: 0.9, strongThreshold: 0.2 } } }));
  assert.throws(() => normalizeConfig({ ...base, routing: { economic: { cheapThreshold: 1.5 } } }));
  assert.throws(() => normalizeConfig({ ...base, routing: { smart: { minConfidence: -0.1 } } }));
});

test('blendedCostPerM sums input and output prices', () => {
  const price = blendedCostPerM({ input: 2, output: 10 });
  assert.equal(price, 12);
});

test('smart: vision:0 model is vetoed on image tasks, unknown models stay neutral', () => {
  const cfg = {
    routing: {},
    pricing: {},
    capabilityTable: {
      // text-only workhorse: great at chat, explicitly zero vision
      'cheap-text-model': { chat: 85, vision: 0 },
      // a real multimodal model
      'vision-pro': { chat: 88, vision: 92 }
    },
    benchmarkTable: {}
  };
  const pool = [
    candidate('a', 'cheap-text-model'),
    candidate('b', 'vision-pro'),
    candidate('c', 'brand-new-unpriced-model') // no data at all
  ];
  const ranked = planRouting(pool, 'smart', {
    config: cfg,
    protocol: 'openai',
    alias: 'm',
    parsedBody: { messages: [{ role: 'user', content: [
      { type: 'text', text: 'what is in this picture' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,x' } }
    ] }] }
  });
  // The vetoed text-only model must sink to the tail...
  assert.equal(ranked[ranked.length - 1].upstreamModel, 'cheap-text-model');
  assert.equal(ranked[ranked.length - 1].strategyExplain.vetoed, 'vision:0');
  assert.equal(ranked[ranked.length - 1].strategyExplain.value, 0);
  // ...while both the vision-capable and the unknown model rank above it.
  const above = ranked.slice(0, 2).map((c) => c.upstreamModel).sort();
  assert.deepEqual(above, ['brand-new-unpriced-model', 'vision-pro']);
});

test('smart: unpriced models fall back to the pool median cost, not free', () => {
  // Pool: one cheap priced model, one expensive priced model, one unpriced.
  // The unpriced model must be assumed at the median known cost, so it no
  // longer parks itself ahead of every priced candidate.
  const cfg = { routing: {}, pricing: {}, capabilityTable: {}, benchmarkTable: {} };
  const pool = [
    candidate('a', 'gpt-4o-mini'),          // cheap, priced
    candidate('b', 'claude-opus-4-1'),      // expensive, priced
    candidate('c', 'mystery-model')         // unpriced
  ];
  const ranked = rankCandidates(pool, 'smart', { config: cfg, profile: null, alias: 'm' });
  const explains = Object.fromEntries(ranked.map((c) => [c.upstreamModel, c.strategyExplain]));
  assert.ok(explains['mystery-model'].costPerM > 0);
  // assumed cost sits between the cheapest and the priciest known model
  assert.ok(explains['gpt-4o-mini'].costPerM < explains['mystery-model'].costPerM);
  assert.ok(explains['mystery-model'].costPerM < explains['claude-opus-4-1'].costPerM);
});
