# Changelog

All notable changes to this repository will be documented in this file.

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
