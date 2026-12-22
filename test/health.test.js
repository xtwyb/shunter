import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockUpstream, startGateway, postJson, openaiCompletion, makeConfig } from './helpers.js';

function threeSeatProvider(upstreamUrl) {
  return [
    {
      name: 'mock',
      protocol: 'openai',
      baseUrl: `${upstreamUrl}/v1`,
      models: { m: 'm-up' },
      keys: [
        { id: 'deadA', token: 't-deadA', priority: 1 },
        { id: 'deadB', token: 't-deadB', priority: 1 },
        { id: 'live', token: 't-live', priority: 2 }
      ]
    }
  ];
}

function handler(record, res) {
  const token = (record.headers.authorization || '').replace(/^Bearer /, '');
  if (token !== 't-live') {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'AccessDenied.Unpurchased' } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(openaiCompletion(record.body)));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('failure triggers a full probe and the next request lands on a live seat', async () => {
  const upstream = await startMockUpstream(handler);
  const gw = await startGateway(
    makeConfig(upstream.url, { providers: threeSeatProvider(upstream.url), probe: { enabled: true, intervalMs: 600000, minIntervalMs: 0, startupSweep: false }, failover: { maxAttempts: 2 } })
  );
  try {
    const first = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm', messages: [{ role: 'user', content: 's1' }] });
    assert.equal(first.status, 403);
    await first.json();
    await sleep(400);

    const stats = await (await fetch(`${gw.url}/admin/stats`)).json();
    const good = stats.keys.find((k) => k.id === 'live');
    const bad = stats.keys.find((k) => k.id === 'deadA');
    assert.equal(good.probe.live, true);
    assert.equal(bad.probe.live, false);
    assert.equal(good.state, 'active');
    assert.equal(bad.state, 'cooldown');

    const second = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm', messages: [{ role: 'user', content: 's2' }] });
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('x-shunter-key'), 'live');
    await second.json();
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('periodic background probe keeps seat health fresh without any request failure', async () => {
  const upstream = await startMockUpstream(handler);
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: threeSeatProvider(upstream.url),
      probe: { enabled: true, intervalMs: 100, minIntervalMs: 0, models: { openai: 'm' } }
    })
  );
  try {
    await sleep(400);
    const stats = await (await fetch(`${gw.url}/admin/stats`)).json();
    assert.equal(stats.keys.find((k) => k.id === 'live').probe.live, true);
    assert.equal(stats.keys.find((k) => k.id === 'deadA').probe.live, false);

    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm', messages: [{ role: 'user', content: 's3' }] });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('x-shunter-key'), 'live');
    await resp.json();
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('probing can be disabled', async () => {
  const upstream = await startMockUpstream(handler);
  const gw = await startGateway(
    makeConfig(upstream.url, { providers: threeSeatProvider(upstream.url), probe: { enabled: false, startupSweep: false }, failover: { maxAttempts: 2 } })
  );
  try {
    const first = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm', messages: [{ role: 'user', content: 's4' }] });
    assert.equal(first.status, 403);
    await first.json();
    await sleep(200);
    const stats = await (await fetch(`${gw.url}/admin/stats`)).json();
    assert.equal(stats.keys.find((k) => k.id === 'live').probe, null);
  } finally {
    await gw.close();
    await upstream.close();
  }
});
