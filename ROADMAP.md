# Roadmap

This is a direction, not a promise. No dates. Items move up when someone needs them and sends a PR.

## Now

- Publish `v0.3.0` to npm and cut a GitHub release with the dashboard demo.
- Keep provider presets current; add new Anthropic-compatible and OpenAI-compatible endpoints as they appear.
- Harden the routing preview with saved examples and shareable links.

## Next

- Evaluation harness in the dashboard: run a prompt against N candidates, score cost/latency/quality, promote a winner to `capabilityTable`.
- Benchmark sync: more sources, per-signal scores, and a diff view before applying changes.
- Observability: optional OpenTelemetry metrics/traces for requests, attempts, and failovers.
- Config validation endpoint that returns human-readable errors before writing to disk.
- Helm chart and a hardened container profile.

## Later

- Docs site with per-provider setup pages generated from presets.
- Budget-aware routing: per-key spend ceilings and daily caps.
- Prompt caching controls surfaced as routing constraints.
- Multi-tenant client keys with per-key model allowlists.

## Non-goals

- Training or hosting models.
- Storing prompts or completions beyond usage counters.
- Becoming a billing system or a full API management platform.

Have a use case that is not listed? Open a feature request with the workload you are trying to route.
