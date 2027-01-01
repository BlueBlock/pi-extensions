# Pi Extensions

[![CI](https://github.com/BlueBlock/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/BlueBlock/pi-extensions/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40blueblock%2Fpi-extensions)](https://www.npmjs.com/package/@blueblock/pi-extensions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Zero-dependency extensions for the [Pi coding agent](https://github.com/earendil-works/pi) and PiChamber (`pichamber.apiVersion: 1`). Every extension works in both **PiChamber** (panels, composer controls, forms, and chat cards) and **plain Pi CLI**, uses pure Node.js ESM with zero runtime npm packages, and keeps all UI assets 100% offline with zero telemetry.

## Included Extensions

All 8 extensions together register **4 PiChamber rail panels**, fitting PiChamber's 4-panel rail without overflow:

| Extension | Commands | Rail Panel | Summary |
| :--- | :--- | :---: | :--- |
| **[`pi-live-reviewer`](extensions/pi-live-reviewer)** | `/live-review`, `/live-review-branch`, `/live-review-rules`, `/live-review-stats`, `/live-review-promote` | Yes | Async shadow + Pre-PR branch code reviewer on a second model/GPU with cross-family auto-pick across model rotations, local defect ledger, Critical / Crit+Warn self-healing, diff-hunk cards, rule promotion, and 10 toggleable language checklists |
| **[`pi-worktree-bakeoff`](extensions/pi-worktree-bakeoff)** | `/bakeoff`, `/bakeoff-judge`, `/bakeoff-capture-adr` | Yes | Two-model, `--thinking`, or same-model Config A/B coding bakeoff in isolated git worktrees with dep-link bootstrap, dirty snapshot base, per-file diff tabs, Judge A vs B, ADR handoff, and orphan cleanup |
| **[`pi-model-compare`](extensions/pi-model-compare)** | `/compare`, `/compare-reveal`, `/compare-judge`, `/compare-cancel` | Yes | Side-by-side prompt A/B panel for 2–4 models with dropdowns, `--thinking`, Blind A/B mode, Copy/Load-into-composer, Judge summary, and direct `/model` switching |
| **[`pi-context-budget`](extensions/pi-context-budget)** | `/context`, `/context-compact` | Yes | Context-window breakdown (`char/4`), KV cache hit efficiency, Top 5 Context Hogs, threshold warning, composer pill, and quick-preset async `/compact` helper |
| **[`pi-coding-guard`](extensions/pi-coding-guard)** | `/coding-guard`, `/coding-guard-verify-toggle`, `/coding-guard-run` | No | Zero-token coding reliability guard: `edit`-mismatch nearest-lines rescue, KV-cache-friendly noisy shell log compactor, and opt-in `agent_before_settle` deterministic verify gate |
| **[`pi-skill-adapter`](extensions/pi-skill-adapter)** | `/audit-skills`, `/adapt-skill` | No | Zero-token on-demand skill auditor & converter: audits prompt-token bloat, non-Pi tools, frontmatter directives, and broken refs across Claude Code, Codex CLI, Cursor, Gemini, Copilot, OpenCode, Windsurf, Cline & Roo, and converts skills into clean Pi-native `SKILL.md` files |
| **[`empty-assistant-guard`](extensions/empty-assistant-guard)** | `/empty-guard` *(automatic)* | No | Zero-token reliability guard that strips empty/stray-token assistant turns (protecting local KV cache) and aborts spin loops after 2 consecutive empties without misattributing HTTP errors |
| **[`pi-decision-capture`](extensions/pi-decision-capture)** | `/capture`, `/capture list` | No | Auto-numbered ADR (`0001-*.md`), Deferred/Won't-Do, and `AGENTS.md` rule capture form with reload persistence, 1-click `AGENTS.md` append, and `.pi/decisions` browser |

---

## Installation

### Option 1: Install from PiChamber Browse or npm (recommended)

In **PiChamber**, open **Settings → Extensions & Plugins → Browse → Enhanced for PiChamber**, select **`@blueblock/pi-extensions`**, and click **Install**. Once installed, PiChamber lists all 8 extensions individually under **Pi extensions** with per-extension global and per-project On/Off toggles and 1-click updates.

Via **Pi CLI**:

```bash
pi install npm:@blueblock/pi-extensions
```

To pin a specific version:

```bash
pi install npm:@blueblock/pi-extensions@1.2.0
```

### Option 2: Install directly from GitHub

```bash
pi install git:github.com/BlueBlock/pi-extensions
```

To pin a specific release tag or commit:

```bash
pi install git:github.com/BlueBlock/pi-extensions@v1.2.0
```

### Option 3: Install only specific extensions (selective `settings.json` filter)

If you only want `pi-live-reviewer` (or any subset) on the Pi CLI, add a filtered package entry to `~/.pi/agent/settings.json` (either `npm:@blueblock/pi-extensions` or `git:github.com/BlueBlock/pi-extensions`):

```json
{
  "packages": [
    {
      "source": "npm:@blueblock/pi-extensions",
      "extensions": [
        "extensions/pi-live-reviewer/index.js"
      ]
    }
  ]
}
```

### Option 4: Manual single-extension install

Copy any single folder from `extensions/` (for example `extensions/pi-live-reviewer`) into `~/.pi/agent/extensions/`. Each subfolder ships its own standalone `package.json`, dedicated `README.md`, and zero external dependencies.

---

## PiChamber Command Triggers (Keyboard Shortcuts)

In PiChamber, you can bind frequently used extension commands to keyboard shortcuts via **Command Triggers** for instant 1-keystroke workflows:

| Command Trigger | Extension | Recommended Use |
| :--- | :--- | :--- |
| `live-review-now` | `pi-live-reviewer` | Trigger an immediate shadow review of the active diff |
| `live-review-branch` | `pi-live-reviewer` | Run a full Pre-PR adversarial review of the current branch vs base |
| `live-review-toggle` | `pi-live-reviewer` | Pause or resume automatic background reviews |
| `context-compact` | `pi-context-budget` | Open quick-preset async compaction when context gets tight |
| `capture` | `pi-decision-capture` | Capture an ADR, Deferred/Won't-Do entry, or `AGENTS.md` rule |
| `bakeoff` | `pi-worktree-bakeoff` | Launch a two-model, `--thinking`, or Config A/B isolated git worktree bakeoff |
| `compare` | `pi-model-compare` | Open a side-by-side or Blind A/B prompt comparison |
| `coding-guard-run` | `pi-coding-guard` | Run the project's deterministic verify command on demand |
| `audit-skills` | `pi-skill-adapter` | Audit installed skills for prompt-token overhead and non-Pi tool references |

---

## Extension Highlights

### `pi-live-reviewer` — Autonomous Shadow Code Reviewer

Watches your working git diff in the background on a **second model or GPU** while your primary coder works — adding **zero tokens** to the coder's system prompt and **zero calls** on Q&A or read-only turns.

![pi-live-reviewer split view in PiChamber showing a clickable Critical finding chat card, composer status pills, scope tabs, and Critical/Warning findings in the right-rail panel](https://raw.githubusercontent.com/BlueBlock/pi-extensions/main/docs/images/live-reviewer.png)

- **Best with 2 providers/GPUs (model-rotation resilient):** On a fresh session, if Pi has a second provider configured (two local GPUs, local + API, or two endpoints), `pi-live-reviewer` automatically picks a **separate-provider, cross-family** reviewer model and enables itself (`Live Review: On`) without any blocking setup dialog — and automatically falls back cleanly if a saved reviewer model is retired across model rotations (`Auto (separate provider / family)` is also selectable in **Configure…**). Single-provider setups stay safely paused until configured so you never get surprise VRAM contention.
- **Autonomous Critical / Crit+Warn self-improvement & incremental follow-ups:** When a Critical defect (security bug, crash, race condition, broken contract) is caught, it automatically feeds the finding back to the coder with multi-layer loop protection (diff-hash dedupe, line-independent finding-fingerprint dedupe, 30-second cooldown, and a consecutive-steer circuit breaker that resets on human input). Strict **`critical_and_warning`** and human-in-the-loop (**`off`**) modes are selectable in **Configure…**, and automatic follow-up working reviews narrow the prompt to only files whose diff changed since the prior review while preserving open findings on unchanged files.
- **Local defect ledger & rule promotion (`/live-review-stats`, `/live-review-promote`):** Optionally logs anonymized defect metadata (zero source code or secrets; opt out with `PI_LIVE_REVIEWER_METRICS=0`) to `~/.pi/agent/metrics/reviewer-findings.jsonl` so you can spot cross-model recurring defects and promote any finding directly into `pi-decision-capture` via **Promote to rule**.
- **Toggleable language & infra checklists (`/live-review-rules`):** Built-in high-signal bug & security rules for **C# / .NET**, **Rust**, **TypeScript / JS**, **PowerShell**, **Python**, **Go**, **Docker / CI / IaC**, **SQL / Migrations**, **C / C++**, and **Bash / Shell** — all enabled by default, toggleable via checkboxes in **Review rules…**, and injected **only** when matching files appear in the diff (zero extra tokens otherwise).
- **Working tree, Staged, and Pre-PR Branch scopes:** Switch scopes directly in the panel or run **Review branch (Pre-PR)** (`/live-review-branch`) for an adversarial merge-base diff review before opening a PR.
- **Per-repo custom rules & sensitive-file protection:** Drop an optional `.pi/live-reviewer-rules.md` (up to 4 KB) into any repo (or click **Suppress in repo rules** on a finding). Sensitive files (`.env*`, `*.pem`, `*.key`, SSH private keys, `credentials.json`, `.npmrc`, `secrets.*`) are skipped by default before diffs ever leave the workspace.
- **PiChamber UX:** Composer dropdown menu pill, clickable Critical chat cards opening directly to a finding's diff-hunk detail view (`New` / `Still open` / `Resolved ✓`, **Draft in composer**, **Send to coder**, **Suppress**), live `read_only_tools` inspection telemetry, and native `pi-live-reviewer` message rendering. See [`extensions/pi-live-reviewer/README.md`](extensions/pi-live-reviewer/README.md) for diff-hunk detail and checklist screenshots.

### `pi-worktree-bakeoff` — Isolated Two-Model Coding Bakeoff

Run two full-tool coding models head-to-head on the same task without risking your working tree:

![pi-worktree-bakeoff expanded two-column comparison in PiChamber showing Judge verdict, parallel isolated git worktree execution, passing node --test verification badges, live tool logs, and per-file diff tabs](https://raw.githubusercontent.com/BlueBlock/pi-extensions/main/docs/images/worktree-bakeoff.png)

- Creates isolated temporary detached git worktrees under `os.tmpdir()/pi-bakeoff` (optionally bootstrapping `node_modules`/`.venv` via safe junctions/symlinks or branching from an anonymous `git stash create` snapshot when the primary tree has uncommitted edits).
- Auto-selects **Parallel** when the two models use separate providers and **Sequential** when they share a provider, and supports same-model `--thinking` bakeoffs (`low` vs `high`) as well as same-model **Config A/B** harness flags (`no-mcp`, `no-skills`, `no-context-files`, `clean-minimal`, plus optional `--append-system-prompt` on Model B).
- Streams live tool activity (`read`, `edit`, `bash`, etc.), runs an optional verification command (also pre-fillable from `.pi/bakeoff.json`), and renders per-file diff tabs, full-width inspection detail views, persisted chat summary cards, 1-click **Judge A vs B** verdicts, and **Capture Winner as ADR** handoffs to `pi-decision-capture`.
- Apply the winner as a new git branch (`bakeoff/<slug>-<slot>`) or working-tree patch, with guaranteed junction unlinking, dead-PID orphan sweeps (`/bakeoff cleanup`), and Windows/POSIX process-tree cleanup on Apply, Discard, Cancel, Timeout, and `session_shutdown`.

### `pi-model-compare` — Side-by-Side & Blind A/B Prompt Comparison

Compare 2–4 local or API models on a single prompt (`--no-tools` and sequential by default to protect single-GPU VRAM, with optional parallel execution across separate GPUs/endpoints), complete with model dropdowns, per-slot `--thinking`, **Blind A/B mode** (**Reveal & Pick Winner**), **Judge summary**, **Copy**, **Load into composer**, and direct `pi.setModel()` switching.

![pi-model-compare three-model side-by-side panel in PiChamber showing TTFT and token throughput metrics, Judge summary, and Switch to model, Copy, and Load into composer actions](https://raw.githubusercontent.com/BlueBlock/pi-extensions/main/docs/images/model-compare.png)

### `pi-context-budget` — Live Context Breakdown & KV Cache Inspector

Tracks active tool & MCP schema overhead, **KV cache hit efficiency**, and **Top 5 Context Hogs** alongside a live composer percentage pill (`>= 70%` threshold warning) and quick-preset async `/compact` helper.

![pi-context-budget rail panel in PiChamber showing provider token usage, 84% KV cache hit efficiency, character-based category breakdown, Top 5 context hogs table, and composer percentage pill](https://raw.githubusercontent.com/BlueBlock/pi-extensions/main/docs/images/context-budget.png)

### `pi-coding-guard`, `pi-skill-adapter`, `empty-assistant-guard` & `pi-decision-capture`

- **`pi-coding-guard` (`/coding-guard`, `/coding-guard-verify-toggle`, `/coding-guard-run`):** Zero-token, panel-free coding reliability guard that appends bounded nearest-lines rescue snippets when `edit` calls fail on whitespace/line drift, compacts noisy `bash`/`powershell` outputs (>10 KB) while preserving head, error lines, and tail, and adds an opt-in deterministic `agent_before_settle` verify gate (`.pi/verify.json` or auto-detected checks, capped at 2 retries per prompt).
- **`pi-skill-adapter` (`/audit-skills`, `/adapt-skill`):** Zero-token, panel-free on-demand skill auditor and converter that recursively scans Pi, shared `.agents`, Claude Code, Codex CLI, Cursor, Gemini CLI / Antigravity, GitHub Copilot, OpenCode, Windsurf, Cline, and Roo skill roots for baseline system-prompt token overhead, non-Pi tool names, non-Pi frontmatter directives, and broken cross-references, and converts external skills into lean Pi-native `SKILL.md` files (with optional `disable-model-invocation: true`, preview, and overwrite confirmation).
- **`empty-assistant-guard` (`/empty-guard`):** Zero-token reliability guard for local LLM engines that strips empty/stray-token assistant turns without misattributing HTTP error turns, and stops infinite empty loops after 2 consecutive empties.
- **`pi-decision-capture` (`/capture`, `/capture list`):** Captures auto-numbered ADRs (`0001-<slug>.md`), Deferred/Won't-Do decisions, and `AGENTS.md` rules with session-reload persistence, 1-click **Append to `AGENTS.md`**, and a `.pi/decisions/` browser. See [`extensions/pi-decision-capture/README.md`](extensions/pi-decision-capture/README.md) for a screenshot of the persisted ADR card.

---

## Compatibility

- **Pi CLI & PiChamber (`pichamber.apiVersion: 1`):** Every extension uses standard Pi SDK and PiChamber API v1 primitives and degrades cleanly in plain Pi CLI.
- **PiChamber version note for `pi-live-reviewer`:** Live streaming of extension-started idle coder turns (auto-send Critical or **Send to coder**) requires PiChamber with PR #370 (`main` / releases after `v1.1.4`). On `v1.1.4`, the coder turn still executes normally, and the reply appears after refreshing the view.
- **New Session draft dialogs:** On PiChamber builds that do not yet render blocking extension `form` dialogs inside an empty New Session draft, open **Configure…** or **Review rules…** after sending the first prompt (or toggle language rules inline via `/live-review-rules csharp=off ...`). On multi-provider setups, `pi-live-reviewer` auto-enables without opening a dialog.

## Development & Testing

Requires Node.js 20+. No `npm install` needed:

```bash
npm test
```

`npm test` syntax-checks every JavaScript file, verifies root and sub-package `pi.extensions` / `pichamber.apiVersion: 1` manifests, enforces PiChamber form/ID/command contracts and shared `lib/spawn.js` parity, checks that offline panel HTML and worst-case compacted payloads contain zero external CDN URLs and stay under 256 KB, and runs the full `node --test` suite across all 8 extensions.

## Privacy & Supply-Chain Stewardship

- Zero runtime dependencies, zero telemetry/phone-home, and zero third-party CDNs.
- For vulnerability reporting and my long-term maintainer commitments (no silent handoffs, signed commits/tags, clean archival policy), see [SECURITY.md — Ownership & Supply-Chain Stewardship](SECURITY.md#ownership--supply-chain-stewardship).

## License

[MIT](LICENSE)
