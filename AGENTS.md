# AGENTS.md — Architecture Map (`pi-extensions`)

Zero-dependency ESM monorepo of Pi coding agent / PiChamber (`pichamber.apiVersion: 1`) extensions.

## Layout

- `package.json` — Root Pi package manifest declaring all 8 extension entrypoints under `pi.extensions`.
- `scripts/test.mjs` — Cross-platform syntax check, manifest check, offline-panel CDN check, and `node --test` runner (`npm test`).
- `extensions/empty-assistant-guard/` — Zero-token `context` / `turn_end` guard stripping empty assistant turns and aborting loops after 2 consecutive empties.
- `extensions/pi-coding-guard/` — Zero-token, panel-free coding reliability guard (`lib/guard.js`): `edit`-mismatch nearest-lines rescue, noisy shell output compactor, and opt-in `agent_before_settle` verify gate.
- `extensions/pi-skill-adapter/` — Zero-token, panel-free on-demand skill auditor & converter (`lib/adapter.js`): audits prompt-token overhead, non-Pi tools, and broken refs (`/audit-skills`), and converts non-Pi `SKILL.md` files into Pi-native skills (`/adapt-skill`).
- `extensions/pi-context-budget/` — Context-window breakdown (`char/4`), rail panel, composer pill, and async `/compact` helper.
- `extensions/pi-decision-capture/` — Structured ADR, Deferred/Won't-Do, and `AGENTS.md` rule capture form, chat card, and `.pi/decisions` writer.
- `extensions/pi-live-reviewer/` — Async shadow code reviewer on a second model/GPU (`lib/diff.js`, `lib/languages.js`, `lib/metrics.js`, `lib/queue.js`, `lib/reviewer.js`, `lib/spawn.js`, `lib/panel-html.js`).
- `extensions/pi-model-compare/` — Side-by-side prompt A/B panel for 2–4 models (`lib/compare.js`, `lib/spawn.js`, `lib/panel-html.js`).
- `extensions/pi-worktree-bakeoff/` — Isolated detached git worktree two-model coding bakeoff (`lib/bakeoff.js`, `lib/worktree.js`, `lib/spawn.js`, `lib/panel-html.js`).

## Engineering Invariants

- Pure Node.js ESM (`node:*` built-ins only); zero npm runtime dependencies.
- All PiChamber panel HTML stays strictly offline (zero `http://` / `https://` URLs) and well under PiChamber's 256 KB panel limit.
- Every `pichamber.form` field uses `initial` (never `defaultValue`).
- Child `pi` spawns use `lib/spawn.js` (`resolvePiSpawnSpec` + `spawnPiChild` + `killProcessTree`), supporting `ELECTRON_RUN_AS_NODE=1` on clean Windows hosts without system `node` on `PATH`.
- Every extension works in both PiChamber and plain Pi CLI (`globalThis.pichamber === undefined`).
- Run `npm test` before committing or opening a PR.

## Release & npm Publishing

- Publish strictly as the single root pack `@blueblock/pi-extensions` (do not publish sub-packages individually — PiChamber provides per-extension toggles under one package).
- Official npm releases publish automatically via `.github/workflows/publish-npm.yml` (GitHub Actions OIDC Trusted Publishing with `--provenance`, `NPM_PUBLISH_ENABLED=true`, bypass-2FA tokens disallowed) whenever a GitHub Release matching `v<package.json version>` is published; never run manual `npm publish`.
- Skip cutting a release for docs/metadata-only commits; let them roll into the next functional release.
