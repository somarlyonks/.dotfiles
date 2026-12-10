# Extensions

## from mitsuhiko/agent-stuff

These extensions are copied from [mitsuhiko/agent-stuff](https://github.com/mitsuhiko/agent-stuff)@[0865c84](https://github.com/mitsuhiko/agent-stuff/tree/0865c849befd2021490679f96a8dee58c84ac857)

- session-breakdown

## hand-crafted

- context-breakdown
- english-coach
- model-theme
- working-message
- zed-links

## dependants

The tps in `working-message` is derived from [gsanhueza/pi-token-speed](https://github.com/gsanhueza/pi-token-speed).

`shared/` holds code imported by extensions but is not loaded as one itself (no `index.ts`). `shared/model-profiles.ts` is the model registry used by `model-theme` (accent + animation) and `working-message` (wording).
