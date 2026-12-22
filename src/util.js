import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function randomId() {
  return crypto.randomBytes(4).toString('hex');
}

export function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function truncate(value, max) {
  const str = String(value ?? '');
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

// Identify a conversation so consecutive turns stay on the same provider/model/key.
// Explicit header wins; otherwise fingerprint the stable head of the conversation.
export function sessionFingerprint(protocol, alias, body, headers) {
  const explicit = headers?.['x-shunter-session'];
  if (typeof explicit === 'string' && explicit.trim()) return `h:${explicit.trim()}`;
  if (!body || typeof body !== 'object') return null;
  let seed;
  if (protocol === 'anthropic') {
    seed = [body.system, Array.isArray(body.messages) ? body.messages[0] : undefined];
  } else {
    seed = Array.isArray(body.messages) ? body.messages[0] : body.prompt ?? body.input;
  }
  if (seed === undefined || seed === null) return null;
  let text;
  try {
    text = JSON.stringify(seed);
  } catch {
    return null;
  }
  if (!text) return null;
  const hash = crypto.createHash('sha1').update(`${protocol}|${alias}|${text.slice(0, 4000)}`).digest('hex');
  return `f:${hash.slice(0, 24)}`;
}

const ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export function expandEnvDeep(value, missing) {
  if (typeof value === 'string') {
    return value.replace(ENV_RE, (_, name, fallback) => {
      if (process.env[name] !== undefined) return process.env[name];
      if (fallback !== undefined) return fallback;
      missing.add(name);
      return '';
    });
  }
  if (Array.isArray(value)) return value.map((item) => expandEnvDeep(item, missing));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = expandEnvDeep(val, missing);
    return out;
  }
  return value;
}

export function errorBody(family, message, type, code) {
  if (family === 'anthropic') {
    return { type: 'error', error: { type: type || 'api_error', message } };
  }
  const error = { message, type: type || 'server_error' };
  if (code !== undefined && code !== null) error.code = code;
  return { error };
}

export function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const buf = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    ...headers
  });
  res.end(buf);
}

export function sendError(res, family, status, message, type, code, headers = {}) {
  sendJson(res, status, errorBody(family, message, type, code), headers);
}

export async function readBody(req, limitBytes) {
  const chunks = [];
  const hardLimit = Math.max(limitBytes * 8, limitBytes + 1024 * 1024);
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) {
      // Keep draining so we can still answer with 413 on keep-alive connections.
      if (size > hardLimit) {
        req.destroy();
        throw new HttpError(413, 'request body too large');
      }
      continue;
    }
    chunks.push(chunk);
  }
  if (size > limitBytes) throw new HttpError(413, 'request body too large');
  return Buffer.concat(chunks);
}
