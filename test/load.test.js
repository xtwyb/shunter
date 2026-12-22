import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/router.js';
import { normalizeConfig } from '../src/config.js';

function routerWithThreeKeys() {
  const config = normalizeConfig({
    providers: [
      {
        name: 'mock',
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:1/v1',
        models: { m: 'm-up' },
        keys: [
          { id: 'k1', token: 't1' },
          { id: 'k2', token: 't2' },
          { id: 'k3', token: 't3' }
        ]
      }
    ]
  });
  return new Router(config);
}

test('new sessions prefer the seat with fewest in-flight requests', () => {
  const router = routerWithThreeKeys();
  const candidates = router.resolve('openai', 'm').candidates;
  const byId = Object.fromEntries(router.keys.map((k) => [k.id, k]));
  byId.k1.inFlight = 2;
  byId.k2.inFlight = 0;
  byId.k3.inFlight = 1;
  assert.equal(router.select(candidates, new Set()).key.id, 'k2');
});

test('with equal concurrency, new sessions prefer the seat with fewer recent requests', () => {
  const router = routerWithThreeKeys();
  const candidates = router.resolve('openai', 'm').candidates;
  const byId = Object.fromEntries(router.keys.map((k) => [k.id, k]));
  const now = router.now();
  for (const [id, count] of [['k1', 5], ['k2', 1], ['k3', 3]]) {
    byId[id].winStart = now;
    byId[id].winCount = count;
  }
  assert.equal(router.select(candidates, new Set()).key.id, 'k2');
});

test('an expired load window no longer penalizes a seat', () => {
  const router = routerWithThreeKeys();
  const candidates = router.resolve('openai', 'm').candidates;
  const byId = Object.fromEntries(router.keys.map((k) => [k.id, k]));
  byId.k1.winStart = router.now() - 120_000;
  byId.k1.winCount = 99;
  byId.k2.winStart = router.now();
  byId.k2.winCount = 1;
  assert.equal(router.select(candidates, new Set()).key.id, 'k1');
});

test('noteAttempt and releaseAttempt track concurrency', () => {
  const router = routerWithThreeKeys();
  const candidate = router.resolve('openai', 'm').candidates[0];
  router.noteAttempt(candidate);
  router.noteAttempt(candidate);
  assert.equal(candidate.key.inFlight, 2);
  router.releaseAttempt(candidate);
  assert.equal(candidate.key.inFlight, 1);
  router.releaseAttempt(candidate);
  router.releaseAttempt(candidate);
  assert.equal(candidate.key.inFlight, 0);
});
