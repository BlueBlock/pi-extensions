# Pi Extensions

[![CI](https://github.com/BlueBlock/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/BlueBlock/pi-extensions/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Zero-dependency extensions for the [Pi coding agent](https://github.com/earendil-works/pi) and PiChamber (`pichamber.apiVersion: 1`). Every extension works in both **PiChamber** (panels, composer controls, forms, and chat cards) and **plain Pi CLI**, uses pure Node.js ESM with zero runtime npm packages, and keeps all UI assets 100% offline with zero telemetry.

## Included Extensions

All 6 extensions together register **4 PiChamber rail panels**, fitting PiChamber's 4-panel rail without overflow:

| Extension | Commands | Rail Panel | Summary |
| :--- | :--- | :---: | :--- |
| **[`pi-live-reviewer`](extensions/pi-live-reviewer)** | `/live-review`, `/live-review-rules` | Yes | Async over-the-shoulder shadow code reviewer on a second model/GPU with autonomous Critical self-improvement, loop guardrails, and toggleable language checklists |
| **[`pi-worktree-bakeoff`](extensions/pi-worktree-bakeoff)** | `/bakeoff` | Yes | Two-model full-tool coding bakeoff in isolated temporary detached git worktrees with live tool telemetry, verification command execution, side-by-side diffs, and 1-click branch/patch winner apply |
| **[`pi-model-compare`](extensions/pi-model-compare)** | `/compare`, `/compare-cancel` | Yes | Side-by-side prompt A/B panel for 2–4 models; sequential and `--no-tools` by default to prevent single-GPU VRAM thrashing |
| **[`pi-context-budget`](extensions/pi-context-budget)** | `/context`, `/context-compact` | Yes | Estimated context-window breakdown (`char/4`), threshold warning, composer pill, and async custom-instruction `/compact` helper |
| **[`empty-assistant-guard`](extensions/empty-assistant-guard)** | `/empty-guard` *(automatic)* | No | Zero-token reliability guard that strips empty 0-token/unknown-finish assistant turns (protecting local KV cache) and aborts spin loops after 2 consecutive empties |
| **[`pi-decision-capture`](extensions/pi-decision-capture)** | `/capture` | No | Structured ADR, Deferred/Won't-Do, and `AGENTS.md` rule capture form, chat card, and `.pi/decisions` saver |

---

## Installation

### Option 1: Install the full pack via Pi CLI

```bash
pi install git:github.com/BlueBlock/pi-extensions
```

To pin a specific release tag or commit:

```bash
pi install git:github.com/BlueBlock/pi-extensions@v1.0.4
```

### Option 2: Install only specific extensions (selective `settings.json` filter)

If you only want `pi-live-reviewer` (or any subset), add a filtered package entry to `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/BlueBlock/pi-extensions",
      "extensions": [
        "extensions/pi-live-reviewer/index.js"
      ]
    }
  ]
}
```

### Option 3: Manual single-extension install

Copy any single folder from `extensions/` (for example `extensions/pi-live-reviewer`) into `~/.pi/agent/extensions/`. Each subfolder ships its own standalone `package.json` and zero external dependencies.

---

## Extension Highlights

### `pi-live-reviewer` — Autonomous Shadow Code Reviewer

Watches your working git diff in the background on a **second model or GPU** while your primary coder works — adding **zero tokens** to the coder's system prompt and **zero calls** on Q&A or read-only turns.

- **Best with 2 providers/GPUs:** On a fresh session, if Pi has a second provider configured (two local GPUs, local + API, or two endpoints), `pi-live-reviewer` automatically picks a separate-provider reviewer model and enables itself (`Live Review: On`) without any blocking setup dialog. Single-provider setups stay safely paused until configured so you never get surprise VRAM contention.
- **Autonomous Critical self-improvement by default:** When a Critical defect (security bug, crash, race condition, broken contract) is caught, it automatically feeds the finding back to the coder with multi-layer loop protection (diff-hash dedupe, line-independent finding-fingerprint dedupe, 30-second cooldown, and a consecutive-steer circuit breaker that resets on human input). Human-in-the-loop (`autoSend: off`) is selectable in **Configure…**, and **Pause Live Review** is always one click away in the composer menu.
- **Toggleable language best-practice checklists (`/live-review-rules`):** Built-in high-signal bug & security rules for **C# / .NET**, **Rust**, **TypeScript / JS**, **PowerShell**, **Python**, and **Go** — all enabled by default, toggleable via checkboxes in **Review rules…**, and injected **only** when matching file extensions appear in the diff (zero extra tokens otherwise).
- **Per-repo custom rules:** Drop an optional `.pi/live-reviewer-rules.md` (up to 4 KB) into any repository to enforce project-specific review invariants automatically.
- **PiChamber UX:** Composer dropdown menu pill (never accidentally toggles off when checking findings), live right-rail panel with TTFT / tok/s metrics and per-card **Send to coder** / **Dismiss** buttons, and a Critical-only inline chat card with a 1-click **Open Live Reviewer** button.

### `pi-worktree-bakeoff` — Isolated Two-Model Coding Bakeoff

Run two full-tool coding models head-to-head on the same task without risking your working tree:

- Creates isolated temporary detached git worktrees under `os.tmpdir()/pi-bakeoff` (your primary checkout stays untouched).
- Auto-selects **Parallel** when the two models use separate providers and **Sequential** when they share a provider.
- Streams live tool activity (`read`, `edit`, `bash`, etc.), runs an optional verification command (such as `npm test` or `cargo test`) inside each contender's worktree, and renders capped side-by-side diffs with metrics.
- Apply the winner as a new git branch (`bakeoff/<slug>-<slot>`) or working-tree patch, with guaranteed worktree and Windows/POSIX process-tree cleanup on Apply, Discard, Cancel, Timeout, and `session_shutdown`.

### `pi-model-compare`, `pi-context-budget`, `empty-assistant-guard`, `pi-decision-capture`

- **`pi-model-compare` (`/compare`):** Fast side-by-side prompt A/B panel for 2–4 models (`--no-tools` and sequential by default; optional parallel opt-in for separate hosts/GPUs), using clean Windows/Electron-safe child spawning.
- **`pi-context-budget` (`/context`, `/context-compact`):** Estimates context usage (`char/4`), flags threshold warnings, shows live breakdown in the rail panel + composer pill, and runs async custom-instruction `/compact`.
- **`empty-assistant-guard`:** Zero-token guard for local LLM engines that strips empty 0-token/unknown-finish assistant turns before they poison KV cache and stops infinite empty loops after 2 consecutive empty turns.
- **`pi-decision-capture` (`/capture`):** Captures structured ADRs, Deferred/Won't-Do decisions (why, chosen alternative, revisit trigger), and `AGENTS.md` rules with a chat card and optional save to `.pi/decisions/`.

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

`npm test` syntax-checks every JavaScript file, verifies root and sub-package `pi.extensions` / `pichamber.apiVersion: 1` manifests, enforces PiChamber form/ID/command contracts and shared `lib/spawn.js` parity, checks that offline panel HTML and worst-case compacted payloads contain zero external CDN URLs and stay under 256 KB, and runs the full `node --test` suite across all 6 extensions.

## Privacy & Supply-Chain Stewardship

- Zero runtime dependencies, zero telemetry/phone-home, and zero third-party CDNs.
- For vulnerability reporting and my long-term maintainer commitments (no silent handoffs, signed commits/tags, clean archival policy), see [SECURITY.md — Ownership & Supply-Chain Stewardship](SECURITY.md#ownership--supply-chain-stewardship).

## License

[MIT](LICENSE)
