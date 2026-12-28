import fs from 'node:fs';
import { expandEnvDeep } from './util.js';
import { PRESETS, AUTH_STYLES } from './data/providers.js';

const POLICIES = new Set(['pinned', 'economic', 'smart', 'best']);

const DEFAULTS = {
  listen: { host: '127.0.0.1', port: 8787 },
  limits: { maxBodyBytes: 32 * 1024 * 1024 },
  timeouts: { connectMs: 60_000, bodyMs: 300_000 },
  failover: {
    maxAttempts: 3,
    baseCooldownMs: 5_000,
    maxCooldownMs: 300_000,
    rateLimitCooldownMs: 30_000,
    unauthorizedCooldownMs: 900_000
  }
};

function configError(message) {
  return new Error(`config error: ${message}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberField(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) throw configError(`${name} must be a non-negative number`);
  return num;
}

export function normalizeConfig(raw) {
  if (!isPlainObject(raw)) throw configError('config root must be a JSON object');

  const listen = isPlainObject(raw.listen) ? raw.listen : {};
  const auth = isPlainObject(raw.auth) ? raw.auth : {};
  const limits = isPlainObject(raw.limits) ? raw.limits : {};
  const timeouts = isPlainObject(raw.timeouts) ? raw.timeouts : {};
  const failover = isPlainObject(raw.failover) ? raw.failover : {};
  const usage = isPlainObject(raw.usage) ? raw.usage : {};
  const sessionAffinity = isPlainObject(raw.sessionAffinity) ? raw.sessionAffinity : {};
  const routing = isPlainObject(raw.routing) ? raw.routing : {};
  const virtualModels = isPlainObject(raw.virtualModels) ? raw.virtualModels : {};
  const evaluation = isPlainObject(raw.evaluation) ? raw.evaluation : {};
  const benchmarks = isPlainObject(raw.benchmarks) ? raw.benchmarks : {};

  const benchmarkSources = [];
  if (benchmarks.sources !== undefined) {
    if (!Array.isArray(benchmarks.sources)) {
      throw configError('benchmarks.sources must be an array of { name, url, modelField, scoreField }');
    }
    for (const source of benchmarks.sources) {
      if (
        !isPlainObject(source) ||
        typeof source.name !== 'string' ||
        !source.name ||
        typeof source.url !== 'string' ||
        !/^https?:\/\//.test(source.url) ||
        typeof source.modelField !== 'string' ||
        !source.modelField ||
        typeof source.scoreField !== 'string' ||
        !source.scoreField
      ) {
        throw configError(
          'benchmarks.sources[] each need { name, url (http/https), modelField, scoreField }; optional: headers, fromRange, toRange'
        );
      }
      benchmarkSources.push({
        name: source.name,
        url: source.url,
        headers: isPlainObject(source.headers) ? { ...source.headers } : {},
        modelField: source.modelField,
        scoreField: source.scoreField,
        fromRange: Array.isArray(source.fromRange) ? [...source.fromRange] : null,
        toRange: Array.isArray(source.toRange) ? [...source.toRange] : [0, 100]
      });
    }
  }

  if (routing.defaultPolicy !== undefined && !POLICIES.has(routing.defaultPolicy)) {
    throw configError('routing.defaultPolicy must be one of: pinned, economic, smart, best');
  }
  if (routing.policies !== undefined && !isPlainObject(routing.policies)) {
    throw configError('routing.policies must be an object of { model alias: policy }');
  }
  for (const [alias, policy] of Object.entries(isPlainObject(routing.policies) ? routing.policies : {})) {
    if (!POLICIES.has(policy)) {
      throw configError(`routing.policies["${alias}"] must be one of: pinned, economic, smart, best`);
    }
  }
  const unitField = (value, name) => {
    if (value === undefined) return undefined;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0 || num > 1) throw configError(`${name} must be between 0 and 1`);
    return num;
  };
  const economic = isPlainObject(routing.economic) ? routing.economic : {};
  if (routing.economic !== undefined && !isPlainObject(routing.economic)) {
    throw configError('routing.economic must be an object of { cheapThreshold, strongThreshold }');
  }
  const cheapThreshold = unitField(economic.cheapThreshold, 'routing.economic.cheapThreshold') ?? 0.4;
  const strongThreshold = unitField(economic.strongThreshold, 'routing.economic.strongThreshold') ?? 0.75;
  if (cheapThreshold > strongThreshold) {
    throw configError('routing.economic.cheapThreshold must not exceed strongThreshold');
  }
  const smart = isPlainObject(routing.smart) ? routing.smart : {};
  if (routing.smart !== undefined && !isPlainObject(routing.smart)) {
    throw configError('routing.smart must be an object of { minConfidence }');
  }
  const minConfidence = unitField(smart.minConfidence, 'routing.smart.minConfidence') ?? 0.6;
  for (const key of ['pricing', 'capabilityTable', 'benchmarkTable']) {
    if (raw[key] !== undefined && !isPlainObject(raw[key])) throw configError(`${key} must be an object`);
  }
  if (raw.pricing !== undefined) {
    for (const [model, price] of Object.entries(raw.pricing)) {
      if (!isPlainObject(price) || !Number.isFinite(Number(price.input)) || !Number.isFinite(Number(price.output))) {
        throw configError(`pricing["${model}"] must be { "input": number, "output": number } in USD per 1M tokens`);
      }
    }
  }

  if (sessionAffinity.enabled !== undefined && typeof sessionAffinity.enabled !== 'boolean') {
    throw configError('sessionAffinity.enabled must be a boolean');
  }
  const probe = isPlainObject(raw.probe) ? raw.probe : {};
  if (probe.enabled !== undefined && typeof probe.enabled !== 'boolean') {
    throw configError('probe.enabled must be a boolean');
  }
  if (probe.onFailure !== undefined && typeof probe.onFailure !== 'boolean') {
    throw configError('probe.onFailure must be a boolean');
  }
  if (probe.models !== undefined && !isPlainObject(probe.models)) {
    throw configError('probe.models must be an object');
  }

  if (usage.enabled !== undefined && typeof usage.enabled !== 'boolean') {
    throw configError('usage.enabled must be a boolean');
  }
  if (usage.requestStreamUsage !== undefined && typeof usage.requestStreamUsage !== 'boolean') {
    throw configError('usage.requestStreamUsage must be a boolean');
  }
  if (usage.file !== undefined && typeof usage.file !== 'string') {
    throw configError('usage.file must be a string (empty string keeps usage in memory only)');
  }

  if (evaluation.enabled !== undefined && typeof evaluation.enabled !== 'boolean') {
    throw configError('evaluation.enabled must be a boolean');
  }

  const host = listen.host ?? DEFAULTS.listen.host;
  if (typeof host !== 'string' || !host) throw configError('listen.host must be a non-empty string');
  const port = Number(listen.port ?? DEFAULTS.listen.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw configError('listen.port must be an integer between 0 and 65535');
  }

  const clientKeys = auth.clientKeys ?? [];
  if (!Array.isArray(clientKeys) || clientKeys.some((key) => typeof key !== 'string' || !key)) {
    throw configError('auth.clientKeys must be an array of non-empty strings');
  }
  const adminToken = auth.adminToken ?? '';
  if (typeof adminToken !== 'string') throw configError('auth.adminToken must be a string');

  const maxBodyBytes = numberField(limits.maxBodyBytes, DEFAULTS.limits.maxBodyBytes, 'limits.maxBodyBytes');
  if (maxBodyBytes <= 0) throw configError('limits.maxBodyBytes must be positive');

  const providers = raw.providers;
  if (!Array.isArray(providers) || providers.length === 0) {
    throw configError('providers must be a non-empty array');
  }

  const config = {
    listen: { host, port },
    auth: { clientKeys: [...new Set(clientKeys)], adminToken },
    limits: { maxBodyBytes },
    timeouts: {
      connectMs: numberField(timeouts.connectMs, DEFAULTS.timeouts.connectMs, 'timeouts.connectMs'),
      bodyMs: numberField(timeouts.bodyMs, DEFAULTS.timeouts.bodyMs, 'timeouts.bodyMs')
    },
    usage: {
      enabled: usage.enabled !== false,
      file: usage.file === undefined ? 'data/usage.jsonl' : usage.file,
      requestStreamUsage: usage.requestStreamUsage !== false
    },
    sessionAffinity: {
      enabled: sessionAffinity.enabled !== false,
      ttlMs: numberField(sessionAffinity.ttlMs, 1_800_000, 'sessionAffinity.ttlMs'),
      maxSessions: Math.max(
        1,
        Math.trunc(numberField(sessionAffinity.maxSessions, 5000, 'sessionAffinity.maxSessions'))
      )
    },
    probe: {
      enabled: probe.enabled !== false,
      onFailure: probe.onFailure !== false,
      startupSweep: probe.startupSweep !== false,
      intervalMs: numberField(probe.intervalMs, 300_000, 'probe.intervalMs'),
      minIntervalMs: numberField(probe.minIntervalMs, 20_000, 'probe.minIntervalMs'),
      concurrency: Math.max(1, Math.trunc(numberField(probe.concurrency, 4, 'probe.concurrency'))),
      timeoutMs: numberField(probe.timeoutMs, 10_000, 'probe.timeoutMs'),
      deadCooldownMs: numberField(probe.deadCooldownMs, 300_000, 'probe.deadCooldownMs'),
      models: { openai: 'auto', anthropic: 'auto', ...(isPlainObject(probe.models) ? probe.models : {}) }
    },
    failover: {
      maxAttempts: Math.max(
        1,
        Math.trunc(numberField(failover.maxAttempts, DEFAULTS.failover.maxAttempts, 'failover.maxAttempts'))
      ),
      baseCooldownMs: numberField(failover.baseCooldownMs, DEFAULTS.failover.baseCooldownMs, 'failover.baseCooldownMs'),
      maxCooldownMs: numberField(failover.maxCooldownMs, DEFAULTS.failover.maxCooldownMs, 'failover.maxCooldownMs'),
      rateLimitCooldownMs: numberField(
        failover.rateLimitCooldownMs,
        DEFAULTS.failover.rateLimitCooldownMs,
        'failover.rateLimitCooldownMs'
      ),
      unauthorizedCooldownMs: numberField(
        failover.unauthorizedCooldownMs,
        DEFAULTS.failover.unauthorizedCooldownMs,
        'failover.unauthorizedCooldownMs'
      )
    },
    routing: {
      defaultPolicy: routing.defaultPolicy ?? 'pinned',
      policies: isPlainObject(routing.policies) ? { ...routing.policies } : {},
      economic: { cheapThreshold, strongThreshold },
      smart: { minConfidence }
    },
    evaluation: {
      // Opt-in only: the harness spends real tokens on real channels, so it
      // must never fire unless the operator explicitly flipped it on.
      enabled: evaluation.enabled === true,
      maxTokens: Math.max(1, Math.trunc(numberField(evaluation.maxTokens, 500, 'evaluation.maxTokens'))),
      timeoutMs: Math.max(1000, Math.trunc(numberField(evaluation.timeoutMs, 120_000, 'evaluation.timeoutMs')))
    },
    benchmarks: {
      // Headline-score sources for /admin/sync-benchmarks. Measured models
      // (capabilityTable source: "measured") are never overwritten by sync.
      sources: benchmarkSources,
      syncIntervalMs: Math.max(0, Math.trunc(numberField(benchmarks.syncIntervalMs, 0, 'benchmarks.syncIntervalMs')))
    },
    pricing: isPlainObject(raw.pricing) ? { ...raw.pricing } : {},
    capabilityTable: isPlainObject(raw.capabilityTable) ? { ...raw.capabilityTable } : {},
    benchmarkTable: isPlainObject(raw.benchmarkTable) ? { ...raw.benchmarkTable } : {},
    virtualModels: [],
    providers: []
  };

  const providerNames = new Set();
  const keyIds = new Set();

  for (const [i, p] of providers.entries()) {
    if (!isPlainObject(p)) throw configError(`providers[${i}] must be an object`);

    let preset = null;
    if (p.preset !== undefined) {
      if (typeof p.preset !== 'string' || !PRESETS[p.preset]) {
        throw configError(`providers[${i}].preset: unknown preset "${p.preset}" (see src/data/providers.js)`);
      }
      preset = PRESETS[p.preset];
    }
    const src = preset ? { ...preset, ...p } : p;

    const name = src.name;
    if (typeof name !== 'string' || !name) throw configError(`providers[${i}].name is required`);
    if (providerNames.has(name)) throw configError(`duplicate provider name: ${name}`);
    providerNames.add(name);

    const protocol = src.protocol;
    if (protocol !== 'openai' && protocol !== 'anthropic') {
      throw configError(`provider "${name}": protocol must be "openai" or "anthropic"`);
    }

    if (typeof src.baseUrl !== 'string' || !/^https?:\/\//i.test(src.baseUrl)) {
      throw configError(`provider "${name}": baseUrl must be an http(s) URL`);
    }
    const baseUrl = src.baseUrl.replace(/\/+$/, '');

    if (!isPlainObject(src.models) || Object.keys(src.models).length === 0) {
      throw configError(`provider "${name}": models must be a non-empty object`);
    }
    const models = {};
    for (const [alias, upstreamModel] of Object.entries(src.models)) {
      if (!alias) throw configError(`provider "${name}": model aliases must be non-empty`);
      if (typeof upstreamModel !== 'string' || !upstreamModel) {
        throw configError(`provider "${name}": model "${alias}" must map to a non-empty string`);
      }
      models[alias] = upstreamModel;
    }

    // authStyle resolves to header/prefix defaults; an explicit auth object
    // still wins field by field.
    let authHeader;
    let authPrefix;
    if (src.authStyle !== undefined) {
      if (typeof src.authStyle !== 'string' || !(src.authStyle in AUTH_STYLES)) {
        throw configError(
          `provider "${name}": authStyle must be one of: ${Object.keys(AUTH_STYLES).join(', ')}`
        );
      }
      const style = AUTH_STYLES[src.authStyle];
      if (style) {
        authHeader = style.header; // null for "none"
        authPrefix = style.prefix;
      }
    }
    if (src.auth !== undefined) {
      if (!isPlainObject(src.auth)) throw configError(`provider "${name}": auth must be an object`);
      if (src.auth.header !== undefined) {
        if (typeof src.auth.header !== 'string' || !src.auth.header) {
          throw configError(`provider "${name}": auth.header must be a non-empty string`);
        }
        authHeader = src.auth.header.toLowerCase();
      }
      if (src.auth.prefix !== undefined) {
        if (typeof src.auth.prefix !== 'string') throw configError(`provider "${name}": auth.prefix must be a string`);
        authPrefix = src.auth.prefix;
      }
    }
    // Accept already-normalized configs so normalizeConfig is idempotent.
    if (authHeader === undefined && typeof src.authHeader === 'string' && src.authHeader) {
      authHeader = src.authHeader.toLowerCase();
    }
    if (authPrefix === undefined && typeof src.authPrefix === 'string') authPrefix = src.authPrefix;

    const validateStringMap = (value, label) => {
      if (value === undefined) return {};
      if (!isPlainObject(value)) throw configError(`provider "${name}": ${label} must be an object`);
      const out = {};
      for (const [key, val] of Object.entries(value)) {
        if (typeof key !== 'string' || !key || typeof val !== 'string') {
          throw configError(`provider "${name}": ${label} entries must be string → string`);
        }
        out[key.toLowerCase()] = val;
      }
      return out;
    };
    const headers = validateStringMap(src.headers, 'headers');
    const query = validateStringMap(src.query, 'query');

    if (src.urlModel !== undefined && typeof src.urlModel !== 'boolean') {
      throw configError(`provider "${name}": urlModel must be a boolean`);
    }
    const urlModel = src.urlModel === true;

    const cost = {};
    if (src.cost !== undefined) {
      if (!isPlainObject(src.cost)) throw configError(`provider "${name}": cost must be an object`);
      for (const [model, price] of Object.entries(src.cost)) {
        if (!isPlainObject(price) || !Number.isFinite(Number(price.input)) || !Number.isFinite(Number(price.output))) {
          throw configError(
            `provider "${name}": cost["${model}"] must be { "input": number, "output": number } in USD per 1M tokens`
          );
        }
        cost[model] = { input: Number(price.input), output: Number(price.output) };
      }
    }

    const providerPriority = numberField(src.priority, 1, `provider "${name}".priority`);
    if (src.disableThinking !== undefined && typeof src.disableThinking !== 'boolean') {
      throw configError(`provider "${name}": disableThinking must be a boolean`);
    }

    if (!Array.isArray(p.keys) || p.keys.length === 0) {
      throw configError(`provider "${name}": keys must be a non-empty array`);
    }
    const keys = [];
    for (const [j, k] of p.keys.entries()) {
      if (!isPlainObject(k)) throw configError(`provider "${name}": keys[${j}] must be an object`);
      const id = typeof k.id === 'string' && k.id ? k.id : `${name}-${j + 1}`;
      if (keyIds.has(id)) throw configError(`duplicate key id: ${id}`);
      keyIds.add(id);
      if (typeof k.token !== 'string' || !k.token) {
        throw configError(`provider "${name}" key "${id}": token is required (check the referenced env vars)`);
      }
      const priority = numberField(k.priority, providerPriority, `provider "${name}" key "${id}".priority`);
      keys.push({ id, token: k.token, priority });
    }

    config.providers.push({
      name,
      protocol,
      baseUrl,
      models,
      priority: providerPriority,
      disableThinking: src.disableThinking === true,
      authHeader,
      authPrefix,
      headers,
      query,
      urlModel,
      cost,
      preset: preset ? p.preset : undefined,
      category: preset?.category,
      docs: preset?.docs,
      keys
    });
  }

  // Virtual models expose one stable alias backed by a candidate pool that
  // Shunter picks from per request according to the routing policy.
  for (const [alias, spec] of Object.entries(virtualModels)) {
    if (!alias || typeof alias !== 'string') throw configError('virtualModels keys must be non-empty strings');
    if (!isPlainObject(spec)) throw configError(`virtualModels["${alias}"] must be an object`);
    if (spec.policy !== undefined && !POLICIES.has(spec.policy)) {
      throw configError(`virtualModels["${alias}"].policy must be one of: pinned, economic, smart, best`);
    }
    if (spec.providers !== undefined) {
      if (!Array.isArray(spec.providers) || spec.providers.length === 0 || spec.providers.some((n) => typeof n !== 'string' || !n)) {
        throw configError(`virtualModels["${alias}"].providers must be an array of provider names`);
      }
      for (const n of spec.providers) {
        if (!providerNames.has(n)) {
          throw configError(`virtualModels["${alias}"].providers references unknown provider "${n}"`);
        }
      }
    }
    if (spec.models !== undefined) {
      if (!Array.isArray(spec.models) || spec.models.length === 0 || spec.models.some((m) => typeof m !== 'string' || !m)) {
        throw configError(`virtualModels["${alias}"].models must be an array of model aliases`);
      }
    }
    if (spec.description !== undefined && typeof spec.description !== 'string') {
      throw configError(`virtualModels["${alias}"].description must be a string`);
    }
    config.virtualModels.push({
      alias,
      policy: spec.policy ?? null,
      providers: spec.providers ? [...spec.providers] : null,
      models: spec.models ? [...spec.models] : null,
      description: spec.description ?? ''
    });
  }

  // Built-in triple: a config without a virtualModels block still gets the
  // "just works" aliases. Declaring any virtual model replaces the defaults.
  if (config.virtualModels.length === 0) {
    config.virtualModels.push(
      {
        alias: 'shunter/auto',
        policy: 'smart',
        providers: null,
        models: null,
        description: 'best capability-per-dollar for the detected task'
      },
      {
        alias: 'shunter/cheap',
        policy: 'economic',
        providers: null,
        models: null,
        description: 'cheapest live candidate'
      },
      {
        alias: 'shunter/best',
        policy: 'best',
        providers: null,
        models: null,
        description: 'highest benchmark score'
      }
    );
  }

  return config;
}

export function loadConfigFile(path) {
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read config file ${path}: ${err.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`config file ${path} is not valid JSON: ${err.message}`);
  }
  const missing = new Set();
  const expanded = expandEnvDeep(raw, missing);
  let config;
  try {
    config = normalizeConfig(expanded);
  } catch (err) {
    if (missing.size > 0) err.message += ` (unset env vars: ${[...missing].join(', ')})`;
    throw err;
  }
  return { raw: expanded, config, missing: [...missing] };
}
