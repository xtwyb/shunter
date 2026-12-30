## What and why

<!-- Describe the problem and the change. Link related issues. -->

## Scope

- [ ] Routing / strategy
- [ ] Providers / presets
- [ ] Protocol translation
- [ ] Admin API / dashboard
- [ ] Docs / examples
- [ ] Build / CI

## Verification

- [ ] `npm run check` passes
- [ ] `npm test` passes
- [ ] Behavior change is covered by a test
- [ ] `README.md`, `README.zh-CN.md`, and `config.example.json` updated when needed

## Safety

- [ ] No `config.json`, real API keys, internal hostnames, or usage data in the diff
- [ ] New config fields are validated in `src/config.js`
- [ ] No new runtime dependencies
