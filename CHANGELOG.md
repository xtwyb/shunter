# Changelog

All notable changes to Shunter are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Explicit `provider/model` addressing. The first segment must match a configured provider; the rest is that provider's model alias or wildcard passthrough. Explicit addressing wins over virtual models.
- Complexity-aware routing. `economic` now escalates through `cheapThreshold` and `strongThreshold` instead of always picking the cheapest live model; `smart` falls back to `economic` when analyzer confidence is below `minConfidence`.
- Analyzer signals `complexity`, `confidence`, and `estInputTokens`, exposed in the routing preview.
- Admin API: `PUT /admin/config` now also accepts `auth`, `probe`, `failover`, `sessionAffinity`, and `virtualModels` (full replacement), with secret masking and atomic writes.
- Admin API: `DELETE /admin/providers/:name/keys/:id` for key-level removal.
- `/admin/usage` returns a `byRoute` breakdown alongside the existing provider/model/key dimensions.
- Dashboard: error rate, failover and attempt cards, routing destination table, virtual-model editor, key management, and settings forms for probe, failover and session affinity.
- Dashboard: responsive table scrolling, mobile navigation, keyboard focus rings, semantic error-rate colors, and a two-column overview.
- Demo GIF and dashboard screenshots in the README.
- `Dockerfile` (non-root, read-only config mount, `/data` volume).
- `npm run check` syntax validation, wired into CI.
- Structured logs on every `PUT /admin/config` branch, including error and stack details.
- `examples/` with Claude Code, Cursor, OpenAI SDK, LangChain, and Ollama guides.
- `CONTRIBUTING.md`, `ROADMAP.md`, issue templates, and this changelog.

### Changed

- README media uses absolute raw GitHub URLs so images render on both GitHub and npm.

## [0.2.0]

### Added

- Built-in virtual models `shunter/auto`, `shunter/cheap`, and `shunter/best`, injected even when `virtualModels` is omitted.
- Admin dashboard tabs for overview, usage, providers, routing, and settings.
- Usage tracking with token totals, cache-hit rate, time buckets, and per-provider/model/key breakdowns.
- Health probing, key-pool failover, session affinity, and streaming usage accounting.
- OpenAI and Anthropic protocol translation for chat requests, streams, and errors.
- 42 provider presets covering global, China, and local runtimes.

## [0.1.0]

- Initial public release: OpenAI/Anthropic-compatible gateway with pinned routing, key pools, and failover.
