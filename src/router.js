import { truncate } from './util.js';

const LOAD_WINDOW_MS = 60_000;

export class Router {
  constructor(config, { now = () => Date.now() } = {}) {
    this.config = config;
    this.now = now;
    this.startedAt = now();
    this.global = { requests: 0, attempts: 0, successes: 0, failures: 0, failovers: 0 };
    this.providers = [];
    this.keys = [];
    this.byId = new Map();
    this.seq = 0;
    this.sessions = new Map();
    this.build(config.providers, new Map());
  }

  build(providersConfig, previousById) {
    this.providers = [];
    this.keys = [];
    this.byId = new Map();
    this.seq = 0;

    for (const p of providersConfig) {
      const provider = {
        name: p.name,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        models: p.models,
        priority: p.priority,
        authHeader: p.authHeader,
        authPrefix: p.authPrefix,
        headers: p.headers || {},
        query: p.query || {},
        urlModel: p.urlModel === true,
        cost: p.cost || {},
        preset: p.preset ?? null,
        category: p.category ?? null,
        docs: p.docs ?? null,
        keys: []
      };
      for (const kc of p.keys) {
        const prev = previousById.get(kc.id);
        const reusable =
          prev && prev.token === kc.token && prev.provider === p.name && prev.baseUrl === p.baseUrl;
        const key = {
          seq: this.seq++,
          id: kc.id,
          token: kc.token,
          priority: kc.priority,
          provider: p.name,
          protocol: p.protocol,
          baseUrl: p.baseUrl,
          authHeader: p.authHeader,
          authPrefix: p.authPrefix,
          headers: provider.headers,
          query: provider.query,
          urlModel: provider.urlModel,
          cost: provider.cost,
          disableThinking: p.disableThinking === true,
          failCount: reusable ? prev.failCount : 0,
          cooldownUntil: reusable ? prev.cooldownUntil : 0,
          lastUsedAt: reusable ? prev.lastUsedAt : 0,
          lastError: reusable ? prev.lastError : null,
          inFlight: reusable ? prev.inFlight : 0,
          winCount: reusable ? prev.winCount : 0,
          winStart: reusable ? prev.winStart : 0,
          stats: reusable
            ? { ...prev.stats }
            : { attempts: 0, successes: 0, failures: 0, lastStatus: null, lastUsedAt: null }
        };
        this.keys.push(key);
        this.byId.set(key.id, key);
        provider.keys.push(key);
      }
      this.providers.push(provider);
    }
  }

  reload(config) {
    this.config = config;
    this.build(config.providers, this.byId);
  }

  aliases() {
    const set = new Set();
    for (const p of this.providers) {
      for (const alias of Object.keys(p.models)) {
        if (alias !== '*') set.add(alias);
      }
    }
    return [...set].sort();
  }

  // 统一接口路由：按模型别名在全部 provider 中选路。候选 key 的原生协议
  // 可能与入站协议不同（candidate.converted = true），由转发层做双向协议
  // 转换；cross=false 可退回旧的"仅同协议"行为。
  resolve(protocol, alias, { cross = true } = {}) {
    const exact = [];
    const wildcard = [];
    for (const p of this.providers) {
      const convertible = p.protocol !== protocol;
      if (convertible && !cross) continue;
      if (Object.prototype.hasOwnProperty.call(p.models, alias)) {
        const upstreamModel = p.models[alias];
        for (const key of p.keys) exact.push({ key, upstreamModel, converted: convertible });
      } else if (Object.prototype.hasOwnProperty.call(p.models, '*')) {
        const mapping = p.models['*'];
        const upstreamModel = mapping === '*' ? alias : mapping;
        for (const key of p.keys) wildcard.push({ key, upstreamModel, converted: convertible });
      }
    }
    const candidates = exact.length ? exact : wildcard;
    return { candidates, matched: exact.length ? 'exact' : wildcard.length ? 'wildcard' : 'none' };
  }

  // Explicit "provider/model" addressing: the first segment names a configured
  // provider, the rest is that provider's model alias (or a wildcard
  // passthrough). Explicit always wins over virtual models. Returns null when
  // no provider matches, so the caller can fall through to normal resolution.
  resolveExplicit(protocol, fullAlias, { cross = true } = {}) {
    const slash = typeof fullAlias === 'string' ? fullAlias.indexOf('/') : -1;
    if (slash <= 0 || slash === fullAlias.length - 1) return null;
    const providerName = fullAlias.slice(0, slash);
    const modelName = fullAlias.slice(slash + 1);
    const provider = this.providers.find((p) => p.name === providerName);
    if (!provider) return null;
    const converted = provider.protocol !== protocol;
    if (converted && !cross) return null;

    // Resolve the model within this provider only: exact alias first, then
    // the wildcard mapping. A missing model is a hard 404 for this provider
    // rather than a silent fallback to someone else.
    let upstreamModel = null;
    if (Object.prototype.hasOwnProperty.call(provider.models, modelName)) {
      const mapping = provider.models[modelName];
      upstreamModel = mapping === '*' ? modelName : mapping;
    } else if (Object.prototype.hasOwnProperty.call(provider.models, '*')) {
      const mapping = provider.models['*'];
      upstreamModel = mapping === '*' ? modelName : mapping;
    }
    return {
      provider: providerName,
      model: modelName,
      upstreamModel,
      candidates:
        upstreamModel === null
          ? []
          : provider.keys.map((key) => ({ key, upstreamModel, converted }))
    };
  }

  // Virtual models ("shunter/auto" etc): the candidate pool spans every
  // model of the allowed providers (or an explicit model list). The strategy
  // layer then orders the pool per request.
  virtualCandidates(vmodel, protocol) {
    const allowed = vmodel.providers ? new Set(vmodel.providers) : null;
    const modelList = vmodel.models || null;
    const out = [];
    const seen = new Set();
    for (const p of this.providers) {
      if (allowed && !allowed.has(p.name)) continue;
      const converted = p.protocol !== protocol;
      const aliases = modelList || Object.keys(p.models).filter((a) => a !== '*');
      for (const alias of aliases) {
        let upstreamModel;
        if (Object.prototype.hasOwnProperty.call(p.models, alias)) {
          const mapping = p.models[alias];
          upstreamModel = mapping === '*' ? alias : mapping;
        } else if (Object.prototype.hasOwnProperty.call(p.models, '*')) {
          const mapping = p.models['*'];
          upstreamModel = mapping === '*' ? alias : mapping;
        } else {
          continue;
        }
        for (const key of p.keys) {
          const dedupe = `${key.id}|${upstreamModel}`;
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          out.push({ key, upstreamModel, converted, alias });
        }
      }
    }
    return out;
  }

  select(candidates, tried) {
    const now = this.now();
    const untried = candidates.filter((c) => !tried.has(c.key.id));
    if (!untried.length) return null;

    // When a routing strategy has scored this request's candidates, the
    // strategy rank expresses the operator's intent and takes precedence
    // over static key priority.
    const strategyRank = (c) => (c.strategyRank !== undefined ? c.strategyRank : Number.MAX_SAFE_INTEGER);

    const ready = untried.filter((c) => c.key.cooldownUntil <= now);
    if (ready.length) {
      // Prefer seats confirmed live by probing, then strategy rank, then
      // priority, then protocol affinity, then load.
      ready.sort(
        (a, b) =>
          this.healthRank(a) - this.healthRank(b) ||
          strategyRank(a) - strategyRank(b) ||
          a.key.priority - b.key.priority ||
          Number(a.converted === true) - Number(b.converted === true) ||
          a.key.inFlight - b.key.inFlight ||
          this.windowCount(a.key, now) - this.windowCount(b.key, now) ||
          a.key.lastUsedAt - b.key.lastUsedAt ||
          a.key.seq - b.key.seq
      );
      return ready[0];
    }

    // Every candidate is cooling down: make a best-effort attempt on the one
    // that recovers soonest instead of failing the request outright.
    const sorted = [...untried].sort(
      (a, b) =>
        this.healthRank(a) - this.healthRank(b) ||
        strategyRank(a) - strategyRank(b) ||
        a.key.priority - b.key.priority ||
        Number(a.converted === true) - Number(b.converted === true) ||
        a.key.cooldownUntil - b.key.cooldownUntil
    );
    return sorted[0];
  }

  healthRank(candidate) {
    if (!this.health) return 1;
    const entry = this.health.get(`${candidate.key.id}|${candidate.upstreamModel}`);
    if (!entry) return 1;
    return entry.live ? 0 : 2;
  }

  applyProbe(key, live, status, model) {
    const now = this.now();
    if (live) {
      key.cooldownUntil = 0;
      key.failCount = 0;
      key.lastError = null;
      key.stats.lastStatus = 'probe-live';
    } else {
      key.cooldownUntil = now + this.config.probe.deadCooldownMs;
      key.lastError = {
        at: new Date(now).toISOString(),
        kind: 'probe',
        status: status || null,
        message: `health probe failed for model ${model}`
      };
      key.stats.lastStatus = 'probe-dead';
    }
  }

  getSession(id) {
    if (!id || !this.config.sessionAffinity.enabled) return null;
    const session = this.sessions.get(id);
    if (!session) return null;
    if (this.now() - session.ts > this.config.sessionAffinity.ttlMs) {
      this.sessions.delete(id);
      return null;
    }
    session.ts = this.now();
    return session;
  }

  rememberSession(id, candidate) {
    if (!id || !this.config.sessionAffinity.enabled) return;
    this.sessions.set(id, {
      provider: candidate.key.provider,
      upstreamModel: candidate.upstreamModel,
      keyId: candidate.key.id,
      ts: this.now()
    });
    const max = this.config.sessionAffinity.maxSessions;
    if (this.sessions.size > max) {
      let oldestId = null;
      let oldestTs = Infinity;
      for (const [key, value] of this.sessions) {
        if (value.ts < oldestTs) {
          oldestTs = value.ts;
          oldestId = key;
        }
      }
      if (oldestId !== null) this.sessions.delete(oldestId);
    }
  }

  // A running conversation must not jump providers/models: prefer the pinned
  // key, then sibling keys of the same provider+model, and only fall back to
  // normal selection when no affinity exists (or the pinned pool was removed
  // by a config reload).
  selectForSession(candidates, tried, session) {
    if (session) {
      const subset = candidates.filter(
        (c) => c.key.provider === session.provider && c.upstreamModel === session.upstreamModel
      );
      if (subset.length) {
        const now = this.now();
        const pinned = subset.find(
          (c) => c.key.id === session.keyId && !tried.has(c.key.id) && c.key.cooldownUntil <= now
        );
        if (pinned) return pinned;
        return this.select(subset, tried);
      }
    }
    return this.select(candidates, tried);
  }

  windowCount(key, now) {
    return now - key.winStart >= LOAD_WINDOW_MS ? 0 : key.winCount;
  }

  noteAttempt(candidate) {
    const key = candidate.key;
    const now = this.now();
    key.lastUsedAt = now;
    if (now - key.winStart >= LOAD_WINDOW_MS) {
      key.winStart = now;
      key.winCount = 0;
    }
    key.winCount++;
    key.inFlight++;
    key.stats.attempts++;
    key.stats.lastUsedAt = new Date(now).toISOString();
    this.global.attempts++;
  }

  releaseAttempt(candidate) {
    candidate.key.inFlight = Math.max(0, candidate.key.inFlight - 1);
  }

  markSuccess(candidate) {
    const key = candidate.key;
    key.failCount = 0;
    key.cooldownUntil = 0;
    key.lastError = null;
    key.stats.successes++;
    key.stats.lastStatus = 'success';
    this.global.successes++;
  }

  markFailure(candidate, { kind, status, message, retryAfterMs }) {
    const key = candidate.key;
    const f = this.config.failover;
    key.failCount++;

    let cooldown;
    if (kind === 'rate_limit' && retryAfterMs != null) {
      cooldown = retryAfterMs;
    } else {
      let base = f.baseCooldownMs;
      if (kind === 'rate_limit') base = f.rateLimitCooldownMs;
      else if (kind === 'unauthorized') base = f.unauthorizedCooldownMs;
      cooldown = Math.min(base * 2 ** (key.failCount - 1), Math.max(f.maxCooldownMs, base));
    }

    key.cooldownUntil = this.now() + cooldown;
    key.lastError = {
      at: new Date(this.now()).toISOString(),
      kind,
      status: status ?? null,
      message: truncate(message, 500)
    };
    key.stats.failures++;
    key.stats.lastStatus = status ?? 'error';
    this.global.failures++;
  }

  resetKey(id) {
    const key = this.byId.get(id);
    if (!key) return false;
    key.cooldownUntil = 0;
    key.failCount = 0;
    key.lastError = null;
    return true;
  }

  snapshot() {
    const now = this.now();
    return {
      uptimeMs: now - this.startedAt,
      global: { ...this.global },
      keys: this.keys.map((key) => ({
        id: key.id,
        provider: key.provider,
        protocol: key.protocol,
        priority: key.priority,
        state: key.cooldownUntil > now ? 'cooldown' : 'active',
        inFlight: key.inFlight,
        recentRequests: this.windowCount(key, now),
        failCount: key.failCount,
        cooldownUntil: key.cooldownUntil ? new Date(key.cooldownUntil).toISOString() : null,
        cooldownRemainingMs: Math.max(0, key.cooldownUntil - now),
        lastUsedAt: key.lastUsedAt ? new Date(key.lastUsedAt).toISOString() : null,
        lastError: key.lastError,
        stats: key.stats
      }))
    };
  }
}
