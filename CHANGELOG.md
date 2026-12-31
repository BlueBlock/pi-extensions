# Changelog

All notable changes to this repository will be documented in this file.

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
