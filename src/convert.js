import { Transform } from 'node:stream';
import { randomId } from './util.js';

// 双向协议转换层：OpenAI <-> Anthropic。
// 网关按"入站协议"服务客户端，按候选 key 的"原生协议"访问上游；
// 两者不一致时，请求/响应/流式事件在这里互译。

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function textOfBlocks(blocks) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  let text = '';
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text;
}

function stringifyBlocks(blocks) {
  const text = textOfBlocks(blocks);
  return text.length > 0 ? text : null;
}

function parseJsonArgs(args) {
  if (args == null || typeof args === 'object') return args || {};
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function toolCallId(block) {
  return (typeof block.id === 'string' && block.id) || (typeof block.tool_use_id === 'string' && block.tool_use_id) || `toolu_${randomId()}`;
}

function toolResultId(block) {
  return (typeof block.tool_use_id === 'string' && block.tool_use_id) || (typeof block.id === 'string' && block.id) || `toolu_${randomId()}`;
}

// ---------------------------------------------------------------------------
// 请求转换：Anthropic -> OpenAI
// ---------------------------------------------------------------------------

export function anthropicRequestToOpenAI(body, opts = {}) {
  const messages = [];
  let system = '';

  if (typeof body.system === 'string' && body.system.length > 0) {
    system = body.system;
  } else if (Array.isArray(body.system)) {
    system = textOfBlocks(body.system);
  }
  if (body.messages) {
    for (const message of body.messages) {
      const role = message.role === 'assistant' ? 'assistant' : 'user';
      if (!Array.isArray(message.content)) {
        messages.push({ role, content: typeof message.content === 'string' ? message.content : '' });
        continue;
      }
      const toolResults = [];
      const fragments = [];
      for (const block of message.content) {
        if (!block) continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
          fragments.push({ type: 'text', text: block.text });
        } else if (block.type === 'thinking') {
          // OpenAI 协议没有 thinking 消息块，丢弃历史思考内容
        } else if (block.type === 'tool_result') {
          const content = stringifyBlocks(block.content);
          toolResults.push({
            role: 'tool',
            tool_call_id: toolResultId(block),
            content: content == null ? '' : content
          });
        }
      }
      if (role === 'assistant') {
        const toolUses = [];
        const textParts = [];
        for (const block of message.content) {
          if (!block) continue;
          if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
            textParts.push(block.text);
          } else if (block.type === 'tool_use') {
            toolUses.push({
              id: toolCallId(block),
              type: 'function',
              function: { name: block.name, arguments: JSON.stringify(block.input || {}) }
            });
          }
        }
        const text = textParts.join('\n');
        const assistantMessage = { role: 'assistant' };
        if (text.length > 0) assistantMessage.content = text;
        if (toolUses.length > 0) assistantMessage.tool_calls = toolUses;
        // tool_result 必须紧跟在带 tool_use 的 assistant 消息之后；Anthropic 保证
        // tool_result 出现在下一条 user 消息里，因此这里顺序天然成立。
        messages.push(assistantMessage);
      } else {
        if (toolResults.length > 0) messages.push(...toolResults);
        if (fragments.length === 1 && fragments[0].type === 'text') {
          messages.push({ role: 'user', content: fragments[0].text });
        } else if (fragments.length > 1) {
          // 多段文本合并为一条 user 消息，避免触发上游对多 part 的兼容问题
          messages.push({ role: 'user', content: fragments.map((f) => f.text).join('\n') });
        }
      }
    }
  }

  const out = { model: opts.upstreamModel || body.model, messages };
  if (system.length > 0) out.messages.unshift({ role: 'system', content: system });

  if (body.max_tokens != null) out.max_tokens = body.max_tokens;
  if (num(body.temperature) != null) out.temperature = body.temperature;
  if (num(body.top_p) != null) out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) out.stop = body.stop_sequences;
  if (body.stream) out.stream = true;
  if (out.stream && opts.includeStreamUsage !== false) {
    out.stream_options = { include_usage: true };
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools
      .filter((t) => t && typeof t.name === 'string')
      .map((t) => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.input_schema || { type: 'object' } } }));
  }
  if (body.tool_choice) {
    if (body.tool_choice.type === 'auto') out.tool_choice = 'auto';
    else if (body.tool_choice.type === 'any') out.tool_choice = 'required';
    else if (body.tool_choice.type === 'tool' && body.tool_choice.name) out.tool_choice = { type: 'function', function: { name: body.tool_choice.name } };
    else if (body.tool_choice.type === 'none') out.tool_choice = 'none';
  }

  if (body.thinking && body.thinking.type === 'enabled' && num(body.thinking.budget_tokens) != null) {
    out.chat_template_kwargs = { thinking: { budget: body.thinking.budget_tokens } };
  }
  return out;
}

// ---------------------------------------------------------------------------
// 请求转换：OpenAI -> Anthropic
// ---------------------------------------------------------------------------

export function openaiRequestToAnthropic(body, opts = {}) {
  const systemParts = [];
  const messages = [];

  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!message) continue;
      const role = message.role;
      if (role === 'system' || role === 'developer') {
        const text = typeof message.content === 'string' ? message.content : textOfBlocks(message.content);
        if (text) systemParts.push(text);
        continue;
      }
      if (role === 'tool') {
        const block = { type: 'tool_result', tool_use_id: message.tool_call_id || `toolu_${randomId()}`, content: typeof message.content === 'string' ? message.content : textOfBlocks(message.content) };
        const last = messages[messages.length - 1];
        if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0] && last.content[0].type === 'tool_result') {
          last.content.push(block);
        } else {
          messages.push({ role: 'user', content: [block] });
        }
        continue;
      }
      if (role === 'assistant') {
        const content = [];
        if (typeof message.content === 'string' && message.content.length > 0) {
          content.push({ type: 'text', text: message.content });
        } else if (Array.isArray(message.content)) {
          for (const part of message.content) {
            if (part && part.type === 'text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text });
          }
        }
        if (Array.isArray(message.tool_calls)) {
          for (const call of message.tool_calls) {
            if (!call || !call.function) continue;
            content.push({
              type: 'tool_use',
              id: call.id || `toolu_${randomId()}`,
              name: call.function.name,
              input: parseJsonArgs(call.function.arguments)
            });
          }
        }
        messages.push({ role: 'assistant', content });
        continue;
      }
      if (typeof message.content === 'string') {
        messages.push({ role: 'user', content: message.content });
      } else if (Array.isArray(message.content)) {
        const blocks = [];
        for (const part of message.content) {
          if (!part) continue;
          if (part.type === 'text' && typeof part.text === 'string') blocks.push({ type: 'text', text: part.text });
          else if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
            blocks.push(imageUrlToAnthropic(part.image_url.url));
          }
        }
        if (blocks.length === 1 && blocks[0].type === 'text') messages.push({ role: 'user', content: blocks[0].text });
        else messages.push({ role: 'user', content: blocks });
      } else {
        messages.push({ role: 'user', content: [] });
      }
    }
  }

  const out = { model: opts.upstreamModel || body.model, messages };
  if (systemParts.length > 0) out.system = systemParts.join('\n\n');
  const maxTokens = num(body.max_completion_tokens) ?? num(body.max_tokens);
  out.max_tokens = maxTokens != null ? maxTokens : 4096;
  if (num(body.temperature) != null) out.temperature = body.temperature;
  if (num(body.top_p) != null) out.top_p = body.top_p;
  if (Array.isArray(body.stop) && body.stop.length > 0) out.stop_sequences = body.stop;
  if (body.stream) out.stream = true;

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools
      .filter((t) => t && t.type === 'function' && t.function && typeof t.function.name === 'string')
      .map((t) => ({ name: t.function.name, description: t.function.description || '', input_schema: t.function.parameters || { type: 'object' } }));
  }
  if (body.tool_choice) {
    if (typeof body.tool_choice === 'string') {
      if (body.tool_choice === 'required') out.tool_choice = { type: 'any' };
      else if (body.tool_choice === 'auto') out.tool_choice = { type: 'auto' };
      else if (body.tool_choice === 'none') out.tool_choice = { type: 'none', name: '' };
    } else if (body.tool_choice.type === 'function' && body.tool_choice.function && body.tool_choice.function.name) {
      out.tool_choice = { type: 'tool', name: body.tool_choice.function.name };
    }
  }
  return out;
}

function imageUrlToAnthropic(url) {
  if (typeof url === 'string' && url.startsWith('data:')) {
    const match = /^data:([^;]+);base64,(.*)$/s.exec(url);
    if (match) {
      return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
    }
  }
  return { type: 'text', text: typeof url === 'string' ? url : '' };
}

// ---------------------------------------------------------------------------
// 非流式响应转换：OpenAI -> Anthropic
// ---------------------------------------------------------------------------

function openaiFinishToAnthropic(finish, hasToolCalls) {
  if (finish === 'tool_calls' || finish === 'function_call') return 'tool_use';
  if (finish === 'length') return 'max_tokens';
  if (finish === 'content_filter') return 'refusal';
  if (hasToolCalls) return 'tool_use';
  return 'end_turn';
}

function anthropicStopToOpenAI(stop, hasToolCalls) {
  if (stop === 'tool_use') return 'tool_calls';
  if (stop === 'max_tokens') return 'length';
  if (stop === 'refusal') return 'content_filter';
  if (!stop && hasToolCalls) return 'tool_calls';
  return 'stop';
}

export function openaiResponseToAnthropic(body, opts = {}) {
  const choice = (Array.isArray(body.choices) && body.choices[0]) || {};
  const message = choice.message || {};
  const content = [];
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    content.push({ type: 'thinking', thinking: message.reasoning_content });
  }
  if (typeof message.content === 'string' && message.content.length > 0) {
    content.push({ type: 'text', text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part && part.type === 'text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text });
    }
  }
  const toolCalls = [];
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (!call || !call.function) continue;
      toolCalls.push({
        type: 'tool_use',
        id: call.id || `toolu_${randomId()}`,
        name: call.function.name,
        input: parseJsonArgs(call.function.arguments)
      });
    }
  }
  content.push(...toolCalls);

  const finish = choice.finish_reason;
  const usage = body.usage || {};
  return {
    id: `msg_${(typeof body.id === 'string' && body.id.replace(/^chatcmpl-/, '')) || randomId()}`,
    type: 'message',
    role: 'assistant',
    model: opts.clientModel || body.model || '',
    content,
    stop_reason: openaiFinishToAnthropic(finish, toolCalls.length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: num(usage.prompt_tokens) || 0,
      output_tokens: num(usage.completion_tokens) || 0,
      cache_creation_input_tokens: num(usage.prompt_tokens_details?.cached_tokens) || 0,
      cache_read_input_tokens: 0
    }
  };
}

// ---------------------------------------------------------------------------
// 非流式响应转换：Anthropic -> OpenAI
// ---------------------------------------------------------------------------

export function anthropicResponseToOpenAI(body, opts = {}) {
  const contentParts = [];
  const toolCalls = [];
  let text = '';
  let reasoning = null;

  if (Array.isArray(body.content)) {
    for (const block of body.content) {
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string') text += block.text;
      else if (block.type === 'thinking' && typeof block.thinking === 'string') reasoning = (reasoning || '') + block.thinking;
      else if (block.type === 'tool_use') {
        toolCalls.push({
          id: toolCallId(block),
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input || {}) }
        });
      }
    }
  }

  const message = { role: 'assistant', content: text.length > 0 ? text : toolCalls.length > 0 ? null : '' };
  if (reasoning != null) message.reasoning_content = reasoning;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  const usage = body.usage || {};
  return {
    id: (typeof body.id === 'string' && body.id) || `chatcmpl-${randomId()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: opts.clientModel || body.model || '',
    choices: [
      {
        index: 0,
        message,
        finish_reason: anthropicStopToOpenAI(body.stop_reason, toolCalls.length > 0)
      }
    ],
    usage: {
      prompt_tokens: num(usage.input_tokens) || 0,
      completion_tokens: num(usage.output_tokens) || 0,
      total_tokens: (num(usage.input_tokens) || 0) + (num(usage.output_tokens) || 0)
    }
  };
}

// ---------------------------------------------------------------------------
// 错误响应转换
// ---------------------------------------------------------------------------

const TO_ANTHROPIC_ERROR_TYPE = {
  invalid_request_error: 'invalid_request_error',
  authentication_error: 'authentication_error',
  permission_error: 'permission_error',
  not_found_error: 'not_found_error',
  rate_limit_error: 'rate_limit_error',
  rate_limit_exceeded: 'rate_limit_error',
  server_error: 'api_error',
  api_error: 'api_error',
  overloaded_error: 'overloaded_error'
};

const TO_OPENAI_ERROR_TYPE = {
  invalid_request_error: 'invalid_request_error',
  authentication_error: 'authentication_error',
  permission_error: 'permission_error',
  not_found_error: 'invalid_request_error',
  rate_limit_error: 'rate_limit_error',
  api_error: 'api_error',
  overloaded_error: 'server_error'
};

export function convertErrorResponseBuffer(buf, fromProtocol, toProtocol) {
  if (!buf || !buf.length || fromProtocol === toProtocol) return buf;
  let obj = null;
  try {
    obj = JSON.parse(buf.toString('utf8'));
  } catch {
    return buf;
  }
  const message =
    (obj.error && typeof obj.error.message === 'string' && obj.error.message) ||
    (typeof obj.message === 'string' && obj.message) ||
    'upstream error';
  if (toProtocol === 'anthropic') {
    const type = (obj.error && obj.error.type) || obj.type;
    const mapped = hasOwn(TO_ANTHROPIC_ERROR_TYPE, type) ? TO_ANTHROPIC_ERROR_TYPE[type] : 'api_error';
    return Buffer.from(JSON.stringify({ type: mapped, message }));
  }
  const type = (obj.error && obj.error.type) || obj.type;
  const mapped = hasOwn(TO_OPENAI_ERROR_TYPE, type) ? TO_OPENAI_ERROR_TYPE[type] : 'api_error';
  return Buffer.from(JSON.stringify({ error: { message, type: mapped, code: (obj.error && obj.error.code) || null } }));
}

// ---------------------------------------------------------------------------
// SSE 流转换
// ---------------------------------------------------------------------------

const CARRY_LIMIT = 256 * 1024;

class SseLineParser {
  constructor(onEvent) {
    this.buffer = '';
    this.onEvent = onEvent;
  }

  push(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > CARRY_LIMIT) this.buffer = this.buffer.slice(-CARRY_LIMIT);
    let index;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      const trimmed = line.replace(/\r$/, '');
      if (!trimmed) continue;
      if (trimmed.startsWith('data:')) {
        const data = trimmed.slice(5).trim();
        this.onEvent(data);
      }
    }
  }

  flush() {
    const trimmed = this.buffer.replace(/\r$/, '').trim();
    if (trimmed.startsWith('data:')) {
      this.onEvent(trimmed.slice(5).trim());
    }
    this.buffer = '';
  }
}

// 上游 OpenAI SSE -> 客户端 Anthropic SSE
export class OpenAiToAnthropicStream extends Transform {
  constructor(opts = {}) {
    super({ objectMode: false });
    this.clientModel = opts.clientModel || '';
    this.parser = new SseLineParser((data) => this.handleData(data));
    this.started = false;
    this.inputTokens = 0;
    this.usage = null;
    this.blockIndex = 0;
    this.openTools = new Map(); // openai index -> { id, name, index }
    this.hadToolUse = false;
    this.lastFinish = null;
    this.ended = false;
  }

  handleData(data) {
    if (data === '[DONE]') {
      this.lastFinish = this.lastFinish || 'stop';
      this.emitEnd();
      return;
    }
    let obj = null;
    try {
      obj = JSON.parse(data);
    } catch {
      return;
    }
    if (!obj) return;
    if (obj.usage) {
      this.usage = {
        input_tokens: num(obj.usage.prompt_tokens) || 0,
        output_tokens: num(obj.usage.completion_tokens) || 0,
        cache_creation_input_tokens: num(obj.usage.prompt_tokens_details?.cached_tokens) || 0,
        cache_read_input_tokens: 0
      };
      this.inputTokens = this.usage.input_tokens;
    }
    const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
    if (!choice) return;
    if (!this.started) {
      this.started = true;
      this.push(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: `msg_${(typeof obj.id === 'string' && obj.id.replace(/^chatcmpl-/, '')) || randomId()}`,
            type: 'message',
            role: 'assistant',
            model: this.clientModel || obj.model || '',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: this.inputTokens, output_tokens: 0 }
          }
        })}\n\n`
      );
    }
    const delta = choice.delta || {};
    if (typeof delta.role === 'string' && delta.role.length > 0 && !delta.content && !delta.tool_calls && !delta.reasoning_content) {
      return;
    }
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
      this.emitThinking(delta.reasoning_content);
    }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      this.emitText(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) this.emitToolDelta(call);
    }
    if (choice.finish_reason) this.lastFinish = choice.finish_reason;
  }

  emitText(text) {
    this.push(
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: this.blockIndex, content_block: { type: 'text', text: '' } })}\n\n`
    );
    this.push(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: this.blockIndex, delta: { type: 'text_delta', text } })}\n\n`
    );
    this.push(
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: this.blockIndex })}\n\n`
    );
    this.blockIndex += 1;
  }

  emitThinking(thinking) {
    this.push(
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: this.blockIndex, content_block: { type: 'thinking', thinking: '' } })}\n\n`
    );
    this.push(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: this.blockIndex, delta: { type: 'thinking_delta', thinking } })}\n\n`
    );
    this.push(
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: this.blockIndex })}\n\n`
    );
    this.blockIndex += 1;
  }

  emitToolDelta(call) {
    const index = typeof call.index === 'number' ? call.index : 0;
    const fn = call.function || {};
    let slot = this.openTools.get(index);
    if (!slot) {
      slot = { id: call.id || `toolu_${randomId()}`, name: fn.name || '', index: this.blockIndex };
      this.openTools.set(index, slot);
      this.hadToolUse = true;
      this.push(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: slot.index,
          content_block: { type: 'tool_use', id: slot.id, name: slot.name, input: {} }
        })}\n\n`
      );
      this.blockIndex += 1;
    }
    if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
      this.push(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: slot.index,
          delta: { type: 'input_json_delta', partial_json: fn.arguments }
        })}\n\n`
      );
    }
  }

  emitEnd() {
    if (this.ended) return;
    this.ended = true;
    for (const slot of this.openTools.values()) {
      this.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: slot.index })}\n\n`);
    }
    this.openTools.clear();
    const stopReason = openaiFinishToAnthropic(this.lastFinish, this.hadToolUse);
    const usage = this.usage || { input_tokens: this.inputTokens, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    this.push(
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage
      })}\n\n`
    );
    this.push(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
  }

  _transform(chunk, _encoding, callback) {
    this.parser.push(chunk.toString('utf8'));
    callback();
  }

  _flush(callback) {
    this.parser.flush();
    if (!this.started) {
      this.push(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: { id: `msg_${randomId()}`, type: 'message', role: 'assistant', model: this.clientModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }
        })}\n\n`
      );
      this.started = true;
    }
    this.emitEnd();
    callback();
  }
}

// 上游 Anthropic SSE -> 客户端 OpenAI SSE
export class AnthropicToOpenAiStream extends Transform {
  constructor(opts = {}) {
    super({ objectMode: false });
    this.clientModel = opts.clientModel || '';
    this.parser = new SseLineParser((data) => this.handleData(data));
    this.id = `chatcmpl-${randomId()}`;
    this.created = Math.floor(Date.now() / 1000);
    this.started = false;
    this.inputTokens = 0;
    this.usage = null;
    this.stopReason = null;
    this.openBlocks = new Map(); // anthropic index -> { type, tool? }
    this.nextToolIndex = 0;
  }

  chunkPayload(delta, finish = null) {
    const choice = { index: 0, delta, finish_reason: finish };
    return `data: ${JSON.stringify({ id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.clientModel, choices: [choice] })}\n\n`;
  }

  handleData(data) {
    let obj = null;
    try {
      obj = JSON.parse(data);
    } catch {
      return;
    }
    if (!obj || typeof obj.type !== 'string') return;
    switch (obj.type) {
      case 'message_start':
        this.started = true;
        this.id = (obj.message && typeof obj.message.id === 'string' && obj.message.id.replace(/^msg_/, 'chatcmpl-')) || this.id;
        this.inputTokens = num(obj.message?.usage?.input_tokens) || 0;
        this.push(this.chunkPayload({ role: 'assistant', content: '' }));
        return;
      case 'content_block_start': {
        const block = obj.content_block || {};
        if (block.type === 'tool_use') {
          this.openBlocks.set(obj.index, { type: 'tool_use', tool: { id: toolCallId(block), name: block.name || '', arguments: '' } });
        } else {
          this.openBlocks.set(obj.index, { type: block.type || 'text' });
        }
        return;
      }
      case 'content_block_delta': {
        const slot = this.openBlocks.get(obj.index);
        if (!slot) return;
        const delta = obj.delta || {};
        if (slot.type === 'tool_use') {
          if (typeof delta.partial_json === 'string' && delta.partial_json.length > 0) slot.tool.arguments += delta.partial_json;
          return;
        }
        if (slot.type === 'thinking') {
          if (typeof delta.thinking === 'string' && delta.thinking.length > 0) {
            this.push(this.chunkPayload({ reasoning_content: delta.thinking }));
          }
          return;
        }
        if (typeof delta.text === 'string' && delta.text.length > 0) {
          this.push(this.chunkPayload({ content: delta.text }));
        }
        return;
      }
      case 'content_block_stop': {
        const slot = this.openBlocks.get(obj.index);
        this.openBlocks.delete(obj.index);
        if (slot && slot.type === 'tool_use') {
          this.push(
            this.chunkPayload({
              tool_calls: [
                {
                  index: this.nextToolIndex++,
                  id: slot.tool.id,
                  type: 'function',
                  function: { name: slot.tool.name, arguments: slot.tool.arguments || '{}' }
                }
              ]
            })
          );
        }
        return;
      }
      case 'message_delta': {
        if (obj.delta && typeof obj.delta.stop_reason === 'string') this.stopReason = obj.delta.stop_reason;
        if (obj.usage) {
          this.usage = {
            prompt_tokens: num(obj.usage.input_tokens) || this.inputTokens,
            completion_tokens: num(obj.usage.output_tokens) || 0
          };
        }
        return;
      }
      case 'message_stop':
      case 'error':
        return;
      default:
        return;
    }
  }

  _transform(chunk, _encoding, callback) {
    this.parser.push(chunk.toString('utf8'));
    callback();
  }

  _flush(callback) {
    if (!this.started) this.push(this.chunkPayload({ role: 'assistant', content: '' }));
    const finish = anthropicStopToOpenAI(this.stopReason, this.nextToolIndex > 0);
    this.push(this.chunkPayload({}, finish));
    const usage = this.usage || { prompt_tokens: this.inputTokens, completion_tokens: 0 };
    this.push(
      `data: ${JSON.stringify({
        id: this.id,
        object: 'chat.completion.chunk',
        created: this.created,
        model: this.clientModel,
        choices: [],
        usage: { ...usage, total_tokens: (usage.prompt_tokens || 0) + (usage.completion_tokens || 0) }
      })}\n\n`
    );
    this.push('data: [DONE]\n\n');
    callback();
  }
}

// ---------------------------------------------------------------------------
// 组合入口
// ---------------------------------------------------------------------------

export function convertRequest(fromProtocol, toProtocol, body, opts) {
  if (fromProtocol === toProtocol) return body;
  if (fromProtocol === 'anthropic' && toProtocol === 'openai') return anthropicRequestToOpenAI(body, opts);
  if (fromProtocol === 'openai' && toProtocol === 'anthropic') return openaiRequestToAnthropic(body, opts);
  return body;
}

export function convertResponse(fromProtocol, toProtocol, body, opts) {
  if (fromProtocol === toProtocol) return body;
  if (fromProtocol === 'openai' && toProtocol === 'anthropic') return openaiResponseToAnthropic(body, opts);
  if (fromProtocol === 'anthropic' && toProtocol === 'openai') return anthropicResponseToOpenAI(body, opts);
  return body;
}

export function makeStreamConverter(fromProtocol, toProtocol, opts) {
  if (fromProtocol === toProtocol) return null;
  if (fromProtocol === 'openai' && toProtocol === 'anthropic') return new OpenAiToAnthropicStream(opts);
  if (fromProtocol === 'anthropic' && toProtocol === 'openai') return new AnthropicToOpenAiStream(opts);
  return null;
}
