import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockUpstream, startGateway, postJson, openaiCompletion, makeConfig } from './helpers.js';

function mockOpenAI(handler) {
  return startMockUpstream((record, res) => handler(record, res));
}

function openaiProvider(upstreamUrl) {
  return [
    {
      name: 'mock',
      protocol: 'openai',
      baseUrl: `${upstreamUrl}/v1`,
      models: { m: 'm-up' },
      keys: [{ id: 'k1', token: 'tok' }]
    }
  ];
}

test('records input/output tokens for non-streaming OpenAI responses', async () => {
  const upstream = await mockOpenAI((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        openaiCompletion(record.body, {
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }
        })
      )
    );
  });
  const gw = await startGateway(makeConfig(upstream.url, { providers: openaiProvider(upstream.url) }));
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' });
    assert.equal(resp.status, 200);
    await resp.json();

    const usageResp = await fetch(`${gw.url}/admin/usage`);
    const usage = await usageResp.json();
    assert.equal(usage.summary.requests, 1);
    assert.equal(usage.summary.inputTokens, 11);
    assert.equal(usage.summary.outputTokens, 7);
    assert.equal(usage.summary.totalTokens, 18);
    assert.equal(usage.summary.usageMissingRequests, 0);
    assert.equal(usage.buckets.length, 1);
    assert.equal(usage.buckets[0].totalTokens, 18);
    assert.equal(usage.byModel[0].model, 'm');
    assert.equal(usage.byKey[0].key, 'k1');
    assert.equal(usage.byProvider[0].provider, 'mock');
    assert.equal(usage.byRoute[0].route, 'm → mock/m-up');

    const stats = await (await fetch(`${gw.url}/admin/stats`)).json();
    assert.equal(stats.tokens.inputTokens, 11);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('counts usage from OpenAI streams and injects stream_options.include_usage', async () => {
  const upstream = await mockOpenAI((record, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    setTimeout(() => {
      // split the usage line across two writes to exercise SSE buffering
      res.write('data: {"choices":[],"usa');
      setTimeout(() => {
        res.write('ge":{"prompt_tokens":5,"completion_tokens":9,"total_tokens":14}}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }, 10);
    }, 10);
  });
  const gw = await startGateway(makeConfig(upstream.url, { providers: openaiProvider(upstream.url) }));
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm', stream: true });
    assert.equal(resp.status, 200);
    const text = await resp.text();
    assert.ok(text.includes('data: [DONE]'));

    assert.equal(upstream.requests[0].body.stream_options.include_usage, true);

    const usage = await (await fetch(`${gw.url}/admin/usage`)).json();
    assert.equal(usage.summary.inputTokens, 5);
    assert.equal(usage.summary.outputTokens, 9);
    assert.equal(usage.summary.totalTokens, 14);
    assert.equal(gw.gateway.usage.records[0].streamed, true);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('counts usage for Anthropic streaming (message_start + message_delta)', async () => {
  const upstream = await mockOpenAI((record, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1}}}\n\n'
    );
    res.write(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n'
    );
    setTimeout(() => {
      res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":33}}\n\n');
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    }, 10);
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'anthropic-mock',
          protocol: 'anthropic',
          baseUrl: `${upstream.url}/v1`,
          models: { claude: 'claude-up' },
          keys: [{ id: 'a1', token: 'sk-ant' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(
      `${gw.url}/v1/messages`,
      { model: 'claude', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      { 'anthropic-version': '2023-06-01' }
    );
    assert.equal(resp.status, 200);
    await resp.text();

    const usage = await (await fetch(`${gw.url}/admin/usage`)).json();
    assert.equal(usage.summary.inputTokens, 12);
    assert.equal(usage.summary.outputTokens, 33);
    assert.equal(usage.summary.totalTokens, 45);
    assert.equal(usage.byProtocol[0].protocol, 'anthropic');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('records usage for non-streaming Anthropic responses', async () => {
  const upstream = await mockOpenAI((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: record.body?.model,
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 100, output_tokens: 20 }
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
          models: { claude: 'claude-up' },
          keys: [{ id: 'a1', token: 'sk-ant' }]
        }
      ]
    })
  );
  try {
    const resp = await postJson(
      `${gw.url}/v1/messages`,
      { model: 'claude', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
      { 'anthropic-version': '2023-06-01' }
    );
    assert.equal(resp.status, 200);
    await resp.json();

    const usage = await (await fetch(`${gw.url}/admin/usage`)).json();
    assert.equal(usage.summary.inputTokens, 100);
    assert.equal(usage.summary.outputTokens, 20);
    assert.equal(usage.summary.totalTokens, 120);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('marks requests without usage and supports filters and time ranges', async () => {
  let n = 0;
  const upstream = await mockOpenAI((record, res) => {
    n++;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (n === 2) {
      res.end(JSON.stringify(openaiCompletion(record.body)));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: [
        {
          name: 'mock',
          protocol: 'openai',
          baseUrl: `${upstream.url}/v1`,
          models: { a: 'a', b: 'b' },
          keys: [{ id: 'k1', token: 'tok' }]
        }
      ]
    })
  );
  try {
    await (await postJson(`${gw.url}/v1/chat/completions`, { model: 'a' })).json();
    await (await postJson(`${gw.url}/v1/chat/completions`, { model: 'b' })).json();

    const all = await (await fetch(`${gw.url}/admin/usage?from=2000-01-01T00:00:00Z`)).json();
    assert.equal(all.summary.requests, 2);
    assert.equal(all.summary.usageMissingRequests, 1);

    const onlyB = await (await fetch(`${gw.url}/admin/usage?model=b`)).json();
    assert.equal(onlyB.summary.requests, 1);
    assert.equal(onlyB.summary.usageMissingRequests, 0);

    const future = await (await fetch(`${gw.url}/admin/usage?from=2100-01-01T00:00:00Z`)).json();
    assert.equal(future.summary.requests, 0);
    assert.equal(future.buckets.length, 0);

    const badBucket = await (await fetch(`${gw.url}/admin/usage?bucket=year`)).json();
    assert.equal(badBucket.range.bucket, 'hour');
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('persists usage records across restarts', async () => {
  const file = path.join(os.tmpdir(), `shunter-usage-${process.pid}-${Date.now()}.jsonl`);
  const upstream = await mockOpenAI((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        openaiCompletion(record.body, {
          usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }
        })
      )
    );
  });

  const config = () =>
    makeConfig(upstream.url, {
      providers: openaiProvider(upstream.url),
      usage: { enabled: true, file }
    });

  const gw1 = await startGateway(config());
  try {
    await (await postJson(`${gw1.url}/v1/chat/completions`, { model: 'm' })).json();
  } finally {
    await gw1.close();
  }

  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.trim().split('\n').length, 1);

  const gw2 = await startGateway(config());
  try {
    const usage = await (await fetch(`${gw2.url}/admin/usage?from=2000-01-01T00:00:00Z`)).json();
    assert.equal(usage.summary.requests, 1);
    assert.equal(usage.summary.totalTokens, 7);
  } finally {
    await gw2.close();
    await upstream.close();
    fs.rmSync(file, { force: true });
  }
});

test('usage collection can be disabled', async () => {
  const upstream = await mockOpenAI((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        openaiCompletion(record.body, {
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        })
      )
    );
  });
  const gw = await startGateway(
    makeConfig(upstream.url, {
      providers: openaiProvider(upstream.url),
      usage: { enabled: false, file: '' }
    })
  );
  try {
    await (await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' })).json();
    const usage = await (await fetch(`${gw.url}/admin/usage`)).json();
    assert.equal(usage.enabled, false);
    assert.equal(usage.summary.requests, 0);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('records cached input tokens and hit rate for OpenAI responses', async () => {
  const upstream = await mockOpenAI((record, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        openaiCompletion(record.body, {
          usage: {
            prompt_tokens: 100,
            completion_tokens: 10,
            total_tokens: 110,
            prompt_tokens_details: { cached_tokens: 80 }
          }
        })
      )
    );
  });
  const gw = await startGateway(makeConfig(upstream.url, { providers: openaiProvider(upstream.url) }));
  try {
    await (await postJson(`${gw.url}/v1/chat/completions`, { model: 'm' })).json();
    const usage = await (await fetch(`${gw.url}/admin/usage`)).json();
    assert.equal(usage.summary.cachedInputTokens, 80);
    assert.equal(usage.summary.cacheHitRate, 0.8);
    assert.equal(usage.byKey[0].cachedInputTokens, 80);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('reads DeepSeek prompt_cache_hit_tokens from streamed usage', async () => {
  const upstream = await mockOpenAI((record, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    setTimeout(() => {
      res.write(
        'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":5,"total_tokens":55,"prompt_cache_hit_tokens":40}}\n\n'
      );
      res.write('data: [DONE]\n\n');
      res.end();
    }, 10);
  });
  const gw = await startGateway(makeConfig(upstream.url, { providers: openaiProvider(upstream.url) }));
  try {
    const resp = await postJson(`${gw.url}/v1/chat/completions`, { model: 'm', stream: true });
    await resp.text();
    const usage = await (await fetch(`${gw.url}/admin/usage`)).json();
    assert.equal(usage.summary.cachedInputTokens, 40);
    assert.equal(usage.summary.cacheHitRate, 0.8);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('records Anthropic cache_read_input_tokens (non-stream and stream)', async () => {
  const upstream = await mockOpenAI((record, res) => {
    if (record.body?.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":1,"cache_read_input_tokens":70}}}\n\n'
      );
      setTimeout(() => {
        res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n');
        res.end();
      }, 10);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_1',
        type: 'message',
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 60, cache_creation_input_tokens: 40 }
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
          models: { claude: 'claude-up' },
          keys: [{ id: 'a1', token: 'sk-ant' }]
        }
      ]
    })
  );
  try {
    await (
      await postJson(`${gw.url}/v1/messages`, { model: 'claude', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })
    ).json();
    const nonStream = await (await fetch(`${gw.url}/admin/usage`)).json();
    assert.equal(nonStream.summary.cachedInputTokens, 60);
    assert.equal(nonStream.summary.cacheHitRate, 0.6);

    const resp = await postJson(`${gw.url}/v1/messages`, {
      model: 'claude',
      max_tokens: 16,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }]
    });
    await resp.text();
    const both = await (await fetch(`${gw.url}/admin/usage`)).json();
    assert.equal(both.summary.cachedInputTokens, 130);
    assert.equal(both.summary.inputTokens, 200);
    assert.equal(both.summary.cacheHitRate, 0.65);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test('legacy JSONL records without cached field default to zero', async () => {
  const file = path.join(os.tmpdir(), `shunter-legacy-${process.pid}-${Date.now()}.jsonl`);
  fs.writeFileSync(
    file,
    JSON.stringify({ ts: Date.now(), protocol: 'openai', model: 'm', provider: 'mock', key: 'k1', streamed: false, input: 10, output: 2, total: 12, known: true }) + '\n'
  );
  const upstream = await mockOpenAI(okHandlerUnused);
  const gw = await startGateway(
    makeConfig(upstream.url, { providers: openaiProvider(upstream.url), usage: { enabled: true, file } })
  );
  try {
    const usage = await (await fetch(`${gw.url}/admin/usage?from=2000-01-01T00:00:00Z`)).json();
    assert.equal(usage.summary.requests, 1);
    assert.equal(usage.summary.cachedInputTokens, 0);
    assert.equal(usage.summary.cacheHitRate, 0);
  } finally {
    await gw.close();
    await upstream.close();
    fs.rmSync(file, { force: true });
  }
});

function okHandlerUnused(record, res) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(openaiCompletion(record.body)));
}
