import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS, AUTH_STYLES, presetNames, getPreset } from '../src/data/providers.js';
import { normalizeConfig } from '../src/config.js';

const CATEGORIES = new Set(['global', 'china', 'cloud', 'local']);
const PROTOCOLS = new Set(['openai', 'anthropic']);

test('registry covers 40+ providers', () => {
  const names = presetNames();
  assert.ok(names.length >= 40, `expected >=40 presets, got ${names.length}`);
});

test('every preset is structurally valid', () => {
  for (const [name, preset] of Object.entries(PRESETS)) {
    assert.ok(CATEGORIES.has(preset.category), `${name}: bad category "${preset.category}"`);
    assert.ok(PROTOCOLS.has(preset.protocol), `${name}: bad protocol "${preset.protocol}"`);
    assert.match(preset.baseUrl, /^https?:\/\//, `${name}: baseUrl must be absolute`);
    assert.ok(!preset.baseUrl.includes(' '), `${name}: baseUrl must not contain spaces`);
    assert.equal(typeof preset.models, 'object', `${name}: models must be an object`);
    assert.ok(Object.keys(preset.models).length >= 1, `${name}: models must not be empty`);
    assert.ok('*' in preset.models, `${name}: models must define a "*" fallback`);
    for (const [alias, upstream] of Object.entries(preset.models)) {
      assert.equal(typeof upstream, 'string', `${name}.models["${alias}"] must map to a string`);
    }
    if (preset.authStyle !== undefined) {
      assert.ok(preset.authStyle in AUTH_STYLES, `${name}: unknown authStyle "${preset.authStyle}"`);
    }
  }
});

test('getPreset returns live entries and null for unknowns', () => {
  assert.equal(getPreset('openai'), PRESETS.openai);
  assert.equal(getPreset('no-such-preset'), null);
});

test('provider configs inherit preset defaults via normalizeConfig', () => {
  const config = normalizeConfig({
    providers: [
      { name: 'my-openai', preset: 'openai', keys: [{ id: 'k', token: 't' }] }
    ]
  });
  const provider = config.providers[0];
  assert.equal(provider.baseUrl, PRESETS.openai.baseUrl);
  assert.equal(provider.protocol, 'openai');
  assert.equal(provider.models['gpt-4o'], 'gpt-4o');
  assert.equal(provider.preset, 'openai');
  assert.equal(provider.category, 'global');
});

test('per-provider fields override the preset', () => {
  const config = normalizeConfig({
    providers: [
      {
        name: 'custom',
        preset: 'openai',
        baseUrl: 'http://localhost:9999/v1',
        models: { 'only-this': 'only-this' },
        keys: [{ id: 'k', token: 't' }]
      }
    ]
  });
  const provider = config.providers[0];
  assert.equal(provider.baseUrl, 'http://localhost:9999/v1');
  assert.equal(provider.models['gpt-4o'], undefined);
  assert.equal(provider.models['only-this'], 'only-this');
});

test('unknown presets are rejected', () => {
  assert.throws(
    () => normalizeConfig({ providers: [{ name: 'x', preset: 'nope', keys: [{ token: 't' }] }] }),
    /unknown preset/
  );
});

test('auth styles map to the documented header conventions', () => {
  assert.equal(AUTH_STYLES.bearer, null);
  assert.deepEqual(AUTH_STYLES['x-api-key'], { header: 'x-api-key', prefix: '' });
  assert.deepEqual(AUTH_STYLES['api-key'], { header: 'api-key', prefix: '' });
  assert.deepEqual(AUTH_STYLES['x-goog-api-key'], { header: 'x-goog-api-key', prefix: '' });
  assert.equal(AUTH_STYLES.none.header, null);
});
