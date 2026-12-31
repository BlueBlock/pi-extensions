# `pi-live-reviewer`

Async over-the-shoulder shadow and Pre-PR branch code reviewer for the Pi coding agent and PiChamber (`pichamber.apiVersion: 1`).

Runs on a **second model or GPU** while your primary coder works — adding **zero LLM tools** and **zero system-prompt tokens** to the coder session, and making **zero calls** on Q&A or read-only turns.

![pi-live-reviewer split view showing Critical chat card, composer pills, scope tabs, and Critical/Warning findings](../../docs/images/live-reviewer.png)

## Key Features

- **Automatic dual-provider setup:** On a fresh session with a second configured provider, `pi-live-reviewer` auto-picks a separate-provider reviewer model and enables itself (`Live Review: On`) without a blocking setup dialog. Single-provider machines stay safely paused until configured.
- **Autonomous Critical self-improvement with loop guards:** Critical defects are forwarded automatically by default (`autoSend: critical_only`) with diff-hash dedupe, line-independent finding-fingerprint dedupe, 30-second cooldown, and a consecutive-steer circuit breaker that resets on human input. Human-in-the-loop (`autoSend: off`) is selectable in **Configure…**.
- **Review Scope Switcher (`working` / `staged` / `branch` Pre-PR):** Switch scopes directly in the panel or run `/live-review-branch` for an adversarial merge-base diff review against `origin/HEAD`, `main`, or `master`.
- **Clickable Critical cards & diff-hunk detail view:** Critical chat cards link directly into the Live Reviewer panel at the finding's detail view (`pichamber.onItem`) with syntax-colored diff hunks, `New` / `Still open` / `Resolved ✓` deltas, **Draft in composer**, and **Suppress in repo rules**.
- **10 toggleable language & infra checklists (`/live-review-rules`):** Built-in high-signal bug & security rules for **C# / .NET**, **Rust**, **TypeScript / JS**, **PowerShell**, **Python**, **Go**, **Docker / CI / IaC**, **SQL / Migrations**, **C / C++**, and **Bash / Shell** — injected **only** when matching files appear in the diff.
- **Sensitive-file protection by default:** Automatically excludes `.env`, `.env.*` (allowing `.example`/`.sample`/`.template`/`.dist`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, SSH private keys (`id_rsa`, `id_ed25519*`), `credentials.json`, `.npmrc`, `.netrc`, and `secrets.*` — including quoted git diff paths and renames — before anything leaves your workspace.
- **Read-only child execution & usage tracking:** Runs child `pi` processes read-only (`--no-tools` by default, or `read,grep,find,ls` in `read_only_tools` mode with live step telemetry), automatically enables `-e builtin:llama.cpp` for `llama.cpp/*` models, reports child token usage to Pi's session ledger, and renders injected messages via a native `pi-live-reviewer` message renderer.

## Screenshots

### Diff-Hunk Detail View (`pichamber.onItem`)

Clicking any finding in the panel or the Critical chat card opens its focused detail view with the syntax-colored git diff hunk and **Send to coder**, **Draft in composer**, **Suppress in repo rules**, and **Dismiss** actions:

![pi-live-reviewer diff-hunk detail view showing syntax-colored diff hunk and finding actions](../../docs/images/live-reviewer-detail.png)

### Toggleable Language & Infra Checklists (`/live-review-rules`)

![pi-live-reviewer language rules dialog with 10 toggleable best-practice checklists](../../docs/images/live-reviewer-rules.png)

## Commands

| Command | Description |
| :--- | :--- |
| `/live-review [on\|off\|now\|branch\|staged\|working\|rules\|status\|clear]` | Configure or control live shadow reviews |
| `/live-review-toggle` | Pause or resume live review for the current session |
| `/live-review-now` | Run an immediate review of the active scope |
| `/live-review-branch` | Run a Pre-PR adversarial review of the current branch vs base |
| `/live-review-scope <working\|staged\|branch>` | Switch the active review scope |
| `/live-review-config` | Open the settings dialog (model dropdown, `--thinking`, scope, trigger, tool mode, auto-send) |
| `/live-review-rules [lang=on\|off ...]` | Toggle per-language best-practice checklists (supports aliases like `c#`, `ts`, `ps1`, `py`, `iac`, `c++`, `sh`, `all`) |
| `/live-review-cancel` | Abort an in-flight review and clean up its process tree |
| `/live-review-send <id\|all-critical\|all>` | Inject selected finding(s) into the coding session |
| `/live-review-draft <id>` | Load a formatted finding into the composer input for editing |
| `/live-review-suppress <id>` | Append an ignore rule to `.pi/live-reviewer-rules.md` (with confirmation) and dismiss |
| `/live-review-dismiss <id\|all-critical\|all>` | Dismiss finding(s) for the current session |

## Configuration Files

- **User preferences:** `~/.pi/agent/live-reviewer-config.json` (respects `PI_CODING_AGENT_DIR`). Stores `defaultEnabled`, `reviewerModel`, `thinkingLevel`, `scope`, `triggerMode`, `debounceSec`, `toolMode`, `autoSend`, and `languageRules`.
- **Per-repo custom rules (optional):** `.pi/live-reviewer-rules.md` (capped at 4 KB). Automatically loaded when present and appended to by **Suppress in repo rules**.

## PiChamber vs Plain Pi CLI

- **PiChamber:** Registers the `live-reviewer` right-rail panel, the `live-review` composer dropdown menu pill, clickable Critical chat cards (`items` block opening finding details), and `pichamber.form` settings dialogs.
- **Plain Pi CLI:** Updates the status line (`Live Review: ready|clean|N crit`), notifies when Critical findings arrive, and supports all slash commands via `ctx.ui.input` / `ctx.ui.select`.

## Recommended PiChamber Command Triggers

Bind these commands in PiChamber **Command Triggers** for 1-keystroke access:
- `live-review-now` — trigger an immediate shadow review
- `live-review-branch` — run a Pre-PR branch review
- `live-review-toggle` — pause or resume automatic reviews

## Installation

Install the full pack or filter to just this extension in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/BlueBlock/pi-extensions",
      "extensions": ["extensions/pi-live-reviewer/index.js"]
    }
  ]
}
```
