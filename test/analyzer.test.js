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

test('detect code asks written in prose', () => {
  const prompts = [
    'write a python quicksort',
    'implement a binary search in Rust',
    'fix this bug: TypeError cannot read property of undefined',
    'refactor the auth module',
    '帮我用 Python 写一个快速排序',
    '写一个链表反转的代码'
  ];
  for (const content of prompts) {
    const profile = analyze({ messages: [{ role: 'user', content }] }, 'openai');
    assert.equal(profile.weights.code, 1, `expected code signal for: ${content}`);
    assert.ok(profile.signals.includes('code'));
  }
});

test('detect CS vocabulary without an explicit ask', () => {
  const profile = analyze(
    { messages: [{ role: 'user', content: 'explain the difference between a linked list and a binary tree' }] },
    'openai'
  );
  assert.equal(profile.weights.code, 1);
});

test('leave ordinary prose as chat', () => {
  const prompts = [
    'write a short poem about autumn',
    'tell me a story about a trip to japan',
    'what is the weather like today?',
    '给我讲讲今天的新闻'
  ];
  for (const content of prompts) {
    const profile = analyze({ messages: [{ role: 'user', content }] }, 'openai');
    assert.equal(profile.weights.code, 0, `did not expect code signal for: ${content}`);
    assert.equal(profile.weights.chat, 1);
  }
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

test('reports complexity, confidence and a token estimate', () => {
  const chat = analyze({ messages: [{ role: 'user', content: 'hello there' }] }, 'openai');
  assert.equal(chat.confidence, 0.3);
  assert.ok(chat.complexity < 0.1, `plain chat should be low complexity, got ${chat.complexity}`);
  assert.equal(chat.estInputTokens, Math.ceil(chat.textChars / 4));

  const hard = analyze(
    {
      messages: [
        {
          role: 'user',
          content:
            '```js\nfunction f() { return 1; }\n```\nSolve 2+2*3 and explain step-by-step why operator precedence matters, prove that it holds and analyze the trade-offs.'
        }
      ]
    },
    'openai'
  );
  assert.ok(hard.complexity > 0.4, `hard task should be high complexity, got ${hard.complexity}`);
  assert.ok(hard.confidence > 0.9, `many signals should be high confidence, got ${hard.confidence}`);
  assert.equal(hard.estInputTokens, Math.ceil(hard.textChars / 4));
});

test('handles non-array / malformed bodies without throwing', () => {
  const profile = analyze(null, 'openai');
  assert.deepEqual(profile.weights, { code: 0, math: 0, reasoning: 0, longform: 0, chat: 1, vision: 0 });
  analyze({}, 'anthropic');
  analyze({ messages: 'plain string prompt' }, 'openai');
  analyze({ messages: [{ content: 42 }] }, 'openai');
});
