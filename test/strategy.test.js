import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePolicy, planRouting, rankCandidates, listStrategies } from '../src/strategy/index.js';
import { blendedCostPerM } from '../src/data/pricing.js';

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

test('blendedCostPerM sums input and output prices', () => {
  const price = blendedCostPerM({ input: 2, output: 10 });
  assert.equal(price, 12);
});
