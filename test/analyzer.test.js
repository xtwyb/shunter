import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyzer.js';

test('classify plain conversation as chat', () => {
  const profile = analyze({ messages: [{ role: 'user', content: 'hello there' }] }, 'openai');
  assert.equal(profile.weights.chat, 1);
  assert.equal(profile.weights.code, 0);
  assert.deepEqual(profile.signals, []);
});

test('detect code, math and reasoning signals', () => {
  const profile = analyze(
    {
      messages: [
        { role: 'user', content: '```js\nfunction f() { return 1; }\n```\nSolve 2+2*3 and explain step-by-step why operator precedence matters, prove that it holds.' }
      ]
    },
    'openai'
  );
  assert.equal(profile.weights.code, 1);
  assert.equal(profile.weights.math, 1);
  assert.equal(profile.weights.reasoning, 1);
  assert.ok(profile.signals.includes('code'));
  assert.ok(profile.signals.includes('math'));
  assert.ok(profile.signals.includes('reasoning'));
  // mixed signals still keep a chat baseline
  assert.equal(profile.weights.chat, 0.25);
});

test('detect vision from multimodal openai content blocks', () => {
  const profile = analyze(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url' }] }] },
    'openai'
  );
  assert.equal(profile.weights.vision, 1);
  assert.ok(profile.signals.includes('vision'));
});

test('detect vision from anthropic image blocks and system text', () => {
  const profile = analyze(
    {
      system: [{ type: 'text', text: 'you analyze pictures' }],
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64' } }] }]
    },
    'anthropic'
  );
  assert.equal(profile.weights.vision, 1);
  assert.ok(profile.signals.includes('vision'));
});

test('flag long-form context past the threshold', () => {
  const long = 'a'.repeat(24_000);
  const profile = analyze({ messages: [{ role: 'user', content: long }] }, 'openai');
  assert.equal(profile.weights.longform, 1);
  assert.ok(profile.signals.includes('longform'));
  assert.ok(profile.textChars >= 24_000);
});

test('notices tool-call requests', () => {
  const profile = analyze(
    { messages: [{ role: 'user', content: 'book a flight' }], tools: [{ type: 'function', name: 'book' }] },
    'openai'
  );
  assert.ok(profile.signals.includes('tools'));
});

test('handles non-array / malformed bodies without throwing', () => {
  const profile = analyze(null, 'openai');
  assert.deepEqual(profile.weights, { code: 0, math: 0, reasoning: 0, longform: 0, chat: 1, vision: 0 });
  analyze({}, 'anthropic');
  analyze({ messages: 'plain string prompt' }, 'openai');
  analyze({ messages: [{ content: 42 }] }, 'openai');
});
