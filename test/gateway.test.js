import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGateway } from '../src/server.js';
import { startMockUpstream, startGateway, postJson, openaiCompletion, makeConfig } from './helpers.js';

function bearer(record) {
  return (record.headers.authorization || '').replace(/^Bearer /, '');
}

test('routes OpenAI requests, maps model alias and injects upstream key', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(makeConfig(upstream.url));
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.model, 'upstream-test-model');
    assert.equal(upstream.requests.length, 1);
    assert.equal(bearer(upstream.requests[0]), 'tok-ok');
    assert.equal(upstream.requests[0].url, '/v1/chat/completions');
    assert.equal(resp.headers.get('x-shunter-key'), 'k1');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('passes through wildcard models unchanged', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(makeConfig(upstream.url));
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'whatever-9' });
    assert.equal(resp.status, 200);
    assert.equal(upstream.requests[0].body.model, 'whatever-9');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('fails over to the next key when upstream returns 500', async () => {
  const upstream = await startMockUpstream((record, res) => {
    if (bearer(record) === 'tok-bad') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'boom', type: 'server_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { m: 'm-up' },
          keys: [
            { id: 'bad', token: 'tok-bad' },
            { id: 'good', token: 'tok-good' }
          ]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('x-shunter-key'), 'good');
    const badStats = gw.router.snapshot().keys.find((k) => k.id === 'bad');
    assert.equal(badStats.state, 'cooldown');
    assert.ok(badStats.failCount >= 1);
    assert.ok(badStats.cooldownRemainingMs > 0);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('puts a key into a long cooldown after 401', async () => {
  const upstream = await startMockUpstream((record, res) => {
    if (bearer(record) === 'tok-invalid') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key', type: 'invalid_request_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { m: 'm-up' },
          keys: [
            { id: 'invalid', token: 'tok-invalid' },
            { id: 'good', token: 'tok-good' }
          ]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' });
    assert.equal(resp.status, 200);
    const stats = gw.router.snapshot().keys.find((k) => k.id === 'invalid');
    assert.equal(stats.state, 'cooldown');
    assert.ok(stats.cooldownRemainingMs > 4000);
    assert.equal(stats.lastError.kind, 'unauthorized');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('honors Retry-After on 429', async () => {
  const upstream = await startMockUpstream((record, res) => {
    if (bearer(record) === 'tok-limit') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' });
      res.end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { m: 'm-up' },
          keys: [
            { id: 'limited', token: 'tok-limit' },
            { id: 'good', token: 'tok-good' }
          ]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' });
    assert.equal(resp.status, 200);
    const stats = gw.router.snapshot().keys.find((k) => k.id === 'limited');
    assert.equal(stats.state, 'cooldown');
    assert.ok(stats.cooldownRemainingMs >= 1500, `remaining=${stats.cooldownRemainingMs}`);
    assert.ok(stats.cooldownRemainingMs <= 2100, `remaining=${stats.cooldownRemainingMs}`);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('prefers lower priority number while the primary key is healthy', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { m: 'm-up' },
          keys: [
            { id: 'backup', token: 'tok-backup', priority: 2 },
            { id: 'primary', token: 'tok-primary', priority: 1 }
          ]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('x-shunter-key'), 'primary');
    assert.equal(upstream.requests.length, 1);
    assert.equal(bearer(upstream.requests[0]), 'tok-primary');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('streams SSE chunks through to the client', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n');
    setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":"llo"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    }, 20);
  });
  const gw = await startGateway(makeConfig(upstream.url));
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'test-model', stream: true });
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get('content-type'), /text\/event-stream/);
    assert.equal(resp.headers.get('x-shunter-key'), 'k1');
    const text = await resp.text();
    assert.ok(text.includes('"he"'));
    assert.ok(text.includes('"llo"'));
    assert.ok(text.includes('[DONE]'));
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('routes Anthropic messages with x-api-key and version headers', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: record.body?.model,
        content: [{ type: 'text', text: 'hi' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 }
      })
    );
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'anthropic-mock',
          protocol: 'anthropic',
          baseUrl: `${upstream.url}/v1`,
          models: { claude: 'claude-upstream' },
          keys: [{ id: 'a1', token: 'sk-ant-1' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(
      `${gw.url}/v1/messages`,
      { model: 'claude', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
      { 'anthropic-beta': 'test-beta' }
    );
    assert.equal(resp.status, 200);
    const record = upstream.requests[0];
    assert.equal(record.url, '/v1/messages');
    assert.equal(record.headers['x-api-key'], 'sk-ant-1');
    assert.equal(record.headers['anthropic-version'], '2023-06-01');
    assert.equal(record.headers['anthropic-beta'], 'test-beta');
    assert.equal(record.body.model, 'claude-upstream');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('returns model_not_found with each protocol error shape', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'o',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { known: 'known' },
          keys: [{ id: 'o1', token: 'tok-o' }]
        },
        {
          name: 'a',
          protocol: 'anthropic',
          baseUrl: `${upstream.url}/v1`,
          models: { claude: 'claude' },
          keys: [{ id: 'a1', token: 'tok-a' }]
        }
      ]
    })
  );
  try {
    const openaiResp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'nope' });
    assert.equal(openaiResp.status, 404);
    const openaiBody = await openaiResp.json();
    assert.equal(openaiBody.error.type, 'invalid_request_error');
    assert.equal(openaiBody.error.code, 'model_not_found');

    const anthropicResp = await postJson(`${gw.url}/v1/messages`, { model: 'nope', max_tokens: 1 });
    assert.equal(anthropicResp.status, 404);
    const anthropicBody = await anthropicResp.json();
    assert.equal(anthropicBody.type, 'error');
    assert.equal(anthropicBody.error.type, 'not_found_error');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('enforces gateway client auth when configured', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(makeConfig(upstream.url, { auth: { clientKeys: ['gw-secret'], adminToken: '' } }));
  const body = { model: 'test-model' };
  try {
    const noAuth = await postJson(`${gw.url}/v1/chat/completions`, body);
    assert.equal(noAuth.status, 401);

    const wrong = await postJson(`${gw.url}/v1/chat/completions`, body, { authorization: 'Bearer nope' });
    assert.equal(wrong.status, 401);

    const bearer = await postJson(`${gw.url}/v1/chat/completions`, body, { authorization: 'Bearer gw-secret' });
    assert.equal(bearer.status, 200);

    const xApiKey = await postJson(`${gw.url}/v1/chat/completions`, body, { 'x-api-key': 'gw-secret' });
    assert.equal(xApiKey.status, 200);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('returns the last upstream error when every key fails', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'boom', type: 'server_error' } }));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { m: 'm-up' },
          keys: [
            { id: 'k1', token: 'tok-1' },
            { id: 'k2', token: 'tok-2' }
          ]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' });
    assert.equal(resp.status, 500);
    assert.equal(resp.headers.get('x-shunter-failover'), 'exhausted');
    assert.equal(resp.headers.get('x-shunter-attempts'), '2');
    const json = await resp.json();
    assert.equal(json.error.message, 'boom');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('passes client errors through without penalizing the key', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'bad request', type: 'invalid_request_error' } }));
  });
  const gw = await startGateway(makeConfig(upstream.url));
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'test-model' });
    assert.equal(resp.status, 400);
    const json = await resp.json();
    assert.equal(json.error.message, 'bad request');
    const stats = gw.router.snapshot().keys.find((k) => k.id === 'k1');
    assert.equal(stats.state, 'active');
    assert.equal(stats.stats.failures, 0);

    const second = await postJson(`${gw.url}/v1/chat/completions`, { model: 'test-model' });
    assert.equal(second.status, 400);
    assert.equal(upstream.requests.length, 2);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('rejects malformed JSON and oversized bodies', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(makeConfig(upstream.url, { limits: { maxBodyBytes: 64 } }));
  try {
    const bad = await postJson(`${gw.url}/v1/chat/completions`, 'not-json{');
    assert.equal(bad.status, 400);

    const big = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'test-model',
      padding: 'x'.repeat(512)
    });
    assert.equal(big.status, 413);
    assert.equal(upstream.requests.length, 0);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('lists model aliases on /v1/models', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { b: 'b', a: 'a', '*': '*' },
          keys: [{ id: 'k1', token: 'tok' }]
        }
      ]
    })
  );
  try {
    const resp = await fetch(`${gw.url}/v1/models`);
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.deepEqual(
      json.data.map((m) => m.id),
      ['a', 'b', 'shunter/auto', 'shunter/best', 'shunter/cheap']
    );
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('admin stats require a token and key reset clears cooldown', async () => {
  const upstream = await startMockUpstream((record, res) => {
    if (bearer(record) === 'tok-bad') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'boom' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      auth: { clientKeys: [], adminToken: 'secret' },
      providers: [
        {
          name: 'mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { m: 'm-up' },
          keys: [
            { id: 'bad', token: 'tok-bad' },
            { id: 'good', token: 'tok-good' }
          ]
        }
      ]
    })
  );
  try {
    const first = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' });
    assert.equal(first.status, 200);

    const unauthorized = await fetch(`${gw.url}/admin/stats`);
    assert.equal(unauthorized.status, 401);

    const statsResp = await fetch(`${gw.url}/admin/stats`, {
      headers: { 'x-admin-token': 'secret' }
    });
    assert.equal(statsResp.status, 200);
    const stats = await statsResp.json();
    const bad = stats.keys.find((k) => k.id === 'bad');
    assert.equal(bad.state, 'cooldown');
    assert.ok(stats.global.requests >= 1);

    const resetResp = await fetch(`${gw.url}/admin/keys/bad/reset`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret' }
    });
    assert.equal(resetResp.status, 200);

    const after = await fetch(`${gw.url}/admin/stats`, {
      headers: { 'x-admin-token': 'secret' }
    });
    const afterStats = await after.json();
    assert.equal(afterStats.keys.find((k) => k.id === 'bad').state, 'active');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('admin reload swaps in a new key set', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });

  let current = makeConfig(upstream.url, {
    providers: [
      {
        name: 'mock',
        protocol: 'openai',
        baseUrl: `${upstream.url}/v1`,
        models: { m: 'm-up' },
        keys: [{ id: 'old', token: 'tok-old' }]
      }
    ]
  });

  const gw = await startGateway(current, {
    configPath: '/virtual/config.json',
    loadConfig: () => ({ config: current })
  });
  try {
    const first = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' });
    assert.equal(first.status, 200);
    assert.equal(bearer(upstream.requests[0]), 'tok-old');

    current = makeConfig(upstream.url, {
      providers: [
        {
          name: 'mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { m: 'm-up' },
          keys: [{ id: 'new', token: 'tok-new' }]
        }
      ]
    });

    const reloadResp = await fetch(`${gw.url}/admin/reload`, { method: 'POST' });
    assert.equal(reloadResp.status, 200);
    assert.deepEqual((await reloadResp.json()).keys, 1);

    const second = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' });
    assert.equal(second.status, 200);
    assert.equal(bearer(upstream.requests[1]), 'tok-new');
    assert.equal(gw.router.keys.length, 1);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('supports custom upstream auth header overrides', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'azure-style',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { 'test-model': 'azure-deployment' },
          auth: { header: 'api-key', prefix: '' },
          keys: [{ id: 'az1', token: 'azure-secret' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'test-model' });
    assert.equal(resp.status, 200);
    const record = upstream.requests[0];
    assert.equal(record.headers['api-key'], 'azure-secret');
    assert.equal(record.headers.authorization, undefined);
    assert.equal(record.headers['x-api-key'], undefined);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('serves the token usage dashboard page', async () => {
  const gw = await startGateway(makeConfig('http://127.0.0.1:1'));
  try {
    for (const pagePath of ['/', '/dashboard']) {
      const resp = await fetch(`${gw.url}${pagePath}`);
      assert.equal(resp.status, 200);
      assert.match(resp.headers.get('content-type'), /text\/html/);
      const text = await resp.text();
      assert.ok(text.includes('shunter'));
      assert.ok(text.includes('/admin/usage'));
    }
  } finally {
    await gw.close();
  }
});

test('rejects duplicate key ids in config', () => {
  assert.throws(
    () =>
      createGateway({
        providers: [
          {
            name: 'p1',
            protocol: 'openai',
            baseUrl: 'http://127.0.0.1:1/v1',
            models: { m: 'm' },
            keys: [{ id: 'dup', token: 'a' }]
          },
          {
            name: 'p2',
            protocol: 'openai',
            baseUrl: 'http://127.0.0.1:1/v1',
            models: { m: 'm' },
            keys: [{ id: 'dup', token: 'b' }]
          }
        ]
      }),
    /duplicate key id/
  );
});

test('passes auto-mode safeguards pair and tool-use ids through unchanged', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_abc123', name: 'Bash', input: { command: 'ls' } }],
        safeguard_results: [{ id: 'toolu_abc123', verdict: 'allow' }],
        usage: { input_tokens: 5, output_tokens: 5 }
      })
    );
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'anthropic-mock',
          protocol: 'anthropic',
          baseUrl: `${upstream.url}/v1`,
          models: { '*': '*' },
          keys: [{ id: 'a1', token: 'sk-ant' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(
      `${gw.url}/v1/messages`,
      {
        model: 'claude-opus-5-5',
        max_tokens: 16,
        safeguards: [{ tool_use_id: 'toolu_abc123', action: 'Bash' }],
        messages: [{ role: 'user', content: 'hi' }]
      },
      { 'anthropic-beta': 'safeguards-2026-01-01', 'anthropic-version': '2023-06-01' }
    );
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.deepEqual(body.safeguard_results, [{ id: 'toolu_abc123', verdict: 'allow' }]);
    assert.equal(body.content[0].id, 'toolu_abc123');
    const sent = upstream.requests[0];
    assert.deepEqual(sent.body.safeguards, [{ tool_use_id: 'toolu_abc123', action: 'Bash' }]);
    assert.equal(sent.headers['anthropic-beta'], 'safeguards-2026-01-01');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('cross-protocol: anthropic client is served by an openai upstream', async () => {
  const upstream = await startMockUpstream((record, res) => {
    assert.equal(record.url, '/v1/chat/completions');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'openai-mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { 'cc-model': 'up-cc-model' },
          keys: [{ id: 'ok1', token: 'tok-ok' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/messages`, {
      model: 'cc-model',
      max_tokens: 64,
      system: 'be brief',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('x-shunter-key'), 'ok1');
    const body = await resp.json();
    assert.equal(body.type, 'message');
    assert.equal(body.role, 'assistant');
    assert.equal(body.model, 'cc-model');
    assert.equal(body.content[0].type, 'text');
    assert.equal(body.stop_reason, 'end_turn');
    assert.equal(body.usage.input_tokens, 1);
    assert.equal(body.usage.output_tokens, 1);

    const sent = upstream.requests[0];
    assert.equal(sent.body.model, 'up-cc-model');
    assert.equal(sent.body.max_tokens, 64);
    assert.equal(sent.body.messages[0].role, 'system');
    assert.equal(sent.body.messages[1].role, 'user');
    assert.equal(bearer(sent), 'tok-ok');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('cross-protocol: anthropic streaming client is served by an openai SSE upstream', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish = null) =>
      `data: ${JSON.stringify({
        id: 'chatcmpl-x',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`;
    res.write(chunk({ role: 'assistant', content: '' }));
    res.write(chunk({ content: 'he' }));
    res.write(chunk({ content: 'llo' }));
    res.write(chunk({}, 'stop'));
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-x',
        object: 'chat.completion.chunk',
        choices: [],
        usage: { prompt_tokens: 4, completion_tokens: 2 }
      })}\n\n`
    );
    res.end('data: [DONE]\n\n');
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'openai-mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { 'cc-model': 'up-cc-model' },
          keys: [{ id: 'ok1', token: 'tok-ok' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/messages`, {
      model: 'cc-model',
      max_tokens: 32,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(resp.status, 200);
    assert.ok((resp.headers.get('content-type') || '').includes('text/event-stream'));
    const text = await resp.text();
    assert.ok(text.includes('event: message_start'));
    assert.ok(text.includes('"text_delta"'));
    assert.ok(text.includes('"text":"he"'));
    assert.ok(text.includes('"text":"llo"'));
    assert.ok(text.includes('"stop_reason":"end_turn"'));
    assert.ok(text.includes('"input_tokens":4'));
    assert.ok(text.includes('event: message_stop'));
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('cross-protocol: openai client is served by an anthropic upstream', async () => {
  const upstream = await startMockUpstream((record, res) => {
    assert.equal(record.url, '/v1/messages');
    assert.equal(record.headers['x-api-key'], 'sk-ant');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_mock',
        type: 'message',
        role: 'assistant',
        model: 'up-cc-model',
        content: [{ type: 'text', text: 'hello' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 6, output_tokens: 3 }
      })
    );
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'anthropic-mock',
          protocol: 'anthropic',
          baseUrl: `${upstream.url}/v1`,
          models: { 'oa-model': 'up-cc-model' },
          keys: [{ id: 'a1', token: 'sk-ant' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'oa-model',
      max_tokens: 100,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' }
      ]
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.object, 'chat.completion');
    assert.equal(body.model, 'oa-model');
    assert.equal(body.choices[0].message.content, 'hello');
    assert.equal(body.choices[0].finish_reason, 'stop');
    assert.equal(body.usage.prompt_tokens, 6);
    assert.equal(body.usage.completion_tokens, 3);

    const sent = upstream.requests[0];
    assert.equal(sent.body.model, 'up-cc-model');
    assert.equal(sent.body.system, 'sys');
    assert.equal(sent.body.max_tokens, 100);
    assert.equal(sent.body.messages[0].role, 'user');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('cross-protocol: upstream error bodies are converted to the client protocol', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'model not found', type: 'invalid_request_error', code: 'm' } }));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'openai-mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { 'cc-model': 'up-cc-model' },
          keys: [{ id: 'ok1', token: 'tok-ok' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/messages`, {
      model: 'cc-model',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(resp.status, 404);
    const body = await resp.json();
    assert.equal(body.type, 'invalid_request_error');
    assert.equal(body.message, 'model not found');
  } finally {
    await gw.close();
    await upstream.close();
  }
});
