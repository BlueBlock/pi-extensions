# Changelog

All notable changes to this repository will be documented in this file.

## [2.1.0] - 2027-01-01

### Shell Timeout Guardrails & AbortSignal Race Review Rule

- **`pi-coding-guard` (`2.1.0`):**
  - **Default shell timeout injection (`tool_call` on `bash`/`powershell`):** Injects **`90s`** for normal commands/unit tests and **`240s`** for known slow package-install, native-build, or container commands (`npm`/`pnpm`/`yarn`/`bun` install/build, `dotnet build`/`publish`, `cargo build`, `docker build`, `pip install`, `cmake`, `msbuild`, command-position `make`, etc.) whenever the model omits `timeout` (`undefined`/`null`), while always preserving any explicit `timeout` supplied by the model or user. Never throws from `tool_call` (fail-safe against non-extensible inputs).
  - **Timeout overrides:** Configurable via `PI_CODING_GUARD_SHELL_TIMEOUT_SEC` (`5..3600`, or `0`/`off` to disable) and runtime `/coding-guard timeout <sec|off|default>`.
  - **Timeout rescue hint (`tool_result`):** When a `bash`/`powershell` command fails due to timeout (`Command timed out after <N> seconds` / `timeout:<N>` / `ETIMEDOUT` with `isError: true`), appends a concise diagnostic hint pointing to hung tests/loops, unclosed timers/handles/sockets, interactive stdin prompts, or pre-aborted `AbortSignal` listener races (composable with >10 KB log compaction and idempotent).
- **`pi-live-reviewer` (`2.1.0`):**
  - **TypeScript / JS `AbortSignal` race check (`lib/languages.ts`):** Added a high-signal rule flagging `signal.addEventListener("abort", ...)` registered without checking `if (signal?.aborted)` first (or deferring work via microtasks after `abort()` already fired, leaving promises permanently unsettled). Zero extra coder prompt tokens.

## [2.0.0] - 2027-01-01

### Direct TypeScript Migration (`*.ts`, Zero Runtime Dependencies)

- **Migrated all 8 extensions (34 source & test files) to strict, direct erasable-syntax TypeScript (`.ts`):**
  - Runs natively in Pi CLI, PiChamber, and Node.js `>=22.18.0` without any `dist/` build step or runtime npm dependencies (`typescript` and `@types/node` are `devDependencies` only, never shipped in the published package).
  - Added strict `tsconfig.json` (`strict: true`, `noImplicitAny: true`, `noUnusedLocals: true`, `noUnusedParameters: true`, `erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, `noEmit: true`).
  - Added shared ambient contracts in `types/pi-extensions.d.ts` covering Pi SDK hooks, PiChamber API v1 (`control` icon allowlist, `form` forbidding `defaultValue`, `panel`, `card`, `choose`), and typed cross-extension `pi.events` channels (`pi-decision-capture:open`, `pi-live-reviewer:model`, `pi-live-reviewer:query-model`) — while keeping every `extensions/<name>/` folder 100% standalone with zero `../../` runtime imports.
  - Updated `scripts/test.mjs`, `.github/workflows/ci.yml`, and `.github/workflows/publish-npm.yml` to enforce `npm run typecheck`, zero stray `.js` files under `extensions/`, 3-way `lib/spawn.ts` parity, and all 71 unit/integration tests across Ubuntu, Windows, and macOS (Node 22 & 24).

### Breaking Changes

- **Entrypoint filenames changed (`index.js` → `index.ts`):** Users who install the full pack (`pi install npm:@blueblock/pi-extensions` or via PiChamber Browse) upgrade seamlessly. Users with selective `settings.json` filters pinning individual paths should update `extensions/<name>/index.js` → `extensions/<name>/index.ts`.
- **Minimum Node.js version:** Raised `engines.node` from `>=20` to `>=22.18.0` for native erasable TypeScript execution.

## [1.2.0] - 2027-01-01

### Two New Zero-Token Extensions & Major Reviewer/Bakeoff Upgrades

- **New `pi-coding-guard` (`1.0.0`):**
  - Zero-prompt-token, panel-free coding reliability guard (`coding-guard` composer menu pill with `shield-check` icon; 0 LLM tools, 0 rail panels).
  - **Edit-mismatch nearest-lines rescue:** When `edit` fails on whitespace/line drift (including multi-edit arrays), identifies the first failing `oldText`, skips binary/oversized files, and appends a bounded numbered snippet directly to the tool error.
  - **KV-cache-friendly shell log compactor:** Compacts `bash`/`powershell` outputs exceeding 10 KB while preserving head, highlighted error/failure/warning lines, and tail.
  - **Opt-in `agent_before_settle` deterministic verify gate:** Loads `.pi/verify.json` or auto-detects lightweight checks (Node, .NET, Rust, Go, Python), toggled via `/coding-guard verify on|off`, `/coding-guard-verify-toggle`, or `PI_CODING_GUARD_VERIFY=1`, bounded to 2 consecutive retries per user turn with cross-platform process-tree abort on timeout or `session_shutdown`.
- **New `pi-skill-adapter` (`1.0.0`):**
  - Zero-prompt-token, panel-free on-demand skill auditor and converter (0 LLM tools, 0 rail panels).
  - **`/audit-skills`:** Recursively scans Pi (`~/.pi/agent/skills`, `.pi/skills`), shared `.agents`, and major external harness skill roots (Claude Code, OpenAI Codex CLI, Cursor, Gemini CLI / Antigravity, GitHub Copilot / VS Code, OpenCode, Windsurf, Cline, and Roo Code — user + project, deduplicating symlinks and identical paths), estimating per-turn baseline system-prompt token cost and flagging non-Pi tool names, non-Pi frontmatter directives, missing descriptions, and broken cross-references.
  - **`/adapt-skill [name-or-path]` & `/adapt-skill-apply <id>`:** Rewrites non-Pi tool references across all supported harnesses (matching backticked PascalCase Claude tools without mangling plain English prose), strips/annotates non-Pi frontmatter directives (`context`, `allowed-tools`, `hooks`, `globs`, `alwaysApply`, `applyTo`, etc.), supports `disable-model-invocation: true` (0 baseline prompt tokens), contracts local home-directory paths to `~` in generated comments, and requires preview + confirmation in both PiChamber and plain Pi CLI.
- **`pi-live-reviewer` (`1.2.0`):**
  - **Cross-family auto-pick & model-rotation resilience:** Prioritizes separate-provider + different-family reviewer models (`extractModelFamily`), adds an explicit **`Auto (separate provider / family)`** option in **Configure…**, and automatically falls back to an available separate-provider model if a saved `reviewerModel` disappears from `modelRegistry`.
  - **Strict auto-send mode & tightened language rules:** Added `autoSend: 'critical_and_warning'` alongside `critical_only` and `off` (with severity-accurate message headers), and tightened C# and TypeScript/JS lifecycle/security checklists in `lib/languages.js`.
  - **Incremental follow-up diffing:** Automatic `turn_end` working reviews send only files whose diff changed since the prior completed review while preserving open findings on unchanged files (handling `# Omitted/Skipped Files` footers and focus-file reordering cleanly, and resetting automatically on branch/scope/config/rule changes or `/live-review clear`); manual `/live-review-now` and `/live-review-branch` always send full diffs.
  - **Local defect ledger & rule promotion:** Logs anonymized defect metadata to `~/.pi/agent/metrics/reviewer-findings.jsonl` (`PI_LIVE_REVIEWER_METRICS=0` to opt out) with `/live-review-stats [days]` (`/live-review stats`), and wires `/live-review-promote <id>` + panel **Promote to rule** directly into `pi-decision-capture` via `pi.events` (`pi-decision-capture:open`).
- **`pi-worktree-bakeoff` (`1.2.0`):**
  - Added same-model **Config A/B** form fields (`profileB`: `same` | `no-mcp` | `no-skills` | `no-context-files` | `clean-minimal`, and `extraPromptB`: `--append-system-prompt`) within PiChamber's 12-field form limit (11 fields), and ignored literal `"auto"` in `live-reviewer-config.json` during `/bakeoff-judge` fallback resolution.
- **Packaging & contract checks (`scripts/test.mjs`):**
  - Updated root `@blueblock/pi-extensions` manifest to declare all 8 extensions, normalized sub-package names to match folder names, and enforced `pkg.name === dirName` in `scripts/test.mjs`.

## [1.1.2] - 2026-12-31

### PiChamber Host Icon Contract Fixes

- **`pi-context-budget` (`1.1.2`):**
  - Updated `ctx-budget` composer `pichamber.control` icon from `'gauge'` (ignored by PiChamber's 8-icon `PLUGIN_ICONS` allowlist, leaving `iconOnly` disabled on narrow footers) to **`'brain'`** so narrow `1280×800` desktop/laptop footers reliably compact to an icon-only pill.
  - Updated `Context Budget` rail panel icon from `'gauge'` (absent from PiChamber's `iconSpriteData`, silently falling back to `'puzzle'`) to **`'pie-chart'`**.
- **`pi-model-compare` (`1.1.1`):**
  - Updated `Model Compare` rail panel icon from `'scales'` (absent from PiChamber's `iconSpriteData`, silently falling back to `'puzzle'`) to **`'layout-column'`**.
- **Contract checks (`scripts/test.mjs`):**
  - Enforced PiChamber's 8-icon composer control allowlist (`artboard`, `robot-2`, `puzzle`, `lightbulb`, `shield-check`, `eye`, `brain`, `search`) across all `pichamber.control(...)` registrations so unsupported or omitted control icons fail CI immediately.

## [1.1.1] - 2026-12-31

### Fixes & Packaging

- **`pi-context-budget` (`1.1.1`):**
  - Added `icon: 'gauge'` to the `ctx-budget` composer `pichamber.control` registration (matching the `Context Budget` panel icon) so PiChamber's compact footer (`ControlPills`) shrinks it cleanly to a 24px gauge pill on narrow desktop/laptop viewports instead of clipping text or pushing trailing pills behind the send button / right rail.
  - Added unit test coverage asserting the `ctx-budget` control payload includes `icon: 'gauge'` across both unknown-window (`Context`) and percentage (`% ctx`) states.
- **Documentation & npm packaging:**
  - Included per-extension `README.md` files for all 6 extensions, a recommended PiChamber Command Triggers guide, `publishConfig` / `files` metadata, and a GitHub Actions OIDC trusted-publishing workflow (`.github/workflows/publish-npm.yml`).

## [1.1.0] - 2026-12-31

### Feature Upgrades Across All Extensions

- **`pi-live-reviewer` (`1.1.0`):**
  - Added **Review Scope Switcher** (`working` / `staged` / `branch` vs base auto-detecting `origin/HEAD`, `main`, or `master`), `/live-review-scope`, and **Review branch (Pre-PR)** (`/live-review-branch`) in the composer menu and panel toolbar.
  - Upgraded **Configure…** with a prioritized model dropdown (separate-provider models listed first + optional custom override) and configurable reviewer `--thinking` level (`default` / `off` / `low` / `medium` / `high`).
  - Upgraded Critical chat cards to clickable `items` blocks opening the Live Reviewer panel directly at the selected finding's detail view (`pichamber.onItem`) with syntax-colored diff hunks, `New` / `Still open` delta badges, collapsible `Resolved since last review ✓` list, **Draft in composer** (`/live-review-draft`), and **Suppress in repo rules** (`/live-review-suppress`).
  - Streamed live `read_only_tools` inspection steps (`tool_execution_start` / `tool_execution_end`) into the panel and registered a native `pi-live-reviewer` message renderer (`pi.registerMessageRenderer`).
  - Expanded built-in toggleable rule packs from 6 to **10** (adding **Docker / CI / IaC**, **SQL / Migrations**, **C / C++**, and **Bash / Shell** — still zero extra tokens unless matching files appear in the diff).
  - Broadcast reviewer model selection over `pi.events` for cross-extension Judge reuse and reported child usage to Pi's session ledger.
- **`pi-worktree-bakeoff` (`1.1.0`):**
  - Added optional **worktree dependency bootstrap** (`link-deps`: Windows junctions / POSIX symlinks for existing top-level `node_modules` / `.venv`, excluded from `git add -A` diff capture and safely unlinked prior to worktree removal so host dependencies are never modified or deleted) plus repo-local `.pi/bakeoff.json` (`setupCmd`, `verifyCmd`, `bootstrap`, `linkDirs`).
  - Added **dirty working-tree snapshot base** using anonymous `git stash create` commits so both worktrees can include tracked uncommitted edits without touching the working tree or stash stack.
  - Added **Judge A vs B** (`/bakeoff-judge`, automatically reusing `pi-live-reviewer`'s model over `pi.events` when available) and **Capture Winner as ADR** (`/bakeoff-capture-adr`, handing off pre-filled ADR fields to `pi-decision-capture`).
  - Added model dropdowns, per-contender `--thinking` levels (supporting same-model thinking bakeoffs), per-file diff tabs, list-then-detail full-width inspection (`pichamber.onItem`), persisted chat summary cards (`pichamber.card`), and dead-PID orphan worktree cleanup on `session_start` and `/bakeoff cleanup`.
- **`pi-model-compare` (`1.1.0`):**
  - Added model dropdown slots (2–4 models) with per-slot `--thinking`, **Blind A/B mode** (masking model names as `Candidate 1..N` until **Reveal & Pick Winner** via `/compare-reveal`), **Copy**, **Load into composer** (`/compare-load-composer`), and optional **Judge summary** (`/compare-judge`).
- **`pi-context-budget` (`1.1.0`):**
  - Added **Top 5 Context Hogs** table (correlating `toolCall` arguments to largest tool results), **KV cache efficiency** hit-rate row (`cacheRead` vs `input + cacheWrite`), and quick compaction presets in `/context-compact`.
- **`pi-decision-capture` (`1.1.0`):**
  - Added auto-numbered ADRs (`0001-<slug>.md`, safely ignoring `YYYY-MM-DD-*` dated decision files), **1-click Append to `AGENTS.md`** (`/capture-append-agents`, under `## Decisions & Rules`), `/capture list` scanning `.pi/decisions/*.md` with reopenable `/capture-edit`, and `pi.events` (`pi-decision-capture:open`) pre-filled handoff listener.
- **`empty-assistant-guard` (`1.1.0`):**
  - Normalized sub-package `package.json` `"name"` to `"empty-assistant-guard"` to match its folder name and sibling packages.
- **Cross-cutting (`lib/spawn.js`):**
  - Reported completed child-process token spend via `reportChildUsage` (`pi.appendUsage` / `ctx.sessionManager.appendUsage`) across `pi-live-reviewer`, `pi-worktree-bakeoff`, and `pi-model-compare`.

## [1.0.4] - 2026-12-30

### Security & Bug Fixes Across All 6 Extensions

- **`pi-live-reviewer` (1.0.7):**
  - Added default-on sensitive-file exclusion (`isSensitiveDiffPath` in `lib/diff.js`) so `.env`, `.env.*` (except safe templates like `.env.example`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, SSH private keys (`id_rsa`, `id_ed25519*`), `credentials.json`, `.npmrc`, `.netrc`, and `secrets.*` are never read from disk or shipped to external reviewer models (including quoted git diff paths and renames from sensitive files), recording them under `# Omitted/Skipped Files` and skipping reviewer calls when only skipped/sensitive files changed.
  - Fixed `applyPiJsonEvent` in `lib/reviewer.js` to accumulate (`+=`) multi-turn token usage in `read_only_tools` mode instead of overwriting earlier turns.
  - Preserved `Auto-sent` badge state across follow-up reviews via `AutoSteerGuard.autoSentFingerprints` and awaited process-tree termination on abort/timeout.
- **`pi-context-budget` (1.0.1):**
  - Fixed active tool and MCP schema accounting by intersecting `pi.getActiveTools()` with `pi.getAllTools()` (retaining legacy `ctx.getActiveTools()` fallback), classifying MCP tools via both `tool.namespace` and name patterns, and counting `parameters` + `promptGuidelines`.
  - Subscribed to `session_compact_failed` so aborted or failed compactions reset `compactState` (`idle` / `failed`) instead of leaving the Compact button disabled.
- **Child-spawning extensions (`pi-live-reviewer` 1.0.7, `pi-worktree-bakeoff` 1.0.2, `pi-model-compare` 1.0.3):**
  - Appended `-e builtin:llama.cpp` alongside `--no-extensions` when targeting `llama.cpp/*` models, injected `PI_EXTENSION_CHILD=1` as a recursion guard, and unified `killProcessTree` (checking `exitCode !== null || signalCode !== null` without short-circuiting on `child.killed`) across all three `lib/spawn.js` modules.
- **`pi-model-compare` (1.0.3):**
  - Wired `AbortController` + tracked child cleanup into `session_shutdown` and added `/compare-cancel` plus a panel **Cancel** button.
  - Throttled progress panel sync (`200ms`), bounded worst-case panel payloads (`compactComparePanelData`), streamed live partial output inside working cards, added the missing **Stacked** layout toggle button, and upgraded `compare-use-model` to switch models directly via `pi.setModel(...)`.
- **`pi-decision-capture` (1.0.2):**
  - Persisted captured/edited decisions via `pi.appendEntry('pi-decision-capture', ...)` and rehydrated on `session_start` / `session_tree` so Edit/Save buttons survive session reloads.
  - Prevented silent same-day `.pi/decisions/` overwrites using atomic exclusive writes (`wx`) with `-2`/`-3` disambiguation for new decisions while updating an already-saved decision's own file in place on re-save.
- **`empty-assistant-guard` (1.0.2):**
  - Distinguished `stopReason: 'error' | 'aborted'` / `errorMessage` turns from local-model empty-finish spin loops (still stripping empty error shells from outgoing context without triggering spin aborts).
  - Added conservative detection for lone control/template tokens (`<|im_end|>`, `<|eot_id|>`, `</s>`, empty `<think></think>`) when `output <= 4` and no tool calls or non-text blocks exist.
  - Added a zero-prompt-token `/empty-guard` status command reporting session strip and abort stats.

### CI & Contract Guardrails

- Added `macos-latest` to the GitHub Actions CI matrix (Ubuntu, Windows, macOS across Node 22 & 24).
- Expanded `scripts/test.mjs` to enforce `< 256 KB` worst-case panel payloads, zero `defaultValue` form keys, PiChamber ID/command constraints, exact shared `lib/spawn.js` parity across all three spawners, and root/sub-package manifest consistency.

## [1.0.3] - 2026-12-30

- Canonicalized `cwd`, `gitRoot`, and absolute `touchedFiles` via `fs.realpath` in `pi-live-reviewer/lib/diff.js` so focus-file prioritization works reliably across Windows 8.3 short paths (`RUNNER~1`) and POSIX/macOS symlinks (`/var` → `/private/var`).

## [1.0.2] - 2026-12-30

- **`pi-live-reviewer` (1.0.6):**
  - Fixed untracked subdirectory diff collection in `lib/diff.js` by passing `-uall` to `git status --porcelain=v1 -z` (with subdirectory `cwd` path normalization and a `.gitignore`-aware touched-file fallback), so files created inside brand-new untracked folders trigger automatic reviews immediately before `git add`.
  - Fixed `formatCliStatus` in `lib/reviewer.js` to display `Live Review: ready (...)` when `reviewCount === 0`, reserving `clean` for completed reviews with zero active findings.
  - Added real-git nested untracked subdirectory and status-text regression tests.

## [1.0.1] - 2026-12-30

- Fixed cross-platform executable basename parsing in `lib/spawn.js` across `pi-live-reviewer`, `pi-worktree-bakeoff`, and `pi-model-compare` so Windows paths normalize cleanly on POSIX hosts.
- Fixed git worktree integration test line-ending determinism when `core.autocrlf=true` on Windows runners.
- Upgraded GitHub Actions CI to Node 24 actions (`actions/checkout@v7.0.1`, `actions/setup-node@v7.2.0`), passing 4/4 across Ubuntu & Windows (Node 22 & 24).

## [1.0.0] - 2026-12-30

Initial public release bundling 6 zero-dependency Pi / PiChamber extensions:

- **`pi-live-reviewer` (1.0.5):** Autonomous over-the-shoulder shadow code reviewer on a second model/GPU with auto-enable on separate providers, `autoSend: critical_only` default with loop guardrails, 64 KB diff cap, composer `menu` pill, Critical-only chat card with 1-click **Open Live Reviewer**, toggleable C# / Rust / TypeScript / PowerShell / Python / Go checklists, optional `.pi/live-reviewer-rules.md`, and clean Electron-as-Node Windows spawning.
- **`pi-worktree-bakeoff` (1.0.1):** Isolated two-model full-tool coding bakeoff in temporary detached git worktrees with auto-parallel/sequential scheduling, live tool telemetry, verification command execution, side-by-side diffs, branch/patch winner apply, Electron-as-Node spawning, and guaranteed cleanup.
- **`pi-model-compare` (1.0.2):** Side-by-side prompt A/B panel for 2–4 models (sequential and `--no-tools` by default) with Windows/Electron-safe child spawning and stdin prompt piping.
- **`pi-context-budget` (1.0.0):** Estimated context-window breakdown, threshold warnings, composer pill, rail panel, and async custom-instruction compaction helper.
- **`empty-assistant-guard` (1.0.1):** Zero-token guard stripping empty 0-token/unknown-finish assistant turns and stopping empty spin loops after 2 consecutive empties.
- **`pi-decision-capture` (1.0.1):** Structured ADR, Deferred/Won't-Do, and `AGENTS.md` rule capture form, chat card, and `.pi/decisions` saver.
