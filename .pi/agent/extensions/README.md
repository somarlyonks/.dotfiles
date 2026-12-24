# Extensions

## vendored

- session-breakdown - from [mitsuhiko/agent-stuff](https://github.com/mitsuhiko/agent-stuff)@[0865c84](https://github.com/mitsuhiko/agent-stuff/tree/0865c849befd2021490679f96a8dee58c84ac857)
- tool-call-markers — `@pi-kaush/pi-tool-call-markers` 0.3.28 (MIT), merged into one file

## hand-crafted

- context-breakdown
- english-coach
- model-theme
- review-loop
- stream-output
- working-message
- zed-links

## dependants

`shared/` holds code imported by extensions but is not loaded as one itself (no `index.ts`). `shared/model-profiles.ts` is the model registry used by `model-theme` (accent + animation) and `working-message` (wording).
