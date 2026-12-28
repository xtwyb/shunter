import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from '../src/server.js';
import { startMockUpstream, startGateway, postJson, openaiCompletion, makeConfig } from './helpers.js';

// Two upstreams answering on different paths so we can tell who served.
function makeVmodelConfig(cheapUrl, expensiveUrl) {
  return makeConfig('http://127.0.0.1:1', {
    routing: { defaultPolicy: 'pinned' },
    virtualModels: {
      'shunter/auto': { policy: 'economic' }
    },
    providers: [
      {
        name: 'expensive',
        protocol: 'openai',
        baseUrl: `${expensiveUrl}/v1`,
        models: { 'gpt-4o': 'gpt-4o' },
        keys: [{ id: 'k-exp', token: 'tok-exp' }]
      },
      {
        name: 'cheap',
        protocol: 'openai',
        baseUrl: `${cheapUrl}/v1`,
        models: { 'gpt-4o-mini': 'gpt-4o-mini' },
        keys: [{ id: 'k-cheap', token: 'tok-cheap' }]
      }
    ]
  });
}

test('virtual model request is routed by the configured policy', async () => {
  const cheapUpstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const expensiveUpstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(makeVmodelConfig(cheapUpstream.url, expensiveUpstream.url));
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'shunter/auto',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(resp.status, 200);
    // economic policy: gpt-4o-mini (~$0.37/M blended) beats gpt-4o (~$6.25/M)
    assert.equal(cheapUpstream.requests.length, 1);
    assert.equal(expensiveUpstream.requests.length, 0);
    assert.equal(cheapUpstream.requests[0].body.model, 'gpt-4o-mini');
    assert.equal(resp.headers.get('x-shunter-policy'), 'economic');
    assert.equal(resp.headers.get('x-shunter-routed-to'), 'cheap/gpt-4o-mini');
    const json = await resp.json();
    // response model reflects the upstream model, consistent with plain aliasing
    assert.equal(json.model, 'gpt-4o-mini');
  } finally {
    await gw.close();
    await cheapUpstream.close();
    await expensiveUpstream.close();
  }
});

test('virtual models appear in /v1/models and fail over across providers', async () => {
  // economic ranks cheap first; when cheap fails, the request lands on expensive
  const cheapUpstream = await startMockUpstream((record, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'boom' } }));
  });
  const expensiveUpstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(makeVmodelConfig(cheapUpstream.url, expensiveUpstream.url));
  try {
    const modelsResp = await fetch(`${gw.url}/v1/models`);
    const models = await modelsResp.json();
    const ids = models.data.map((m) => m.id);
    assert.ok(ids.includes('shunter/auto'));
    assert.ok(ids.includes('gpt-4o-mini'));

    const resp = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'shunter/auto',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(resp.status, 200);
    // ranked first but failing over to the second candidate
    assert.equal(cheapUpstream.requests.length, 1);
    assert.equal(expensiveUpstream.requests.length, 1);
    assert.equal(resp.headers.get('x-shunter-key'), 'k-exp');
  } finally {
    await gw.close();
    await expensiveUpstream.close();
    await cheapUpstream.close();
  }
});

test('unknown model error lists virtual models too', async () => {
  const gw = await startGateway(makeVmodelConfig('http://127.0.0.1:1', 'http://127.0.0.1:1'));
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'no-such-model',
      messages: []
    });
    assert.equal(resp.status, 404);
    const json = await resp.json();
    const message = json.error?.message || '';
    assert.ok(message.includes('shunter/auto'), message);
  } finally {
    await gw.close();
  }
});

test('provider/model prefix pins one provider, beating virtual models', async () => {
  const cheapUpstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const expensiveUpstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  // defaultPolicy economic would otherwise send everything to the cheap
  // provider; the explicit prefix must override that intent.
  const gw = await startGateway(makeConfig('http://127.0.0.1:1', {
    routing: { defaultPolicy: 'economic' },
    providers: [
      {
        name: 'expensive',
        protocol: 'openai',
        baseUrl: `${expensiveUpstream.url}/v1`,
        models: { 'gpt-4o': 'gpt-4o' },
        keys: [{ id: 'k-exp', token: 'tok-exp' }]
      },
      {
        name: 'cheap',
        protocol: 'openai',
        baseUrl: `${cheapUpstream.url}/v1`,
        models: { 'gpt-4o-mini': 'gpt-4o-mini' },
        keys: [{ id: 'k-cheap', token: 'tok-cheap' }]
      }
    ]
  }));
  try {
    const forced = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'expensive/gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(forced.status, 200);
    assert.equal(expensiveUpstream.requests.length, 1);
    assert.equal(cheapUpstream.requests.length, 0);
    assert.equal(forced.headers.get('x-shunter-routed-to'), 'expensive/gpt-4o');

    // unknown provider is not treated as an explicit target
    const unknownProvider = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'nope/gpt-4o',
      messages: []
    });
    assert.equal(unknownProvider.status, 404);

    // known provider, unknown model -> 404 instead of falling back elsewhere
    const unknownModel = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'expensive/no-such-model',
      messages: []
    });
    assert.equal(unknownModel.status, 404);
    assert.equal(expensiveUpstream.requests.length, 1);

    // preview understands the same syntax
    const preview = await postJson(`${gw.url}/admin/routing/preview`, {
      model: 'expensive/gpt-4o',
      protocol: 'openai',
      request: { messages: [{ role: 'user', content: 'hi' }] }
    });
    assert.equal(preview.status, 200);
    const previewJson = await preview.json();
    assert.equal(previewJson.candidates[0].provider, 'expensive');
  } finally {
    await gw.close();
    await cheapUpstream.close();
    await expensiveUpstream.close();
  }
});

test('admin routing preview ranks candidates and reports the policy', async () => {
  const cheapUpstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(makeVmodelConfig(cheapUpstream.url, 'http://127.0.0.1:1'));
  try {
    const resp = await postJson(`${gw.url}/admin/routing/preview`, {
      model: 'shunter/auto',
      protocol: 'openai',
      policy: 'economic',
      request: { messages: [{ role: 'user', content: 'write me a poem' }] }
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.policy, 'economic');
    assert.equal(json.candidates[0].upstreamModel, 'gpt-4o-mini');
    assert.equal(json.candidates[0].rank, 1);
    assert.equal(json.candidates[0].provider, 'cheap');
    assert.ok(json.candidates[0].explain.costPerM < json.candidates[1].explain.costPerM);
  } finally {
    await gw.close();
    await cheapUpstream.close();
  }
});

test('admin config API requires a config file', async () => {
  const gw = await startGateway(makeVmodelConfig('http://127.0.0.1:1', 'http://127.0.0.1:1'));
  try {
    const resp = await fetch(`${gw.url}/admin/config`);
    assert.equal(resp.status, 501);
    const put = await fetch(`${gw.url}/admin/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ evaluation: { enabled: true } })
    });
    assert.equal(put.status, 501);
  } finally {
    await gw.close();
  }
});

test('built-in virtual models exist when the config declares none', async () => {
  const cheapUpstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const expensiveUpstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(
    makeConfig('http://127.0.0.1:1', {
      providers: [
        {
          name: 'expensive',
          protocol: 'openai',
          baseUrl: `${expensiveUpstream.url}/v1`,
          models: { 'gpt-4o': 'gpt-4o' },
          keys: [{ id: 'k-exp', token: 'tok-exp' }]
        },
        {
          name: 'cheap',
          protocol: 'openai',
          baseUrl: `${cheapUpstream.url}/v1`,
          models: { 'gpt-4o-mini': 'gpt-4o-mini' },
          keys: [{ id: 'k-cheap', token: 'tok-cheap' }]
        }
      ]
    })
  );
  try {
    const models = await (await fetch(`${gw.url}/v1/models`)).json();
    const ids = models.data.map((m) => m.id);
    for (const alias of ['shunter/auto', 'shunter/cheap', 'shunter/best']) {
      assert.ok(ids.includes(alias), `${alias} missing from /v1/models`);
    }

    const resp = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'shunter/cheap',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(resp.status, 200);
    assert.equal(cheapUpstream.requests.length, 1);
    assert.equal(expensiveUpstream.requests.length, 0);
    assert.equal(resp.headers.get('x-shunter-policy'), 'economic');
  } finally {
    await gw.close();
    await cheapUpstream.close();
    await expensiveUpstream.close();
  }
});

test('declaring virtualModels replaces the built-in triple', async () => {
  const gw = await startGateway(makeVmodelConfig('http://127.0.0.1:1', 'http://127.0.0.1:1'));
  try {
    assert.deepEqual(
      gw.gateway.config.virtualModels.map((v) => v.alias),
      ['shunter/auto']
    );
  } finally {
    await gw.close();
  }
});

test('admin config PUT updates settings, merges objects, and rejects bad patches', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shunter-test-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      makeConfig('http://127.0.0.1:1', {
        auth: { adminToken: 'admin-secret' },
        routing: { defaultPolicy: 'pinned', policies: { 'gpt-x': 'best' } }
      }),
      null,
      2
    )
  );
  const gateway = createGateway(JSON.parse(fs.readFileSync(configPath, 'utf8')), { configPath });
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${gateway.server.address().port}`;
  const headers = { 'x-admin-token': 'admin-secret', 'content-type': 'application/json' };
  const put = (body) =>
    fetch(`${url}/admin/config`, { method: 'PUT', headers, body: JSON.stringify(body) });
  try {
    const okResp = await put({
      evaluation: { enabled: true, maxTokens: 200, timeoutMs: 60000 },
      routing: { defaultPolicy: 'economic' }
    });
    assert.equal(okResp.status, 200);
    const okBody = await okResp.json();
    assert.equal(okBody.evaluation.enabled, true);
    assert.equal(okBody.evaluation.maxTokens, 200);
    assert.equal(okBody.routing.defaultPolicy, 'economic');
    // merge, not replace: per-alias policies survive
    assert.equal(okBody.routing.policies['gpt-x'], 'best');
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(onDisk.evaluation.enabled, true);
    assert.equal(onDisk.evaluation.maxTokens, 200);
    assert.equal(onDisk.routing.defaultPolicy, 'economic');
    assert.equal(onDisk.routing.policies['gpt-x'], 'best');
    // hot-applied to the running gateway
    assert.equal(gateway.config.evaluation.enabled, true);

    // invalid values are rejected without touching the file
    const bad = await put({ evaluation: { enabled: 'yes' } });
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).evaluation.enabled, true);

    // unknown top-level keys are rejected
    const unknown = await put({ providers: [] });
    assert.equal(unknown.status, 400);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).providers.length, 1);

    // empty patches are rejected
    const empty = await put({});
    assert.equal(empty.status, 400);
  } finally {
    await gateway.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('admin config API masks tokens and manages providers persistently', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shunter-test-'));
  const configPath = path.join(dir, 'config.json');
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      makeConfig(upstream.url, {
        auth: { adminToken: 'admin-secret', clientKeys: ['client-key'] }
      }),
      null,
      2
    )
  );
  const gateway = createGateway(JSON.parse(fs.readFileSync(configPath, 'utf8')), { configPath });
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  const port = gateway.server.address().port;
  const url = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'x-admin-token': 'admin-secret' };
  try {
    // GET masks tokens
    const cfgResp = await fetch(`${url}/admin/config`, { headers: adminHeaders });
    assert.equal(cfgResp.status, 200);
    const cfg = await cfgResp.json();
    assert.equal(cfg.path, configPath);
    assert.equal(cfg.raw.providers[0].keys[0].token, '***masked***');
    assert.equal(cfg.raw.auth.adminToken, '***masked***');
    assert.ok(cfg.raw.auth.clientKeys.includes('***masked***'));
    assert.ok(Array.isArray(cfg.presets));
    assert.ok(cfg.presets.some((p) => p.name === 'openai'));
    assert.ok(cfg.strategies.some((s) => s.name === 'economic'));

    // POST a new provider (deepseek preset, token via env-style ref kept as-is)
    const addResp = await postJson(
      `${url}/admin/providers`,
      {
        provider: {
          name: 'added',
          preset: 'deepseek',
          keys: [{ token: 'sk-added-123' }],
          models: { 'deepseek-chat': 'deepseek-chat' }
        }
      },
      adminHeaders
    );
    assert.equal(addResp.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(onDisk.providers.length, 2);
    assert.equal(onDisk.providers[1].name, 'added');
    assert.equal(onDisk.providers[1].keys[0].token, 'sk-added-123');
    // hot reload: the new provider is routable immediately
    assert.ok(gateway.router.providers.some((p) => p.name === 'added'));

    // masked token round-trip: edit without touching the token keeps it
    const editResp = await postJson(
      `${url}/admin/providers`,
      {
        provider: {
          name: 'added',
          preset: 'deepseek',
          priority: 2,
          keys: [{ token: '***masked***' }],
          models: { 'deepseek-chat': 'deepseek-chat' }
        }
      },
      adminHeaders
    );
    assert.equal(editResp.status, 200);
    const afterEdit = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(afterEdit.providers[1].keys[0].token, 'sk-added-123');
    assert.equal(afterEdit.providers[1].priority, 2);

    // invalid config is rejected without touching the file
    const badResp = await postJson(
      `${url}/admin/providers`,
      { provider: { name: 'bad', preset: 'no-such-preset', keys: [{ token: 'x' }] } },
      adminHeaders
    );
    assert.equal(badResp.status, 400);
    const afterBad = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(afterBad.providers.length, 2);

    // DELETE removes it and persists
    const delResp = await fetch(`${url}/admin/providers/added`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(delResp.status, 200);
    const afterDelete = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(afterDelete.providers.length, 1);
    assert.ok(!gateway.router.providers.some((p) => p.name === 'added'));

    // admin API rejects a wrong token
    const unauth = await fetch(`${url}/admin/config`, { headers: { 'x-admin-token': 'wrong' } });
    assert.equal(unauth.status, 401);
  } finally {
    await gateway.close();
    await upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('admin API: key-level delete, masked auth, extended settings, virtualModels replace', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shunter-test-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      makeConfig('http://127.0.0.1:1', {
        auth: { adminToken: 'admin-secret', clientKeys: ['c1'] },
        providers: [
          {
            name: 'multi',
            protocol: 'openai',
            baseUrl: 'http://127.0.0.1:1/v1',
            models: { m: 'm' },
            keys: [
              { id: 'k1', token: 't1' },
              { id: 'k2', token: 't2' }
            ]
          }
        ]
      }),
      null,
      2
    )
  );
  const gateway = createGateway(JSON.parse(fs.readFileSync(configPath, 'utf8')), { configPath });
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${gateway.server.address().port}`;
  const headers = { 'x-admin-token': 'admin-secret', 'content-type': 'application/json' };
  const put = (body) => fetch(`${url}/admin/config`, { method: 'PUT', headers, body: JSON.stringify(body) });
  const onDisk = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
  try {
    // key-level delete
    const del = await fetch(`${url}/admin/providers/multi/keys/k2`, { method: 'DELETE', headers });
    assert.equal(del.status, 200);
    assert.deepEqual(onDisk().providers[0].keys.map((k) => k.id), ['k1']);

    // deleting the last key would leave the provider invalid -> rejected
    const delLast = await fetch(`${url}/admin/providers/multi/keys/k1`, { method: 'DELETE', headers });
    assert.equal(delLast.status, 400);
    assert.equal(onDisk().providers[0].keys.length, 1);

    // masked admin token round-trips; clientKeys can be replaced
    const authPut = await put({ auth: { adminToken: '***masked***', clientKeys: ['c2'] } });
    assert.equal(authPut.status, 200);
    assert.equal(onDisk().auth.adminToken, 'admin-secret');
    assert.deepEqual(onDisk().auth.clientKeys, ['c2']);
    assert.equal(gateway.config.auth.clientKeys[0], 'c2');

    // extended hot-applicable settings
    const settingsPut = await put({
      probe: { enabled: false },
      failover: { maxAttempts: 2 },
      sessionAffinity: { enabled: false }
    });
    assert.equal(settingsPut.status, 200);
    assert.equal(gateway.config.probe.enabled, false);
    assert.equal(gateway.config.failover.maxAttempts, 2);
    assert.equal(gateway.config.sessionAffinity.enabled, false);
    assert.equal(onDisk().failover.maxAttempts, 2);

    // virtualModels is a full-map replace (supports add/remove)
    const vPut = await put({ virtualModels: { 'custom/one': { policy: 'best' } } });
    assert.equal(vPut.status, 200);
    assert.deepEqual(gateway.config.virtualModels.map((v) => v.alias), ['custom/one']);
    assert.equal(onDisk().virtualModels['custom/one'].policy, 'best');
  } finally {
    await gateway.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('authStyle none sends no credentials, {model} URL placeholder is filled', async () => {
  const upstream = await startMockUpstream((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(openaiCompletion(record.body)));
  });
  const gw = await startGateway(
    makeConfig('http://127.0.0.1:1', {
      providers: [
        {
          name: 'local',
          protocol: 'openai',
          baseUrl: `${upstream.url}/models/{model}`,
          authStyle: 'none',
          models: { m: 'my-model' },
          keys: [{ id: 'k', token: 'unused' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, {
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(resp.status, 200);
    assert.equal(upstream.requests[0].url, `/models/my-model/chat/completions`);
    assert.equal(upstream.requests[0].headers.authorization, undefined);
    assert.equal(upstream.requests[0].headers['x-api-key'], undefined);
  } finally {
    await gw.close();
    await upstream.close();
  }
});
