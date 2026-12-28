import http from 'node:http';
import fs from 'node:fs';
import { Router } from './router.js';
import { normalizeConfig } from './config.js';
import { forward } from './forward.js';
import { UsageStore } from './usage.js';
import { HealthMonitor } from './health.js';
import { HttpError, readBody, sendJson, sendError, randomId, safeEqual } from './util.js';
import { readRawConfig, saveRawConfig, maskedConfig } from './store.js';
import { presetNames, PRESETS } from './data/providers.js';
import { listStrategies, planRouting, resolvePolicy } from './strategy/index.js';
import { analyze } from './analyzer.js';
import { planEvaluation, runEvaluation } from './eval.js';
import { collectBenchmarks, computeSyncPlan } from './sync.js';
import { log } from './log.js';

function readDashboardHtml() {
  try {
    return fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  } catch {
    return '<!doctype html><meta charset="utf-8"><title>shunter</title><p>dashboard asset missing</p>';
  }
}

// PUT /admin/config only touches hot-applicable runtime settings; providers
// and per-key credentials have their own endpoints.
const PATCHABLE_CONFIG_KEYS = new Set([
  'evaluation',
  'routing',
  'auth',
  'probe',
  'failover',
  'sessionAffinity',
  'virtualModels'
]);

const GENERATION_ROUTES = new Map([
  ['/v1/chat/completions', 'openai'],
  ['/v1/completions', 'openai'],
  ['/v1/embeddings', 'openai'],
  ['/v1/messages', 'anthropic'],
  ['/v1/messages/count_tokens', 'anthropic']
]);

function familyForPath(path) {
  return path.startsWith('/v1/messages') ? 'anthropic' : 'openai';
}

const balanceCache = new Map();

// Only DeepSeek exposes a balance API; other providers report quota state via
// upstream errors instead. Cached briefly so /admin/stats stays cheap.
async function keyBalance(key) {
  if (!key || !/api\.deepseek\.com/.test(key.baseUrl)) return null;
  const now = Date.now();
  const cached = balanceCache.get(key.id);
  if (cached && now - cached.ts < 60_000) return cached.value;
  let value = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch(`${key.baseUrl.replace(/\/v1$/, '')}/user/balance`, {
      headers: { authorization: `Bearer ${key.token}` },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (resp.ok) {
      const data = await resp.json();
      const info = Array.isArray(data.balance_infos) ? data.balance_infos[0] : null;
      if (info) value = `${info.total_balance} ${info.currency}`;
    }
  } catch {
    value = null;
  }
  balanceCache.set(key.id, { ts: now, value });
  return value;
}

function presentedTokens(req) {
  const tokens = [];
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token) tokens.push(token);
  }
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) tokens.push(xApiKey.trim());
  return tokens;
}

function authorizeClient(req, config) {
  if (!config.auth.clientKeys.length) return true;
  return presentedTokens(req).some((presented) =>
    config.auth.clientKeys.some((expected) => safeEqual(presented, expected))
  );
}

function authorizeAdmin(req, config) {
  if (!config.auth.adminToken) return true;
  const candidates = [];
  const header = req.headers['x-admin-token'];
  if (typeof header === 'string' && header.trim()) candidates.push(header.trim());
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token) candidates.push(token);
  }
  return candidates.some((presented) => safeEqual(presented, config.auth.adminToken));
}

export function createGateway(rawConfig, opts = {}) {
  const config = normalizeConfig(rawConfig);
  const state = {
    config,
    configPath: opts.configPath ?? null,
    loadConfig: opts.loadConfig ?? null,
    startedAt: Date.now()
  };
  const router = new Router(config);
  const usageStore = new UsageStore(config.usage);
  const healthMonitor = new HealthMonitor(config, router);
  router.health = healthMonitor.health;
  healthMonitor.start();

  // Opt-in periodic sync (benchmarks.syncIntervalMs >= 60s): keeps pricing
  // and headline scores fresh without anyone pressing the admin button.
  let syncTimer = null;
  async function runScheduledSync() {
    const collected = await collectBenchmarks(state.config);
    const raw = readRawConfig(state.configPath);
    const plan = computeSyncPlan(raw, collected);
    if (!plan.pricingChanges.length && !plan.benchmarkChanges.length) {
      if (collected.errors.length) log.warn('scheduled benchmark sync had errors', { errors: collected.errors });
      return;
    }
    const { config: next } = saveRawConfig(state.configPath, (rawConfig) => {
      rawConfig.pricing = rawConfig.pricing || {};
      for (const { model, price } of plan.pricingChanges) rawConfig.pricing[model] = price;
      rawConfig.benchmarkTable = rawConfig.benchmarkTable || {};
      for (const { model, score } of plan.benchmarkChanges) rawConfig.benchmarkTable[model] = score;
      return rawConfig;
    });
    state.config = next;
    router.reload(next);
    healthMonitor.config = next;
    log.info('scheduled benchmark sync applied', {
      pricing: plan.pricingChanges.length,
      benchmarkTable: plan.benchmarkChanges.length,
      skippedMeasured: plan.skippedMeasured.length
    });
  }
  if (config.benchmarks.syncIntervalMs >= 60_000 && state.configPath) {
    syncTimer = setInterval(() => {
      runScheduledSync().catch((err) => log.warn('scheduled benchmark sync failed', { error: err.message }));
    }, config.benchmarks.syncIntervalMs);
    syncTimer.unref?.();
    state.lastSyncAt = null;
  }

  function reload() {
    if (!state.configPath || !state.loadConfig) {
      throw new Error('reload is not available (gateway was not started from a config file)');
    }
    const loaded = state.loadConfig(state.configPath);
    const nextRaw = loaded?.raw ?? (loaded?.config ?? loaded);
    const next = normalizeConfig(nextRaw);
    state.config = next;
    router.reload(next);
    healthMonitor.config = next;
    return { providers: next.providers.length, keys: router.keys.length };
  }

  async function handleRequest(req, res) {
    const method = req.method || 'GET';
    const url = new URL(req.url, 'http://internal');
    const path = url.pathname;
    const family = familyForPath(path);
    const reqId = randomId();
    const startedAt = Date.now();

    if ((path === '/' || path === '/dashboard') && method === 'GET') {
      const html = readDashboardHtml();
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(html),
        'cache-control': 'no-store'
      });
      res.end(html);
      return;
    }

    if (path === '/favicon.ico' && method === 'GET') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (path === '/healthz' && method === 'GET') {
      const snap = router.snapshot();
      const active = snap.keys.filter((k) => k.state === 'active').length;
      sendJson(res, 200, {
        status: 'ok',
        uptimeMs: snap.uptimeMs,
        providers: router.providers.length,
        keys: { total: snap.keys.length, active, coolingDown: snap.keys.length - active }
      });
      return;
    }

    if (path === '/v1/models' && method === 'GET') {
      if (!authorizeClient(req, state.config)) {
        sendError(res, 'openai', 401, 'Missing or invalid gateway API key.', 'invalid_request_error', 'invalid_api_key');
        return;
      }
      const data = [...new Set([...router.aliases(), ...state.config.virtualModels.map((v) => v.alias)])]
        .sort()
        .map((id) => ({ id, object: 'model', created: 0, owned_by: 'shunter' }));
      sendJson(res, 200, { object: 'list', data });
      return;
    }

    if (path === '/admin' || path.startsWith('/admin/')) {
      if (!authorizeAdmin(req, state.config)) {
        sendError(res, 'openai', 401, 'Missing or invalid admin token.', 'invalid_request_error');
        return;
      }
      if (path === '/admin/stats' && method === 'GET') {
        const snap = router.snapshot();
        const keys = await Promise.all(
          snap.keys.map(async (k) => ({
            ...k,
            balance: await keyBalance(router.byId.get(k.id)),
            probe: healthMonitor.latestByKey(k.id)
          }))
        );
        sendJson(res, 200, { ...snap, keys, tokens: usageStore.totals() });
        return;
      }
      if (path === '/admin/usage' && method === 'GET') {
        sendJson(
          res,
          200,
          usageStore.query({
            from: url.searchParams.get('from'),
            to: url.searchParams.get('to'),
            bucket: url.searchParams.get('bucket') || 'hour',
            provider: url.searchParams.get('provider') || undefined,
            model: url.searchParams.get('model') || undefined,
            key: url.searchParams.get('key') || undefined
          })
        );
        return;
      }
      if (path === '/admin/reload' && method === 'POST') {
        try {
          const summary = reload();
          log.info('config reloaded', summary);
          sendJson(res, 200, { ok: true, ...summary });
        } catch (err) {
          log.error('config reload failed', { error: err.message });
          sendJson(res, 500, { ok: false, error: err.message });
        }
        return;
      }
      const resetMatch = path.match(/^\/admin\/keys\/([^/]+)\/reset$/);
      if (resetMatch && method === 'POST') {
        const keyId = decodeURIComponent(resetMatch[1]);
        if (!router.resetKey(keyId)) {
          sendJson(res, 404, { ok: false, error: `unknown key: ${keyId}` });
          return;
        }
        log.info('key reset', { key: keyId });
        sendJson(res, 200, { ok: true, key: keyId, state: 'active' });
        return;
      }

      // ---- config management (file-backed gateways only) ----

      if (path === '/admin/config' && method === 'GET') {
        if (!state.configPath) {
          sendJson(res, 501, { ok: false, error: 'config management requires a config file (start with SHUNTER_CONFIG)' });
          return;
        }
        try {
          const raw = readRawConfig(state.configPath);
          sendJson(res, 200, {
            path: state.configPath,
            raw: maskedConfig(raw),
            presets: presetNames().map((name) => ({
              name,
              category: PRESETS[name].category || '',
              baseUrl: PRESETS[name].baseUrl,
              protocol: PRESETS[name].protocol,
              docs: PRESETS[name].docs || ''
            })),
            strategies: listStrategies(),
            virtualModels: state.config.virtualModels,
            evaluation: state.config.evaluation,
            routing: state.config.routing
          });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err.message });
        }
        return;
      }

      if (path === '/admin/config' && method === 'PUT') {
        if (!state.configPath) {
          log.warn('config update rejected: no config file', { reqId });
          sendJson(res, 501, { ok: false, error: 'config management requires a config file (start with SHUNTER_CONFIG)' });
          return;
        }
        let body;
        try {
          body = JSON.parse((await readBody(req, state.config.limits.maxBodyBytes)).toString('utf8') || '{}');
        } catch (err) {
          log.warn('config update rejected: body is not valid JSON', { reqId, error: err.message });
          sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' });
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          log.warn('config update rejected: patch is not a JSON object', {
            reqId,
            type: Array.isArray(body) ? 'array' : typeof body
          });
          sendJson(res, 400, { ok: false, error: 'config patch must be a JSON object' });
          return;
        }
        const keys = Object.keys(body);
        const unsupported = keys.filter((key) => !PATCHABLE_CONFIG_KEYS.has(key));
        if (unsupported.length) {
          log.warn('config update rejected: unsupported keys', {
            reqId,
            unsupported,
            patchable: [...PATCHABLE_CONFIG_KEYS]
          });
          sendJson(res, 400, {
            ok: false,
            error: `unsupported config keys: ${unsupported.join(', ')} (patchable: ${[...PATCHABLE_CONFIG_KEYS].join(', ')})`
          });
          return;
        }
        if (!keys.length) {
          log.warn('config update rejected: empty patch', { reqId });
          sendJson(res, 400, { ok: false, error: 'empty config patch' });
          return;
        }
        try {
          const { config: next } = saveRawConfig(state.configPath, (raw) => {
            for (const key of keys) {
              const incoming = body[key];
              const existing = raw[key];
              if (key === 'auth') {
                // Masked secrets round-trip safely: the UI never sees real
                // tokens, so "***masked***" means "keep the stored value".
                const prev = existing && typeof existing === 'object' ? existing : {};
                const nextAuth = { ...prev, ...(incoming && typeof incoming === 'object' ? incoming : {}) };
                if (nextAuth.adminToken === '***masked***') nextAuth.adminToken = prev.adminToken;
                if (Array.isArray(nextAuth.clientKeys) && nextAuth.clientKeys.includes('***masked***')) {
                  nextAuth.clientKeys = prev.clientKeys || [];
                }
                raw.auth = nextAuth;
                continue;
              }
              // virtualModels is edited as a full map (add/remove/rebind), so
              // replace rather than merge.
              if (key === 'virtualModels') {
                raw.virtualModels = incoming;
                continue;
              }
              const merge =
                incoming && typeof incoming === 'object' && !Array.isArray(incoming) &&
                existing && typeof existing === 'object' && !Array.isArray(existing);
              raw[key] = merge ? { ...existing, ...incoming } : incoming;
            }
            return raw;
          });
          state.config = next;
          router.reload(next);
          healthMonitor.config = next;
          log.info('config updated via admin API', {
            reqId,
            method,
            path: state.configPath,
            keys,
            providers: next.providers.length
          });
          sendJson(res, 200, {
            ok: true,
            evaluation: next.evaluation,
            routing: next.routing,
            auth: {
              adminToken: next.auth.adminToken ? '***masked***' : '',
              clientKeys: next.auth.clientKeys.map(() => '***masked***')
            },
            probe: next.probe,
            failover: next.failover,
            sessionAffinity: next.sessionAffinity,
            virtualModels: next.virtualModels
          });
        } catch (err) {
          // Covers validation errors, unreadable config files, and write
          // failures (tmp/rename): persist the exact cause for postmortems.
          log.error('config update failed', {
            reqId,
            path: state.configPath,
            keys,
            error: err.message,
            stack: err?.stack
          });
          sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
      }

      const keyMatch = path.match(/^\/admin\/providers\/([^/]+)\/keys\/([^/]+)$/);
      if (keyMatch && method === 'DELETE') {
        if (!state.configPath) {
          sendJson(res, 501, { ok: false, error: 'config management requires a config file (start with SHUNTER_CONFIG)' });
          return;
        }
        const providerName = decodeURIComponent(keyMatch[1]);
        const keyId = decodeURIComponent(keyMatch[2]);
        try {
          const { config: next } = saveRawConfig(state.configPath, (raw) => {
            const provider = (raw.providers || []).find((p) => p && p.name === providerName);
            if (!provider) throw new Error(`unknown provider: ${providerName}`);
            const before = (provider.keys || []).length;
            provider.keys = (provider.keys || []).filter((k) => {
              const id = typeof k.id === 'string' && k.id ? k.id : `${providerName}-${(provider.keys || []).indexOf(k) + 1}`;
              return id !== keyId;
            });
            if (provider.keys.length === before) throw new Error(`unknown key: ${providerName}/${keyId}`);
            return raw;
          });
          state.config = next;
          router.reload(next);
          healthMonitor.config = next;
          log.info('provider key deleted via admin API', { provider: providerName, key: keyId });
          sendJson(res, 200, { ok: true, provider: providerName, key: keyId });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
      }

      const providerMatch = path.match(/^\/admin\/providers(?:\/([^/]+))?$/);
      if (providerMatch && (method === 'POST' || method === 'DELETE')) {
        if (!state.configPath) {
          sendJson(res, 501, { ok: false, error: 'config management requires a config file (start with SHUNTER_CONFIG)' });
          return;
        }
        let body = {};
        if (method === 'POST') {
          const raw = await readBody(req, state.config.limits.maxBodyBytes);
          body = JSON.parse(raw.toString('utf8') || '{}');
        }
        let providerName;
        if (method === 'POST') {
          providerName = body?.provider?.name;
        } else {
          providerName = decodeURIComponent(providerMatch[1] || '');
        }
        if (typeof providerName !== 'string' || !providerName) {
          sendJson(res, 400, { ok: false, error: 'provider name is required' });
          return;
        }
        try {
          const { config: next } = saveRawConfig(state.configPath, (raw) => {
            raw.providers = Array.isArray(raw.providers) ? raw.providers : [];
            if (method === 'POST') {
              const incoming = body.provider;
              const index = raw.providers.findIndex((p) => p && p.name === providerName);
              if (index >= 0) {
                // Masked/empty tokens mean "keep the stored one": the admin UI
                // never sees real tokens, so edits round-trip safely.
                const old = raw.providers[index];
                (incoming.keys || []).forEach((key, i) => {
                  if (!key.token || key.token === '***masked***') {
                    const match = (old.keys || []).find((k) => k.id === key.id) || (old.keys || [])[i];
                    if (match) key.token = match.token;
                  }
                });
                raw.providers[index] = incoming;
              } else {
                raw.providers.push(incoming);
              }
            } else {
              raw.providers = raw.providers.filter((p) => p && p.name !== providerName);
            }
            return raw;
          });
          state.config = next;
          router.reload(next);
          healthMonitor.config = next;
          log.info('config updated via admin API', {
            method,
            provider: providerName,
            providers: next.providers.length,
            keys: router.keys.length
          });
          sendJson(res, 200, { ok: true, provider: providerName, providers: next.providers.length });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message });
          return;
        }
        return;
      }

      if (path === '/admin/routing/preview' && method === 'POST') {
        const rawBuf = await readBody(req, state.config.limits.maxBodyBytes);
        let body;
        try {
          body = JSON.parse(rawBuf.toString('utf8') || '{}');
        } catch {
          sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' });
          return;
        }
        const model = typeof body.model === 'string' && body.model ? body.model : null;
        if (!model) {
          sendJson(res, 400, { ok: false, error: 'model is required' });
          return;
        }
        const protocol = body.protocol === 'anthropic' ? 'anthropic' : 'openai';
        const explicit = router.resolveExplicit(protocol, model, { cross: true });
        const vmodel = explicit ? null : state.config.virtualModels.find((v) => v.alias === model);
        const candidates = explicit
          ? explicit.candidates
          : vmodel
            ? router.virtualCandidates(vmodel, protocol)
            : router.resolve(protocol, model).candidates;
        if (!candidates.length) {
          sendJson(res, 404, { ok: false, error: `model not found: ${model}` });
          return;
        }
        const policy = body.policy && ['pinned', 'economic', 'smart', 'best'].includes(body.policy)
          ? body.policy
          : resolvePolicy(state.config, model, vmodel);
        const parsedBody = body.request || (body.messages || body.system ? body : { messages: [] });
        const profile = analyze(parsedBody, protocol);
        const ranked = planRouting(candidates, policy, {
          config: state.config,
          parsedBody,
          protocol,
          alias: model
        });
        sendJson(res, 200, {
          model,
          policy,
          task: profile,
          candidates: ranked.slice(0, 20).map((c, i) => ({
            rank: i + 1,
            provider: c.key.provider,
            key: c.key.id,
            upstreamModel: c.upstreamModel,
            converted: c.converted === true,
            explain: c.strategyExplain || null
          }))
        });
        return;
      }

      // ---- offline evaluation (opt-in: evaluation.enabled) ----

      if (path === '/admin/eval' && method === 'POST') {
        if (!state.config.evaluation.enabled) {
          sendJson(res, 403, {
            ok: false,
            error: 'evaluation is disabled — set evaluation.enabled: true in config (or the admin UI) to opt in'
          });
          return;
        }
        const rawBuf = await readBody(req, state.config.limits.maxBodyBytes);
        let body = {};
        try {
          body = JSON.parse(rawBuf.toString('utf8') || '{}');
        } catch {
          sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' });
          return;
        }
        if (state.evalRunning) {
          sendJson(res, 409, { ok: false, error: 'an evaluation is already running' });
          return;
        }
        const options = {
          models: Array.isArray(body.models) ? body.models.filter((m) => typeof m === 'string' && m) : undefined
        };
        if (body.dryRun === true) {
          sendJson(res, 200, { ok: true, dryRun: true, plan: planEvaluation(state.config, options) });
          return;
        }
        state.evalRunning = true;
        try {
          const report = await runEvaluation(state.config, options);
          state.lastEvalReport = report;
          let applied = false;
          if (body.apply !== false && state.configPath) {
            const { config: next } = saveRawConfig(state.configPath, (raw) => {
              if (!raw.capabilityTable || typeof raw.capabilityTable !== 'object') raw.capabilityTable = {};
              for (const [model, caps] of report.capabilityByModel()) {
                raw.capabilityTable[model] = {
                  ...(raw.capabilityTable[model] || {}),
                  ...caps,
                  source: 'measured',
                  measuredAt: report.ranAt
                };
              }
              return raw;
            });
            state.config = next;
            router.reload(next);
            healthMonitor.config = next;
            applied = true;
            log.info('evaluation applied to capabilityTable', {
              models: [...report.capabilityByModel().keys()]
            });
          }
          const { capabilityByModel, ...serializable } = report;
          sendJson(res, 200, { ok: true, applied, capability: Object.fromEntries(capabilityByModel()), ...serializable });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err.message });
        } finally {
          state.evalRunning = false;
        }
        return;
      }

      if (path === '/admin/eval/results' && method === 'GET') {
        if (!state.lastEvalReport) {
          sendJson(res, 404, { ok: false, error: 'no evaluation has been run yet' });
          return;
        }
        const { capabilityByModel, ...serializable } = state.lastEvalReport;
        sendJson(res, 200, { ok: true, capability: Object.fromEntries(capabilityByModel()), ...serializable });
        return;
      }

      // ---- benchmark/pricing sync (public sources; measured data wins) ----

      if (path === '/admin/sync-benchmarks' && method === 'POST') {
        const rawBuf = await readBody(req, state.config.limits.maxBodyBytes);
        let body = {};
        try {
          body = JSON.parse(rawBuf.toString('utf8') || '{}');
        } catch {
          sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' });
          return;
        }
        const options = {
          models: Array.isArray(body.models) ? body.models.filter((m) => typeof m === 'string' && m) : undefined
        };
        const collected = await collectBenchmarks(state.config, options);
        const raw = state.configPath ? readRawConfig(state.configPath) : null;
        const plan = computeSyncPlan(raw, collected, {
          overwritePricing: body.overwritePricing === true,
          overwriteBenchmarks: body.overwriteBenchmarks !== false
        });
        if (body.dryRun === true || !state.configPath) {
          sendJson(res, 200, {
            ok: true,
            dryRun: body.dryRun === true,
            persisted: false,
            reason: state.configPath ? null : 'config management requires a config file',
            errors: collected.errors,
            ...plan
          });
          return;
        }
        try {
          const { config: next } = saveRawConfig(state.configPath, (rawConfig) => {
            rawConfig.pricing = rawConfig.pricing || {};
            for (const { model, price } of plan.pricingChanges) rawConfig.pricing[model] = price;
            rawConfig.benchmarkTable = rawConfig.benchmarkTable || {};
            for (const { model, score } of plan.benchmarkChanges) rawConfig.benchmarkTable[model] = score;
            return rawConfig;
          });
          state.config = next;
          router.reload(next);
          healthMonitor.config = next;
          log.info('benchmarks synced', {
            pricing: plan.pricingChanges.length,
            benchmarkTable: plan.benchmarkChanges.length,
            errors: collected.errors.length
          });
          sendJson(res, 200, { ok: true, dryRun: false, persisted: true, errors: collected.errors, ...plan });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err.message, errors: collected.errors, ...plan });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'unknown admin route' });
      return;
    }

    const protocol = GENERATION_ROUTES.get(path);
    if (protocol) {
      if (method !== 'POST') {
        sendError(res, family, 405, 'Method not allowed.', 'invalid_request_error');
        return;
      }
      if (!authorizeClient(req, state.config)) {
        sendError(
          res,
          family,
          401,
          'Missing or invalid gateway API key.',
          family === 'anthropic' ? 'authentication_error' : 'invalid_request_error',
          family === 'anthropic' ? undefined : 'invalid_api_key'
        );
        return;
      }

      let bodyBuf;
      try {
        bodyBuf = await readBody(req, state.config.limits.maxBodyBytes);
      } catch (err) {
        if (err instanceof HttpError) {
          sendError(res, family, err.status, err.message, 'invalid_request_error', 'request_too_large');
          return;
        }
        throw err;
      }

      let parsedBody;
      try {
        parsedBody = JSON.parse(bodyBuf.toString('utf8'));
      } catch {
        sendError(res, family, 400, 'Request body is not valid JSON.', 'invalid_request_error');
        return;
      }
      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        sendError(res, family, 400, 'Request body must be a JSON object.', 'invalid_request_error');
        return;
      }

      router.global.requests++;
      const meta = await forward({
        req,
        res,
        method,
        path: path + url.search,
        bodyBuf,
        parsedBody,
        protocol,
        router,
        config: state.config,
        usage: usageStore,
        health: healthMonitor
      });
      if (meta.failovers > 0) router.global.failovers++;

      log.info('request', {
        id: reqId,
        method,
        path,
        protocol,
        model: meta.model,
        upstreamModel: meta.upstreamModel,
        provider: meta.provider,
        key: meta.keyId,
        status: meta.status ?? res.statusCode,
        attempts: meta.attempts,
        streamed: meta.streamed || false,
        clientGone: meta.clientGone || false,
        in: meta.usage?.known ? meta.usage.input : undefined,
        out: meta.usage?.known ? meta.usage.output : undefined,
        ms: Date.now() - startedAt
      });
      return;
    }

    sendError(res, family, 404, `No route for ${method} ${path}.`, 'invalid_request_error');
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      log.error('unhandled request error', { error: err?.message, stack: err?.stack });
      if (!res.headersSent) {
        let family = 'openai';
        try {
          family = familyForPath(new URL(req.url, 'http://internal').pathname);
        } catch {
          // keep default
        }
        sendError(res, family, 500, 'Internal gateway error.', 'api_error');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });

  return {
    server,
    router,
    usage: usageStore,
    get config() {
      return state.config;
    },
    reload,
    async close() {
      healthMonitor.stop();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await usageStore.close();
    }
  };
}
