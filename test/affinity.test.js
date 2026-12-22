import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockUpstream, startGateway, postJson, openaiCompletion, makeConfig } from './helpers.js';

function okHandler(record, res) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(openaiCompletion(record.body)));
}

function threeKeys(upstreamUrl) {
  return [
    {
      name: 'mock',
      protocol: 'openai',
      baseUrl: `${upstreamUrl}/v1`,
      models: { m: 'm-up' },
      keys: [
        { id: 'k1', token: 't1' },
        { id: 'k2', token: 't2' },
        { id: 'k3', token: 't3' }
      ]
    }
  ];
}

function turn(first, extra = []) {
  return { model: 'm', messages: [{ role: 'user', content: first }, ...extra] };
}

async function keyOf(gw, body, headers = {}) {
  const resp = await postJson(`${gw.url}/v1/chat/completions`, body, headers);
  assert.equal(resp.status, 200);
  await resp.json();
  return resp.headers.get('x-shunter-key');
}

test('keeps a running conversation on the same key while other conversations rotate', async () => {
  const upstream = await startMockUpstream(okHandler);
  const gw = await startGateway(makeConfig(upstream.url, { providers: threeKeys(upstream.url) }));
  try {
    const a1 = await keyOf(gw, turn('conversation-A'));
    const a2 = await keyOf(gw, turn('conversation-A', [
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'follow up' }
    ]));
    const a3 = await keyOf(gw, turn('conversation-A', [
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'follow up' },
      { role: 'assistant', content: 'reply2' },
      { role: 'user', content: 'more' }
    ]));
    assert.equal(a1, a2);
    assert.equal(a2, a3);

    const b = await keyOf(gw, turn('conversation-B'));
    const c = await keyOf(gw, turn('conversation-C'));
    assert.notEqual(b, c);
    assert.notEqual(b, a1);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('never switches provider or model for an active session when the pinned key fails', async () => {
  let aCalls = 0;
  const upstream = await startMockUpstream((record, res) => {
    const token = (record.headers.authorization || '').replace(/^Bearer /, '');
    if (token === 'ta') {
      aCalls++;
      if (aCalls > 1) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom' } }));
        return;
      }
    }
    okHandler(record, res);
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'provA',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          priority: 1,
          models: { m: 'model-A' },
          keys: [{ id: 'a1', token: 'ta' }]
        },
        {
          name: 'provB',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          priority: 2,
          models: { m: 'model-B' },
          keys: [{ id: 'b1', token: 'tb' }]
        }
      ]
    })
  );
  try {
    const first = await postJson(`${gw.url}/v1/chat/completions`, turn('session-S'));
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-shunter-provider'), 'provA');
    await first.json();

    const second = await postJson(`${gw.url}/v1/chat/completions`, turn('session-S', [
      { role: 'assistant', content: 'x' },
      { role: 'user', content: 'y' }
    ]));
    assert.equal(second.status, 500);
    assert.equal(second.headers.get('x-shunter-failover'), 'exhausted');
    await second.json();
    const bRequests = upstream.requests.filter((r) => (r.headers.authorization || '').includes('tb'));
    assert.equal(bRequests.length, 0, 'active session must not fall back to another provider/model');

    const fresh = await postJson(`${gw.url}/v1/chat/completions`, turn('session-T'));
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers.get('x-shunter-provider'), 'provB');
    await fresh.json();
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('explicit x-shunter-session header pins unrelated bodies together', async () => {
  const upstream = await startMockUpstream(okHandler);
  const gw = await startGateway(makeConfig(upstream.url, { providers: threeKeys(upstream.url) }));
  try {
    const k1 = await keyOf(gw, turn('body-one'), { 'x-shunter-session': 'agent-42' });
    const k2 = await keyOf(gw, turn('totally-different'), { 'x-shunter-session': 'agent-42' });
    assert.equal(k1, k2);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('affinity expires after the idle TTL', async () => {
  const upstream = await startMockUpstream(okHandler);
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: threeKeys(upstream.url),
      sessionAffinity: { enabled: true, ttlMs: 60, maxSessions: 100 }
    })
  );
  try {
    const k1 = await keyOf(gw, turn('conversation-A'));
    await new Promise((resolve) => setTimeout(resolve, 90));
    const k2 = await keyOf(gw, turn('conversation-A'));
    assert.notEqual(k1, k2);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('affinity can be disabled to restore per-request rotation', async () => {
  const upstream = await startMockUpstream(okHandler);
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: threeKeys(upstream.url),
      sessionAffinity: { enabled: false }
    })
  );
  try {
    const k1 = await keyOf(gw, turn('conversation-A'));
    const k2 = await keyOf(gw, turn('conversation-A'));
    assert.notEqual(k1, k2);
  } finally {
    await gw.close();
    await upstream.close();
  }
});
