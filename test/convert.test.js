import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import {
  anthropicRequestToOpenAI,
  openaiRequestToAnthropic,
  openaiResponseToAnthropic,
  anthropicResponseToOpenAI,
  OpenAiToAnthropicStream,
  AnthropicToOpenAiStream,
  convertErrorResponseBuffer
} from '../src/convert.js';

function collectStream(converter, chunks) {
  return new Promise((resolve, reject) => {
    const parts = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        parts.push(chunk.toString('utf8'));
        cb();
      }
    });
    sink.on('finish', () => resolve(parts.join('')));
    sink.on('error', reject);
    for (const chunk of chunks) converter.write(chunk);
    converter.end();
    converter.pipe(sink);
  });
}

function parseSse(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
    if (!dataLine) continue;
    const payload = dataLine.slice(5).trim();
    if (payload === '[DONE]') {
      events.push({ done: true });
      continue;
    }
    events.push(JSON.parse(payload));
  }
  return events;
}

test('anthropic request converts to openai (system, tools, tool_use, tool_result)', () => {
  const out = anthropicRequestToOpenAI(
    {
      model: 'qwen4-max',
      max_tokens: 1024,
      temperature: 0.5,
      system: 'be helpful',
      stop_sequences: ['\n\n'],
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'calling' }, { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'bj' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'sunny' }, { type: 'text', text: 'and tomorrow?' }] }
      ],
      tools: [{ name: 'get_weather', description: 'w', input_schema: { type: 'object' } }],
      tool_choice: { type: 'tool', name: 'get_weather' }
    },
    { upstreamModel: 'qwen3.8-flash' }
  );

  assert.equal(out.model, 'qwen3.8-flash');
  assert.equal(out.max_tokens, 1024);
  assert.equal(out.temperature, 0.5);
  assert.deepEqual(out.stop, ['\n\n']);
  assert.equal(out.messages[0].role, 'system');
  assert.equal(out.messages[0].content, 'be helpful');
  assert.deepEqual(out.messages[1], { role: 'user', content: 'hi' });
  const assistant = out.messages[2];
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.content, 'calling');
  assert.equal(assistant.tool_calls[0].id, 'toolu_1');
  assert.equal(assistant.tool_calls[0].function.name, 'get_weather');
  assert.equal(assistant.tool_calls[0].function.arguments, JSON.stringify({ city: 'bj' }));
  assert.deepEqual(out.messages[3], { role: 'tool', tool_call_id: 'toolu_1', content: 'sunny' });
  assert.deepEqual(out.messages[4], { role: 'user', content: 'and tomorrow?' });
  assert.equal(out.tools[0].function.name, 'get_weather');
  assert.deepEqual(out.tool_choice, { type: 'function', function: { name: 'get_weather' } });
});

test('anthropic thinking converts to openai chat_template_kwargs, tool_choice any -> required', () => {
  const out = anthropicRequestToOpenAI(
    {
      model: 'm',
      max_tokens: 100,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      tool_choice: { type: 'any' },
      messages: [{ role: 'user', content: 'x' }],
      stream: true
    },
    { upstreamModel: 'm-up' }
  );
  assert.deepEqual(out.chat_template_kwargs, { thinking: { budget: 2048 } });
  assert.equal(out.tool_choice, 'required');
  assert.equal(out.stream, true);
  assert.deepEqual(out.stream_options, { include_usage: true });
});

test('openai request converts to anthropic (system merge, tool_calls, tool results, defaults)', () => {
  const out = openaiRequestToAnthropic(
    {
      model: 'qwen4-max',
      messages: [
        { role: 'system', content: 'one' },
        { role: 'developer', content: 'two' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' }
      ],
      tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }],
      tool_choice: 'required',
      stop: ['END'],
      stream: true
    },
    { upstreamModel: 'm-up' }
  );

  assert.equal(out.model, 'm-up');
  assert.equal(out.system, 'one\n\ntwo');
  assert.equal(out.max_tokens, 4096);
  assert.deepEqual(out.stop_sequences, ['END']);
  assert.equal(out.messages[0].content, 'hi');
  const assistant = out.messages[1];
  assert.equal(assistant.content[0].type, 'tool_use');
  assert.equal(assistant.content[0].id, 'call_1');
  assert.deepEqual(assistant.content[0].input, { a: 1 });
  const toolResult = out.messages[2];
  assert.equal(toolResult.role, 'user');
  assert.equal(toolResult.content[0].type, 'tool_result');
  assert.equal(toolResult.content[0].tool_use_id, 'call_1');
  assert.equal(out.tools[0].name, 'f');
  assert.deepEqual(out.tool_choice, { type: 'any' });
});

test('openai response converts to anthropic message with tool_use blocks', () => {
  const out = openaiResponseToAnthropic(
    {
      id: 'chatcmpl-abc',
      model: 'up-model',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: 'let me check',
            reasoning_content: 'hmm',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"x":2}' } }]
          }
        }
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 3 } }
    },
    { clientModel: 'qwen4-max' }
  );

  assert.equal(out.type, 'message');
  assert.equal(out.model, 'qwen4-max');
  assert.equal(out.stop_reason, 'tool_use');
  assert.deepEqual(
    out.content.map((b) => b.type),
    ['thinking', 'text', 'tool_use']
  );
  assert.equal(out.content[1].text, 'let me check');
  assert.deepEqual(out.content[2].input, { x: 2 });
  assert.equal(out.usage.input_tokens, 10);
  assert.equal(out.usage.output_tokens, 5);
  assert.equal(out.usage.cache_creation_input_tokens, 3);
});

test('anthropic response converts to openai chat completion', () => {
  const out = anthropicResponseToOpenAI(
    {
      id: 'msg_abc',
      model: 'up-model',
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: 'deep' },
        { type: 'text', text: 'hello' },
        { type: 'tool_use', id: 'toolu_9', name: 'f', input: { y: 1 } }
      ],
      usage: { input_tokens: 7, output_tokens: 4 }
    },
    { clientModel: 'glm-5.4' }
  );

  assert.equal(out.object, 'chat.completion');
  assert.equal(out.model, 'glm-5.4');
  const message = out.choices[0].message;
  assert.equal(message.content, 'hello');
  assert.equal(message.reasoning_content, 'deep');
  assert.equal(message.tool_calls[0].id, 'toolu_9');
  assert.equal(message.tool_calls[0].function.arguments, '{"y":1}');
  assert.equal(out.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(out.usage, { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 });
});

test('openai SSE stream converts to anthropic event stream', async () => {
  const chunk = (delta, finish = null, extra = {}) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'up', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
  const input = [
    chunk({ role: 'assistant', content: '' }),
    chunk({ content: 'Hel' }),
    chunk({ content: 'lo' }),
    chunk({ reasoning_content: 'think' }),
    chunk({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'f', arguments: '{"' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'x":1}' } }] }),
    chunk({}, 'tool_calls'),
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 12, completion_tokens: 8 } })}\n\n`,
    'data: [DONE]\n\n'
  ];

  const text = await collectStream(new OpenAiToAnthropicStream({ clientModel: 'qwen4-max' }), input);
  const events = parseSse(text);

  const start = events.find((e) => e.type === 'message_start');
  assert.ok(start, 'message_start present');
  assert.equal(start.message.role, 'assistant');
  assert.equal(start.message.model, 'qwen4-max');

  const deltas = events.filter((e) => e.type === 'content_block_delta');
  assert.equal(deltas.filter((d) => d.delta.type === 'text_delta').length, 2);
  assert.equal(deltas.find((d) => d.delta.type === 'thinking_delta').delta.thinking, 'think');

  const toolStart = events.find((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use');
  assert.equal(toolStart.content_block.id, 'c1');
  assert.equal(toolStart.content_block.name, 'f');
  const jsonDeltas = deltas.filter((d) => d.delta.type === 'input_json_delta');
  assert.equal(jsonDeltas.map((d) => d.delta.partial_json).join(''), '{"x":1}');

  const stop = events.find((e) => e.type === 'message_delta');
  assert.equal(stop.delta.stop_reason, 'tool_use');
  assert.equal(stop.usage.input_tokens, 12);
  assert.equal(stop.usage.output_tokens, 8);
  // [DONE] and stream flush both trigger finalisation — end events must fire exactly once.
  assert.equal(events.filter((e) => e.type === 'message_delta').length, 1);
  assert.equal(events.filter((e) => e.type === 'message_stop').length, 1);
});

test('anthropic SSE stream converts to openai chunk stream', async () => {
  const event = (type, payload) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
  const input = [
    event('message_start', { message: { id: 'msg_1', usage: { input_tokens: 9 } } }),
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hi' } }),
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '!' } }),
    event('content_block_stop', { index: 0 }),
    event('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_2', name: 'f' } }),
    event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"k":' } }),
    event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '1}' } }),
    event('content_block_stop', { index: 1 }),
    event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 9, output_tokens: 6 } }),
    event('message_stop', {})
  ];

  const text = await collectStream(new AnthropicToOpenAiStream({ clientModel: 'deepseek-v4-pro' }), input);
  const events = parseSse(text);

  const roleChunk = events.find((e) => e.choices?.[0]?.delta?.role === 'assistant');
  assert.ok(roleChunk, 'role chunk present');
  const contentChunks = events.filter((e) => e.choices?.[0]?.delta?.content);
  assert.equal(contentChunks.map((c) => c.choices[0].delta.content).join(''), 'Hi!');

  const toolChunk = events.find((e) => e.choices?.[0]?.delta?.tool_calls);
  assert.equal(toolChunk.choices[0].delta.tool_calls[0].function.name, 'f');
  assert.equal(toolChunk.choices[0].delta.tool_calls[0].function.arguments, '{"k":1}');

  const finishChunk = events.find((e) => e.choices?.[0]?.finish_reason);
  assert.equal(finishChunk.choices[0].finish_reason, 'tool_calls');

  const usageChunk = events.find((e) => e.usage && (!e.choices || e.choices.length === 0));
  assert.equal(usageChunk.usage.prompt_tokens, 9);
  assert.equal(usageChunk.usage.completion_tokens, 6);
  assert.equal(events[events.length - 1].done, true);
});

test('error bodies convert between protocol families', () => {
  const openaiErr = Buffer.from(JSON.stringify({ error: { message: 'quota gone', type: 'invalid_request_error', code: 'x' } }));
  const toAnthropic = JSON.parse(convertErrorResponseBuffer(openaiErr, 'openai', 'anthropic').toString('utf8'));
  assert.equal(toAnthropic.type, 'invalid_request_error');
  assert.equal(toAnthropic.message, 'quota gone');

  const anthropicErr = Buffer.from(JSON.stringify({ type: 'overloaded_error', message: 'busy' }));
  const toOpenai = JSON.parse(convertErrorResponseBuffer(anthropicErr, 'anthropic', 'openai').toString('utf8'));
  assert.equal(toOpenai.error.type, 'server_error');
  assert.equal(toOpenai.error.message, 'busy');

  const notJson = Buffer.from('<html>oops</html>');
  assert.equal(convertErrorResponseBuffer(notJson, 'openai', 'anthropic'), notJson);
});
