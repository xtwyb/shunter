import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { errorBody, sendError, truncate, sessionFingerprint } from './util.js';
import { UsageTap, usageFromJson } from './usage.js';
import { convertRequest, convertResponse, makeStreamConverter, convertErrorResponseBuffer } from './convert.js';
import { resolvePolicy, planRouting } from './strategy/index.js';
import { log } from './log.js';

const VERSION = '0.2.0';
const ERROR_BODY_CAP = 64 * 1024;
const RETRY_AFTER_CAP_MS = 3_600_000;

// Only chat-style endpoints have a protocol counterpart; legacy completions,
// embeddings and count_tokens keep same-protocol routing.
const CONVERTIBLE_PATHS = new Set(['/v1/chat/completions', '/v1/messages']);

function crossProtocolPath(fromProtocol, toProtocol) {
  if (fromProtocol === 'anthropic' && toProtocol === 'openai') return '/v1/chat/completions';
  return '/v1/messages';
}

export function classifyStatus(status) {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 408 || status >= 500) return 'server';
  if (status >= 400) return 'client';
  return null;
}

function parseRetryAfter(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, RETRY_AFTER_CAP_MS);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, Math.min(date - Date.now(), RETRY_AFTER_CAP_MS));
  return null;
}

async function readCapped(webStream, cap) {
  const reader = webStream.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, cap - size);
      if (take > 0) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, take));
        size += take;
      }
      if (size >= cap) {
        reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
  return Buffer.concat(chunks);
}

function upstreamErrorMessage(buf, fallback) {
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    const message = parsed?.error?.message || parsed?.message;
    if (typeof message === 'string' && message) return message;
  } catch {
    // not JSON
  }
  return fallback;
}

function buildUpstreamUrl(key, path, upstreamModel) {
  let base = key.baseUrl;
  // "{model}" placeholder: URL-path model addressing (Azure deployments,
  // some vendor-specific gateways). The model travels in the URL and the
  // body field is left alone when urlModel is set.
  if (upstreamModel && base.includes('{model}')) {
    base = base.split('{model}').map((part, i) => (i === 0 ? part : `${encodeURIComponent(upstreamModel)}${part}`)).join('');
  }
  const suffix = path.replace(/^\/v1(?=\/|$)/, '');
  let url = `${base.replace(/\/+$/, '')}${suffix}`;
  const extra = key.query || {};
  const entries = Object.entries(extra);
  if (entries.length) {
    url += (url.includes('?') ? '&' : '?') + entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  }
  return url;
}

function buildUpstreamHeaders({ protocol, streamRequested, clientHeaders, candidate }) {
  const headers = {
    'content-type': clientHeaders['content-type'] || 'application/json',
    accept: streamRequested ? 'text/event-stream' : 'application/json',
    'user-agent': `shunter/${VERSION}`
  };

  // authStyle "none" (local servers): send no credentials at all.
  // authHeader null is the normalized marker for that.
  const noAuth = candidate.key.authHeader === null;

  if (protocol === 'anthropic') {
    headers['anthropic-version'] = clientHeaders['anthropic-version'] || '2023-06-01';
    if (clientHeaders['anthropic-beta']) headers['anthropic-beta'] = clientHeaders['anthropic-beta'];
    if (!noAuth) headers['x-api-key'] = candidate.key.token;
  } else if (!noAuth) {
    headers.authorization = `Bearer ${candidate.key.token}`;
  }

  if (candidate.key.authHeader) {
    delete headers.authorization;
    delete headers['x-api-key'];
    const prefix =
      candidate.key.authPrefix ?? (candidate.key.authHeader === 'authorization' ? 'Bearer ' : '');
    headers[candidate.key.authHeader] = `${prefix}${candidate.key.token}`;
  }

  // Static per-provider headers (vendor quirks: x-title, http-referer, …).
  // Applied last so operators can override anything Shunter sets.
  Object.assign(headers, candidate.key.headers || {});

  return headers;
}

function prepareRequestBody(parsedBody, upstreamModel, alias, protocol, streamRequested, usageConfig, disableThinking) {
  const needsModel = upstreamModel !== alias;
  const needsStreamUsage =
    usageConfig?.requestStreamUsage !== false &&
    protocol === 'openai' &&
    streamRequested &&
    !(parsedBody.stream_options && parsedBody.stream_options.include_usage === true);
  // Fallback providers whose thinking contract differs from the session history
  // must not demand thinking replay, else mixed-history requests 400.
  const needsDisableThinking = protocol === 'anthropic' && disableThinking === true;

  if (!needsModel && !needsStreamUsage && !needsDisableThinking) return parsedBody;
  const body = { ...parsedBody };
  if (needsModel) body.model = upstreamModel;
  if (needsStreamUsage) {
    body.stream_options = { ...(parsedBody.stream_options || {}), include_usage: true };
  }
  if (needsDisableThinking) body.thinking = { type: 'disabled' };
  return body;
}

function writeUpstreamError(res, fail, attempts, mode) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = fail.body || Buffer.alloc(0);
  const headers = {
    'content-type': fail.contentType || 'application/json',
    'content-length': body.length,
    'x-shunter-attempts': String(attempts)
  };
  if (mode === 'exhausted') headers['x-shunter-failover'] = 'exhausted';
  if (fail.headers) Object.assign(headers, fail.headers);
  res.writeHead(fail.status, headers);
  res.end(body);
}

async function attemptOnce({ req, res, method, path, bodyBuf, streamRequested, protocol, clientModel, candidate, config, sessionId }) {
  // `protocol` is what the client speaks; the upstream provider may speak the
  // other family, in which case requests/responses/streams get converted.
  const upstreamProtocol = candidate.key.protocol;
  const cross = upstreamProtocol !== protocol;

  const controller = new AbortController();
  const flags = { clientGone: false, timedOut: false };
  const onClose = () => {
    if (!res.writableEnded) {
      flags.clientGone = true;
      controller.abort();
    }
  };
  res.on('close', onClose);

  const url = buildUpstreamUrl(
    candidate.key,
    cross ? crossProtocolPath(protocol, upstreamProtocol) : path,
    candidate.upstreamModel
  );
  const headers = buildUpstreamHeaders({
    protocol: upstreamProtocol,
    streamRequested,
    clientHeaders: req.headers,
    candidate
  });

  const connectTimer = setTimeout(() => {
    flags.timedOut = true;
    controller.abort();
  }, config.timeouts.connectMs);

  let upstream;
  try {
    upstream = await fetch(url, {
      method,
      headers,
      body: bodyBuf && bodyBuf.length ? bodyBuf : undefined,
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(connectTimer);
    res.off('close', onClose);
    if (flags.clientGone) return { outcome: 'client_gone' };
    return {
      outcome: 'network',
      message: flags.timedOut
        ? `connect timeout after ${config.timeouts.connectMs}ms`
        : `network error: ${err?.cause?.code || err?.cause?.message || err.message}`
    };
  }
  clearTimeout(connectTimer);

  const status = upstream.status;
  const kind = classifyStatus(status);
  const contentType = upstream.headers.get('content-type') || '';
  const upstreamRequestId = upstream.headers.get('x-request-id');

  const responseHeaders = {
    'x-shunter-key': candidate.key.id,
    'x-shunter-provider': candidate.key.provider,
    'x-shunter-routed-to': `${candidate.key.provider}/${candidate.upstreamModel}`
  };
  if (candidate.policy) responseHeaders['x-shunter-policy'] = candidate.policy;
  if (sessionId) responseHeaders['x-shunter-session'] = sessionId;
  if (upstreamRequestId) responseHeaders['x-request-id'] = upstreamRequestId;

  if (kind === null) {
    const isStream =
      upstream.body != null &&
      (contentType.includes('text/event-stream') || (streamRequested && !contentType.includes('json')));

    if (isStream) {
      res.writeHead(status, {
        ...responseHeaders,
        'content-type': cross ? 'text/event-stream; charset=utf-8' : contentType || 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no'
      });
      res.flushHeaders();
      const tap = new UsageTap(protocol);
      const converter = makeStreamConverter(upstreamProtocol, protocol, { clientModel });
      const stages = [Readable.fromWeb(upstream.body)];
      if (converter) stages.push(converter);
      stages.push(tap, res);
      try {
        await pipeline(...stages, { signal: controller.signal });
      } catch (err) {
        if (!flags.clientGone) {
          log.debug('stream interrupted', { key: candidate.key.id, error: err.message });
        }
        if (!res.writableEnded) res.destroy();
      } finally {
        res.off('close', onClose);
      }
      return { outcome: 'done', status, streamed: true, usage: tap.result() };
    }

    const bodyTimer = setTimeout(() => {
      flags.timedOut = true;
      controller.abort();
    }, config.timeouts.bodyMs);

    let buf;
    try {
      buf = Buffer.from(await upstream.arrayBuffer());
    } catch (err) {
      clearTimeout(bodyTimer);
      res.off('close', onClose);
      if (flags.clientGone) return { outcome: 'client_gone' };
      return {
        outcome: 'network',
        message: flags.timedOut
          ? `body timeout after ${config.timeouts.bodyMs}ms`
          : `network error while reading response: ${err.message}`
      };
    }
    clearTimeout(bodyTimer);

    let usage = { input: 0, output: 0, total: 0, known: false };
    let out = buf;
    try {
      const parsed = JSON.parse(buf.toString('utf8'));
      const converted = cross ? convertResponse(upstreamProtocol, protocol, parsed, { clientModel }) : parsed;
      try {
        usage = usageFromJson(protocol, converted);
      } catch {
        // success body was not JSON; leave usage unknown
      }
      if (converted !== parsed) out = Buffer.from(JSON.stringify(converted));
    } catch {
      // success body was not JSON; forward as-is
    }

    res.writeHead(status, {
      ...responseHeaders,
      'content-type': contentType || 'application/json',
      'content-length': out.length
    });
    res.end(out);
    res.off('close', onClose);
    return { outcome: 'done', status, streamed: false, usage };
  }

  let errBuf;
  try {
    errBuf = await readCapped(upstream.body, ERROR_BODY_CAP);
  } catch {
    errBuf = Buffer.alloc(0);
  }
  res.off('close', onClose);
  if (flags.clientGone) return { outcome: 'client_gone' };

  const message = upstreamErrorMessage(errBuf, `upstream returned HTTP ${status}`);
  const retryAfterMs = parseRetryAfter(upstream.headers.get('retry-after'));
  const clientErrBuf = cross ? convertErrorResponseBuffer(errBuf, upstreamProtocol, protocol) : errBuf;

  if (kind === 'client') {
    return {
      outcome: 'client_error',
      status,
      body: clientErrBuf,
      contentType: contentType || 'application/json',
      message
    };
  }

  return {
    outcome: 'retryable',
    kind,
    status,
    body: clientErrBuf,
    contentType: contentType || 'application/json',
    message,
    retryAfterMs
  };
}

export async function forward({ req, res, method, path, bodyBuf, parsedBody, protocol, router, config, usage, health }) {
  const family = protocol === 'anthropic' ? 'anthropic' : 'openai';

  const alias = parsedBody?.model;
  if (typeof alias !== 'string' || !alias) {
    sendError(res, family, 400, 'Missing required field "model".', 'invalid_request_error');
    return { status: 400 };
  }

  const convertible = CONVERTIBLE_PATHS.has((path || '').split('?')[0]);
  // Explicit "provider/model" beats virtual models: it pins one provider.
  const explicit = router.resolveExplicit(protocol, alias, { cross: convertible });
  const vmodel = explicit ? null : (config.virtualModels || []).find((v) => v.alias === alias);

  let candidates;
  if (explicit) {
    candidates = explicit.candidates;
  } else if (vmodel) {
    candidates = router.virtualCandidates(vmodel, protocol);
  } else {
    ({ candidates } = router.resolve(protocol, alias, { cross: convertible }));
  }
  if (!candidates.length) {
    const available = [...router.aliases(), ...(config.virtualModels || []).map((v) => v.alias)];
    sendError(
      res,
      family,
      404,
      `The model '${alias}' does not exist for this endpoint.` +
        (available.length ? ` Available models: ${[...new Set(available)].sort().join(', ')}.` : ''),
      family === 'anthropic' ? 'not_found_error' : 'invalid_request_error',
      'model_not_found'
    );
    return { status: 404, model: alias };
  }

  // Routing policy: virtual models pick their own; concrete aliases may be
  // pinned to a policy in config. Strategies reorder the candidate pool;
  // "pinned" keeps operator priority order.
  const policy = resolvePolicy(config, alias, vmodel);
  if (policy !== 'pinned') {
    candidates = planRouting(candidates, policy, { config, parsedBody, protocol, alias });
    for (const c of candidates) c.policy = policy;
  }

  const streamRequested = parsedBody.stream === true;
  const sessionId = config.sessionAffinity.enabled
    ? sessionFingerprint(protocol, alias, parsedBody, req.headers)
    : null;
  const tried = new Set();
  const maxAttempts = Math.max(1, Math.min(config.failover.maxAttempts, candidates.length));
  let attempts = 0;
  let failovers = 0;
  let lastFail = null;

  while (attempts < maxAttempts) {
    const candidate = router.selectForSession(candidates, tried, router.getSession(sessionId));
    if (!candidate) break;
    tried.add(candidate.key.id);
    attempts++;
    if (attempts > 1) failovers++;
    router.noteAttempt(candidate);

    log.debug('attempt', {
      model: alias,
      upstreamModel: candidate.upstreamModel,
      provider: candidate.key.provider,
      key: candidate.key.id,
      attempt: attempts,
      crossProtocol: candidate.converted === true
    });

    let attemptBody;
    if (candidate.converted === true) {
      const convertedRequest = convertRequest(protocol, candidate.key.protocol, parsedBody, {
        upstreamModel: candidate.upstreamModel,
        includeStreamUsage: config.usage?.requestStreamUsage !== false
      });
      attemptBody = Buffer.from(JSON.stringify(convertedRequest));
    } else {
      const prepared = prepareRequestBody(
        parsedBody,
        candidate.upstreamModel,
        alias,
        protocol,
        streamRequested,
        config.usage,
        candidate.key.disableThinking
      );
      attemptBody = prepared === parsedBody ? bodyBuf : Buffer.from(JSON.stringify(prepared));
    }

    let result;
    try {
      result = await attemptOnce({
        req,
        res,
        method,
        path,
        bodyBuf: attemptBody,
        streamRequested,
        protocol,
        clientModel: alias,
        candidate,
        config,
        sessionId
      });
    } finally {
      router.releaseAttempt(candidate);
    }

    if (result.outcome === 'done') {
      router.markSuccess(candidate);
      router.rememberSession(sessionId, candidate);
      usage?.record({
        protocol,
        model: alias,
        upstreamModel: candidate.upstreamModel,
        provider: candidate.key.provider,
        key: candidate.key.id,
        streamed: result.streamed,
        usage: result.usage
      });
      return {
        status: result.status,
        model: alias,
        upstreamModel: candidate.upstreamModel,
        provider: candidate.key.provider,
        keyId: candidate.key.id,
        attempts,
        failovers,
        streamed: result.streamed,
        usage: result.usage
      };
    }

    if (result.outcome === 'client_gone') {
      return { status: 499, model: alias, attempts, failovers, clientGone: true };
    }

    if (result.outcome === 'client_error') {
      writeUpstreamError(
        res,
        { status: result.status, body: result.body, contentType: result.contentType },
        attempts,
        'client_error'
      );
      return {
        status: result.status,
        model: alias,
        provider: candidate.key.provider,
        keyId: candidate.key.id,
        attempts,
        failovers
      };
    }

    if (result.outcome === 'network') {
      router.markFailure(candidate, { kind: 'network', message: result.message });
      health?.trigger(candidate.upstreamModel);
      lastFail = {
        status: 502,
        body: Buffer.from(
          JSON.stringify(
            errorBody(
              family,
              `Upstream '${candidate.key.provider}' key '${candidate.key.id}' failed: ${result.message}`,
              family === 'anthropic' ? 'api_error' : 'server_error',
              'bad_gateway'
            )
          )
        ),
        contentType: 'application/json'
      };
      log.warn('upstream network failure', {
        key: candidate.key.id,
        provider: candidate.key.provider,
        error: truncate(result.message, 300)
      });
      continue;
    }

    router.markFailure(candidate, result);
    health?.trigger(candidate.upstreamModel);
    lastFail = {
      status: result.status,
      body: result.body.length
        ? result.body
        : Buffer.from(JSON.stringify(errorBody(family, result.message))),
      contentType: result.contentType,
      headers: {}
    };
    if (result.retryAfterMs != null) {
      lastFail.headers['retry-after'] = String(Math.ceil(result.retryAfterMs / 1000));
    }
    log.warn('upstream key failure', {
      key: candidate.key.id,
      provider: candidate.key.provider,
      status: result.status,
      kind: result.kind,
      error: truncate(result.message, 300)
    });
  }

  if (attempts === 0) {
    sendError(
      res,
      family,
      503,
      `No available API key for model '${alias}'. All candidate keys are cooling down.`,
      family === 'anthropic' ? 'api_error' : 'server_error',
      'no_available_key'
    );
    return { status: 503, model: alias, attempts, failovers };
  }

  writeUpstreamError(res, lastFail, attempts, 'exhausted');
  return {
    status: lastFail.status,
    model: alias,
    attempts,
    failovers,
    exhausted: true
  };
}
