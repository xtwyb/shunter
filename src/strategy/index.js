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

function costScore(candidate, config, medianCost) {
  const price = priceFor(candidate, config);
  // Unknown price in `smart` falls back to the pool's median known cost, so
  // unpriced exotics cannot park themselves at the head of the queue
  // forever. (`economic` keeps unknown = free on purpose: self-hosted
  // presets like ollama/vllm genuinely cost nothing.)
  return price ? blendedCostPerM(price) : (medianCost ?? 0);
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

function clamp01(n) {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

// economic keeps its "cheapest first" promise for light tasks, but must not
// hand hard work to a tiny model just because it is cheap. Complexity comes
// from the analyzer; without it we behave exactly like before.
const WEAK_CAPABILITY = 40;

function economicTier(profile, config) {
  const economic = config.routing?.economic || {};
  const cheapThreshold = clamp01(economic.cheapThreshold ?? 0.4);
  const strongThreshold = clamp01(economic.strongThreshold ?? 0.75);
  const complexity = profile?.complexity;
  if (typeof complexity !== 'number') return 'cheap';
  if (complexity >= strongThreshold) return 'strong';
  if (complexity >= cheapThreshold) return 'balanced';
  return 'cheap';
}

// score(): lower is better (a sort key). Each strategy returns [primaryKey].
const STRATEGIES = {
  economic: {
    label: 'economic',
    describe: 'cheapest candidate first (stronger models for harder tasks)',
    score(candidate, context) {
      const price = priceFor(candidate, context.config);
      // Unknown price ≈ free: self-hosted presets (ollama, vllm…) and exotic
      // models sort first on cost. Operators who dislike that can add a cost
      // or pricing entry for the model.
      const cost = price ? blendedCostPerM(price) : 0;
      const tier = economicTier(context.profile, context.config);
      const explain = { costPerM: cost, priced: Boolean(price), tier };
      if (tier === 'cheap') return { key: cost, explain };

      const capability = weightedCapability(candidate, context.profile, context.config);
      explain.capability = capability;
      if (tier === 'strong') {
        // Hard task: capability dominates, cost only breaks ties.
        return { key: -capability + cost * 1e-6, explain };
      }
      // Balanced: weak models sink below anything that clears the floor.
      return { key: capability < WEAK_CAPABILITY ? 1e6 + cost : cost, explain };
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
      // Low-confidence classification: do not guess at capability. Fall back
      // to pure price so a vague prompt cannot accidentally pick an expensive
      // model on a misread signal.
      const minConfidence = clamp01(context.config.routing?.smart?.minConfidence ?? 0.6);
      if (
        context.profile &&
        typeof context.profile.confidence === 'number' &&
        context.profile.confidence < minConfidence
      ) {
        const { key, explain } = STRATEGIES.economic.score(candidate, context);
        return { key, explain: { ...explain, policy: 'economic', fallback: 'low-confidence' } };
      }
      const capability = weightedCapability(candidate, context.profile, context.config);
      const cost = Math.max(costScore(candidate, context.config, context.medianCost), COST_FLOOR);
      // Value = capability per dollar. A cheap mediocre model can beat an
      // expensive great one — that is the point.
      let value = capability / cost;
      const explain = { capability, costPerM: cost, value };
      // Hard veto: a model whose capability entry explicitly scores 0 on a
      // hard capability the request needs (vision today) is guaranteed to
      // fail — e.g. a text-only model facing an image. Push it to the back
      // instead of letting cost arithmetic rescue it. Models with *no*
      // data stay neutral: unknown is not unsupported.
      const needed = context.profile?.weights || {};
      const caps = capabilityFor(candidate, context.config);
      if (caps && needed.vision > 0 && caps.vision === 0) {
        value = 0;
        explain.value = 0;
        explain.vetoed = 'vision:0';
      }
      return { key: -value, explain };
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
  // Median of the candidates' known prices — used by `smart` as the assumed
  // cost of unpriced models. Pools with mostly-expensive models push
  // unknowns up, mostly-cheap pools pull them down: stays data-driven.
  const knownCosts = candidates
    .map((candidate) => priceFor(candidate, config))
    .filter(Boolean)
    .map((price) => blendedCostPerM(price))
    .sort((a, b) => a - b);
  let medianCost = 0;
  if (knownCosts.length) {
    const mid = Math.floor(knownCosts.length / 2);
    medianCost = knownCosts.length % 2
      ? knownCosts[mid]
      : (knownCosts[mid - 1] + knownCosts[mid]) / 2;
  }
  const context = { config, profile, alias, medianCost };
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
