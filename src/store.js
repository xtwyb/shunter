// Config file store: read the raw JSON, mutate it, validate the result with
// the normal config pipeline, then atomically write it back. The gateway only
// allows config mutations when it was started from a file (SHUNTER_CONFIG),
// so in-memory/embedded users are unaffected.

import fs from 'node:fs';
import path from 'node:path';
import { normalizeConfig } from './config.js';
import { expandEnvDeep } from './util.js';

export function readRawConfig(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config file root must be a JSON object');
  }
  return raw;
}

function writeAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, filePath);
}

// Apply a mutation to the raw config, validate, persist, and return the new
// normalized config. Throws without touching the file when validation fails.
export function saveRawConfig(filePath, mutator) {
  const raw = readRawConfig(filePath);
  const next = mutator(structuredClone(raw));
  if (!next || typeof next !== 'object') throw new Error('mutator must return a config object');
  const missing = new Set();
  const expanded = expandEnvDeep(next, missing);
  const config = normalizeConfig(expanded); // throws on invalid config
  writeAtomic(filePath, JSON.stringify(next, null, 2) + '\n');
  return { config, raw: next };
}

// Mask literal secrets (tokens, client keys) for admin API responses while
// keeping "${ENV_VAR}" references visible — they carry no secret material.
const ENV_REF = /^\$\{[^}]*\}$/;

export function maskedConfig(raw) {
  const clone = structuredClone(raw);
  const mask = (value) => (typeof value === 'string' && !ENV_REF.test(value) ? '***masked***' : value);
  for (const provider of clone.providers || []) {
    for (const key of provider.keys || []) {
      key.token = mask(key.token);
    }
  }
  if (clone.auth) {
    if (Array.isArray(clone.auth.clientKeys)) clone.auth.clientKeys = clone.auth.clientKeys.map(mask);
    if (typeof clone.auth.adminToken === 'string') clone.auth.adminToken = mask(clone.auth.adminToken);
  }
  return clone;
}
