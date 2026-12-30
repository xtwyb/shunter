# Contributing to Shunter

Thanks for helping. Shunter is intentionally small: zero runtime dependencies, plain ESM, and the Node test runner. Keeping it that way is part of the design, not an accident.

## Development setup

```bash
git clone https://github.com/xtwyb/shunter.git
cd shunter
node --version        # Node 20 or newer
npm test              # node --test test/*.test.js
npm run check         # syntax-check every file under src/
npm start             # runs on 127.0.0.1:8787
```

There is nothing to install: `npm test` and `npm start` use only Node built-ins.

## What we look for

- **No runtime dependencies.** If a feature seems to need one, open an issue first — there is usually a stdlib way.
- **Small, focused modules.** Routing, forwarding, usage, and config validation are separate files; keep new logic in the right one.
- **Tests with behavior changes.** Add or update a test under `test/`. Bug fixes should include a regression test.
- **Honest docs.** If behavior changes, update `README.md`, `README.zh-CN.md`, and `config.example.json` together.

## Adding a provider preset

Presets are data, not code. Add an entry to [`src/data/providers.js`](./src/data/providers.js) with `baseUrl`, auth style, and default model aliases. Snapshot tests validate the preset table, so run:

```bash
npm test
```

If the upstream needs quirks (custom auth header, query parameters, URL-path model addressing), prefer the existing provider fields (`authHeader`, `authPrefix`, `query`, `baseUrl` with `{model}`) over new code.

## Pull requests

- Keep the diff scoped to one concern.
- Run `npm run check` and `npm test` before opening the PR.
- Describe **why** the change is needed, not just what changed.
- Never commit `config.json`, real API keys, internal hostnames, or usage data. `config.example.json` must keep `${ENV_VAR}` placeholders.

## Reporting bugs

Use the bug report template and include:

- Shunter version (`package.json`) and Node version.
- The request shape (protocol, model, streaming or not) with secrets removed.
- The `x-shunter-*` response headers if the request reached an upstream.
- Relevant log lines.

For security issues, do not open a public issue. Contact the maintainer privately first.
