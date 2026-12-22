// Routing strategies: turn the candidate pool into a preference order.
//
//   economic – cheapest first (USD per 1M tokens, unknown prices count as free)
//   best     – highest headline benchmark score first
//   smart    – best capability-per-dollar: task-matched capability divided by
//              cost, i.e. "the right model for this job at the best price"
//
// `pinned` is the absence of a strategy: keep operator priority order.
//
// All scoring data comes from config overrides first, then the built-in
// snapshots in src/data. Unknown models get neutral scores, so a strategy
// never *breaks* routing — it just stops reordering.

import { analyze } from '../analyzer.js';
import { PRICING, blendedCostPerM } from '../data/pricing.js';
import { CAPABILITY, BENCHMARK, CATEGORY_KEYS } from '../data/benchmarks.js';

const NEUTRAL_CAPABILITY = 50;
const NEUTRAL_BENCHMARK = 50;
const COST_FLOOR = 0.05; // avoid divide-by-near-zero value blowups

function priceFor(candidate, config) {
  const models = [candidate.upstreamModel, candidate.alias];
  for (const model of models) {
    if (model && candidate.key.cost?.[model]) return candidate.key.cost[model];
  }
  for (const model of models) {
    if (model && config.pricing?.[model]) return config.pricing[model];
    if (model && PRICING[model]) return PRICING[model];
  }
  return null;
}

function capabilityFor(candidate, config) {
  const models = [candidate.upstreamModel, candidate.alias];
  for (const model of models) {
    if (model && config.capabilityTable?.[model]) return config.capabilityTable[model];
    if (model && CAPABILITY[model]) return CAPABILITY[model];
  }
  return null;
}

function benchmarkFor(candidate, config) {
  const models = [candidate.upstreamModel, candidate.alias];
  for (const model of models) {
    if (model && config.benchmarkTable?.[model] != null) return Number(config.benchmarkTable[model]);
    if (model && BENCHMARK[model] != null) return BENCHMARK[model];
  }
  return null;
}

function costScore(candidate, config) {
  const price = priceFor(candidate, config);
  // Unknown price ≈ free: self-hosted presets (ollama, vllm…) and exotic
  // models sort first on cost. Operators who dislike that can add a cost
  // or pricing entry for the model.
  return price ? blendedCostPerM(price) : 0;
}

function weightedCapability(candidate, profile, config) {
  const caps = capabilityFor(candidate, config);
  const weights = profile?.weights || {};
  const active = CATEGORY_KEYS.filter((key) => (weights[key] || 0) > 0);
  if (!active.length) {
    // No task signal: use the headline benchmark as a proxy for capability.
    return benchmarkFor(candidate, config) ?? NEUTRAL_BENCHMARK;
  }
  if (!caps) return NEUTRAL_CAPABILITY;
  let sum = 0;
  let total = 0;
  for (const key of active) {
    const weight = weights[key];
    const score = caps[key] ?? NEUTRAL_CAPABILITY;
    sum += weight * score;
    total += weight;
  }
  return total ? sum / total : NEUTRAL_CAPABILITY;
}

function headlineScore(candidate, config) {
  return benchmarkFor(candidate, config) ?? NEUTRAL_BENCHMARK;
}

// score(): lower is better (a sort key). Each strategy returns [primaryKey].
const STRATEGIES = {
  economic: {
    label: 'economic',
    describe: 'cheapest candidate first',
    score(candidate, context) {
      const price = priceFor(candidate, context.config);
      // Unknown price ≈ free: self-hosted presets (ollama, vllm…) and exotic
      // models sort first on cost. Operators who dislike that can add a cost
      // or pricing entry for the model.
      const cost = price ? blendedCostPerM(price) : 0;
      return { key: cost, explain: { costPerM: cost, priced: Boolean(price) } };
    }
  },
  best: {
    label: 'best',
    describe: 'highest benchmark score first',
    score(candidate, context) {
      const score = headlineScore(candidate, context.config);
      return { key: -score, explain: { benchmark: score } };
    }
  },
  smart: {
    label: 'smart',
    describe: 'best capability-per-dollar for the detected task',
    score(candidate, context) {
      const capability = weightedCapability(candidate, context.profile, context.config);
      const cost = Math.max(costScore(candidate, context.config), COST_FLOOR);
      // Value = capability per dollar. A cheap mediocre model can beat an
      // expensive great one — that is the point.
      return {
        key: -(capability / cost),
        explain: { capability, costPerM: cost, value: capability / cost }
      };
    }
  }
};

export function listStrategies() {
  return Object.values(STRATEGIES).map((s) => ({ name: s.label, describe: s.describe }));
}

export function resolvePolicy(config, alias, vmodel) {
  const routing = config.routing || {};
  if (vmodel?.policy) return vmodel.policy;
  return routing.policies?.[alias] || routing.defaultPolicy || 'pinned';
}

// Order the pool for this request. Mutates candidates by attaching
// strategyRank + strategyExplain, and returns the same array sorted.
export function rankCandidates(candidates, policy, { config, profile, alias }) {
  const strategy = STRATEGIES[policy];
  if (!strategy) return candidates;
  const context = { config, profile, alias };
  const scored = candidates.map((candidate, index) => {
    const { key, explain } = strategy.score(candidate, context);
    return { candidate, key, index, explain };
  });
  scored.sort((a, b) => a.key - b.key || a.index - b.index);
  scored.forEach((entry, rank) => {
    entry.candidate.strategyRank = rank;
    entry.candidate.strategyExplain = entry.explain;
  });
  return scored.map((entry) => entry.candidate);
}

// Analyze the request first, then rank. Returns the ranked array.
export function planRouting(candidates, policy, { config, parsedBody, protocol, alias }) {
  if (!STRATEGIES[policy]) return candidates;
  const profile = analyze(parsedBody, protocol);
  return rankCandidates(candidates, policy, { config, profile, alias });
}
