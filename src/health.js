import { log } from './log.js';

const PROTOCOLS = ['openai', 'anthropic'];

function probeHeaders(key, protocol) {
  const headers = { 'content-type': 'application/json' };
  const noAuth = key.authHeader === null;
  if (protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (!noAuth) headers['x-api-key'] = key.token;
  } else if (!noAuth) {
    headers.authorization = `Bearer ${key.token}`;
  }
  if (key.authHeader) {
    delete headers.authorization;
    delete headers['x-api-key'];
    const prefix = key.authPrefix ?? (key.authHeader === 'authorization' ? 'Bearer ' : '');
    headers[key.authHeader] = `${prefix}${key.token}`;
  }
  Object.assign(headers, key.headers || {});
  return headers;
}

function probeBody(protocol, model) {
  const messages = [{ role: 'user', content: 'ping' }];
  return { model, max_tokens: 1, messages };
}

function resolveProbeModel(provider, model) {
  if (Object.prototype.hasOwnProperty.call(provider.models, model)) return provider.models[model];
  if (Object.values(provider.models).includes(model)) return model;
  if (Object.prototype.hasOwnProperty.call(provider.models, '*')) {
    return provider.models['*'] === '*' ? model : provider.models['*'];
  }
  return null;
}

// Active health probing: on-failure full sweeps plus a periodic background
// sweep, so seat availability is known rather than guessed from cooldowns.
export class HealthMonitor {
  constructor(config, router) {
    this.config = config;
    this.router = router;
    this.health = new Map(); // `${keyId}|${model}` -> { live, at, status }
    this.lastProbe = new Map(); // `${protocol}|${model}` -> ts
    this.timer = null;
    this.running = new Set();
  }

  async probeKey(key, model) {
    const protocol = key.protocol;
    let base = key.baseUrl.replace(/\/+$/, '');
    if (base.includes('{model}')) {
      base = base.split('{model}').map((part, i) => (i === 0 ? part : `${encodeURIComponent(model)}${part}`)).join('');
    }
    let url = base + (protocol === 'anthropic' ? '/messages' : '/chat/completions');
    const extra = key.query || {};
    const entries = Object.entries(extra);
    if (entries.length) {
      url += (url.includes('?') ? '&' : '?') + entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.probe.timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: probeHeaders(key, protocol),
        body: JSON.stringify(probeBody(protocol, model)),
        signal: controller.signal
      });
      // Drain briefly so the connection can be reused / closed cleanly.
      try {
        await resp.arrayBuffer();
      } catch {
        // ignore
      }
      return { live: resp.ok, status: resp.status };
    } catch {
      return { live: false, status: 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  // 对全部 provider 做一轮探测：每个 key 按其 provider 的原生协议探测，
  // 健康记录按 `keyId|upstreamModel` 存档，与路由层完全一致。
  async probeAll(model, { force = false } = {}) {
    if (!this.config.probe.enabled) return null;
    if (this.running.has(model)) return null;
    const now = Date.now();
    if (!force && now - (this.lastProbe.get(model) || 0) < this.config.probe.minIntervalMs) return null;
    this.running.add(model);
    this.lastProbe.set(model, now);

    const targets = [];
    for (const provider of this.router.providers) {
      const probeModel = resolveProbeModel(provider, model);
      if (!probeModel) continue;
      for (const key of provider.keys) targets.push({ key, probeModel });
    }
    const live = [];
    const dead = [];
    const concurrency = Math.max(1, this.config.probe.concurrency);
    let index = 0;
    const worker = async () => {
      while (index < targets.length) {
        const { key, probeModel } = targets[index++];
        const result = await this.probeKey(key, probeModel);
        this.health.set(`${key.id}|${probeModel}`, { live: result.live, at: Date.now(), status: result.status });
        this.router.applyProbe(key, result.live, result.status, probeModel);
        (result.live ? live : dead).push(key.id);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
    this.running.delete(model);
    log.info('health probe', { model, probed: targets.length, live: live.length, dead: dead.length });
    return { model, probed: targets.length, live, dead };
  }

  // Fire-and-forget sweep triggered by a request failure.
  trigger(model) {
    if (!this.config.probe.enabled || !this.config.probe.onFailure) return;
    this.probeAll(model).catch((err) => log.warn('health probe failed', { error: err.message }));
  }

  start() {
    if (!this.config.probe.enabled || this.timer) return;
    const sweep = () => {
      const aliases = new Set();
      for (const protocol of PROTOCOLS) {
        aliases.add(this.config.probe.models?.[protocol] || 'auto');
      }
      for (const model of aliases) {
        this.probeAll(model, { force: true }).catch((err) =>
          log.warn('periodic probe failed', { error: err.message })
        );
      }
    };
    if (this.config.probe.startupSweep !== false) sweep();
    this.timer = setInterval(sweep, this.config.probe.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  latestByKey(keyId) {
    let best = null;
    for (const [k, v] of this.health) {
      if (k.startsWith(`${keyId}|`) && (!best || v.at > best.at)) best = { ...v, model: k.slice(keyId.length + 1) };
    }
    return best;
  }
}
