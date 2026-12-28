#!/usr/bin/env node
import process from 'node:process';
import { createGateway } from './server.js';
import { loadConfigFile } from './config.js';
import { log } from './log.js';

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

const configPath = argValue(process.argv.slice(2), '--config') || process.env.SHUNTER_CONFIG || 'config.json';

let loaded;
try {
  loaded = loadConfigFile(configPath);
} catch (err) {
  console.error(`[shunter] failed to load config: ${err.message}`);
  process.exit(1);
}

const gateway = createGateway(loaded.raw ?? loaded.config, { configPath, loadConfig: loadConfigFile });
if (loaded.missing?.length) {
  log.warn('config references env vars that are not set', { missing: loaded.missing });
}

const host = process.env.SHUNTER_HOST || gateway.config.listen.host;
const port = process.env.SHUNTER_PORT ? Number(process.env.SHUNTER_PORT) : gateway.config.listen.port;

gateway.server.listen(port, host, () => {
  log.info('shunter listening', {
    address: `http://${host}:${port}`,
    providers: gateway.router.providers.length,
    keys: gateway.router.keys.length,
    clientAuth: gateway.config.auth.clientKeys.length > 0,
    adminAuth: Boolean(gateway.config.auth.adminToken)
  });
  if (!gateway.config.auth.clientKeys.length) {
    log.warn('client authentication is disabled (auth.clientKeys is empty)');
  }
  if (!gateway.config.auth.adminToken) {
    log.warn('admin API has no token configured (auth.adminToken) — set one before exposing this gateway');
  }
});

process.on('SIGHUP', () => {
  try {
    const summary = gateway.reload();
    log.info('config reloaded', summary);
  } catch (err) {
    log.error('config reload failed', { error: err.message });
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  gateway.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
