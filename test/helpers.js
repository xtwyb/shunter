import http from 'node:http';
import { createGateway } from '../src/server.js';

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve) => {
    server.listen(0, host, () => resolve(server.address().port));
  });
}

export async function startMockUpstream(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = null;
      }
      const record = { method: req.method, url: req.url, headers: req.headers, body, raw };
      requests.push(record);
      Promise.resolve(handler(record, res)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
        }
        res.end(JSON.stringify({ error: { message: err.message } }));
      });
    });
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

export async function startGateway(rawConfig, opts = {}) {
  const gateway = createGateway(rawConfig, opts);
  await listen(gateway.server);
  const port = gateway.server.address().port;
  return {
    gateway,
    router: gateway.router,
    url: `http://127.0.0.1:${port}`,
    async close() {
      await gateway.close();
    }
  };
}

export function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

export function openaiCompletion(body, overrides = {}) {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    model: body?.model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    ...overrides
  };
}

export function makeConfig(upstreamUrl, overrides = {}) {
  const { providers, failover, auth, limits, usage, probe, ...rest } = overrides;
  return {
    listen: { host: '127.0.0.1', port: 0 },
    ...(auth ? { auth } : {}),
    ...(limits ? { limits } : {}),
    usage: usage || { enabled: true, file: '' },
    probe: probe || { enabled: false },
    failover: {
      maxAttempts: 3,
      baseCooldownMs: 200,
      maxCooldownMs: 1000,
      rateLimitCooldownMs: 200,
      unauthorizedCooldownMs: 5000,
      ...(failover || {})
    },
    providers: providers || [
      {
        name: 'mock',
        protocol: 'openai',
        baseUrl: `${upstreamUrl}/v1`,
        models: { 'test-model': 'upstream-test-model', '*': '*' },
        keys: [{ id: 'k1', token: 'tok-ok' }]
      }
    ],
    ...rest
  };
}
