# AGENTS.md — Architecture Map (`pi-extensions`)

Zero-runtime-dependency Direct TypeScript (`.ts`) ESM monorepo of Pi coding agent / PiChamber (`pichamber.apiVersion: 1`) extensions.

## Layout

- `package.json` — Root Pi package manifest (`@blueblock/pi-extensions`) declaring all 8 `.ts` extension entrypoints under `pi.extensions` (zero `dependencies`; `typescript` & `@types/node` in `devDependencies` only).
- `tsconfig.json` — Strict `noEmit` TypeScript config (`strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`) guaranteeing native execution on Node `>=22.18.0`, Pi CLI, and PiChamber without a build step.
- `types/pi-extensions.d.ts` — Shared ambient contracts for Pi SDK hooks, PiChamber API v1 (`control`, `panel`, `card`, `form`, `choose`), and cross-extension `pi.events` payloads (ambient so individual extension folders need zero `../../` imports).
- `scripts/test.mjs` — Cross-platform syntax check, stray-`.js` guard, manifest check, offline-panel CDN/size check, 3-way `spawn.ts` parity check, and `node --test` runner (`npm test`).
- `extensions/empty-assistant-guard/` — Zero-token `context` / `turn_end` guard stripping empty assistant turns and aborting loops after 2 consecutive empties (`index.ts`).
- `extensions/pi-coding-guard/` — Zero-token, panel-free coding reliability guard (`lib/guard.ts`): default shell timeouts (`90s`/`240s`) + timeout rescue hints, `edit`-mismatch nearest-lines rescue, noisy shell output compactor, and opt-in `agent_before_settle` verify gate.
- `extensions/pi-skill-adapter/` — Zero-token, panel-free on-demand skill auditor & converter (`lib/adapter.ts`): audits prompt-token overhead, non-Pi tools, frontmatter directives, and broken refs across 10+ harnesses (`/audit-skills`), and converts external skills into Pi-native `SKILL.md` files (`/adapt-skill`).
- `extensions/pi-context-budget/` — Context-window breakdown (`char/4`), rail panel, composer pill, and async `/compact` helper (`lib/budget.ts`).
- `extensions/pi-decision-capture/` — Structured ADR, Deferred/Won't-Do, and `AGENTS.md` rule capture form, chat card, and `.pi/decisions` writer (`lib/decision.ts`).
- `extensions/pi-live-reviewer/` — Async shadow code reviewer on a second model/GPU (`lib/diff.ts`, `lib/languages.ts`, `lib/metrics.ts`, `lib/queue.ts`, `lib/reviewer.ts`, `lib/spawn.ts`, `lib/panel-html.ts`).
- `extensions/pi-model-compare/` — Side-by-side prompt A/B panel for 2–4 models (`lib/compare.ts`, `lib/spawn.ts`, `lib/panel-html.ts`).
- `extensions/pi-worktree-bakeoff/` — Isolated detached git worktree two-model coding bakeoff (`lib/bakeoff.ts`, `lib/worktree.ts`, `lib/spawn.ts`, `lib/panel-html.ts`).

## Engineering Invariants

- Direct erasable-syntax TypeScript ESM (`node:*` built-ins only; zero runtime npm dependencies; no `dist/` build step). Use `import type` for type-only imports (`verbatimModuleSyntax`), explicit `.ts` relative extensions, and no `enum`/`namespace`/parameter-properties (`erasableSyntaxOnly`).
- Individual extension folders remain 100% standalone (never add runtime `../../` imports outside `extensions/<name>/`).
- All PiChamber panel HTML stays strictly offline (zero `http://` / `https://` URLs) and well under PiChamber's 256 KB panel limit.
- Every `pichamber.form` field uses `initial` (never `defaultValue`, enforced both by `types/pi-extensions.d.ts` and `scripts/test.mjs`).
- Child `pi` spawns use `lib/spawn.ts` (`resolvePiSpawnSpec` + `spawnPiChild` + `killProcessTree`), supporting `ELECTRON_RUN_AS_NODE=1` on clean Windows hosts without system `node` on `PATH`.
- Every extension works in both PiChamber and plain Pi CLI (`globalThis.pichamber === undefined`).
- Run `npm run typecheck && npm test` before committing or opening a PR.

## Release & npm Publishing

- Publish strictly as the single root pack `@blueblock/pi-extensions` (do not publish sub-packages individually — PiChamber provides per-extension toggles under one package).
- Official npm releases publish automatically via `.github/workflows/publish-npm.yml` (GitHub Actions OIDC Trusted Publishing with `--provenance`, `NPM_PUBLISH_ENABLED=true`, bypass-2FA tokens disallowed) whenever a GitHub Release matching `v<package.json version>` is published; never run manual `npm publish`.
- Skip cutting a release for docs/metadata-only commits; let them roll into the next functional release.
