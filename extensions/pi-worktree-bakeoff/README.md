# `pi-worktree-bakeoff`

Two-model, `--thinking`, or same-model Config A/B full-tool coding bakeoff in isolated temporary detached git worktrees for the Pi coding agent and PiChamber (`pichamber.apiVersion: 1`).

Zero default prompt token overhead (no LLM tools or system-prompt hooks).

![pi-worktree-bakeoff expanded two-column comparison with Judge verdict, passing verify badges, tool steps, and per-file diff tabs](../../docs/images/worktree-bakeoff.png)

## Key Features

- **Isolated detached git worktrees:** Both contenders run in separate temporary worktrees under `os.tmpdir()/pi-bakeoff` so your primary working tree stays untouched while both agents edit, build, and run tools freely.
- **VRAM-safe scheduling, `--thinking` races & same-model Config A/B:** Auto-selects **Parallel** when Model A and Model B use distinct providers and **Sequential** when they share a provider. Supports per-contender `--thinking` levels (`default` / `off` / `low` / `medium` / `high`) and optional Model B harness flags (`same`, `no-mcp`, `no-skills`, `no-context-files`, `clean-minimal`) plus extra `--append-system-prompt` text/file overrides to A/B test harness or prompt configurations on the same model.
- **Safe dependency bootstrap (`link-deps`) & `.pi/bakeoff.json`:** Optionally links existing top-level untracked dependency directories (`node_modules`, `.venv`, `venv`) via Windows directory junctions (no admin needed) or POSIX symlinks so `verifyCmd` (`npm test`, `pytest`, etc.) works out of the box. Linked directories are excluded from `git add -A` diff capture and unlinked **before** worktree removal so host dependencies are never modified or deleted.
- **Dirty working-tree snapshot base (`git stash create`):** When your primary working tree has uncommitted tracked edits, choose to branch both worktrees from an anonymous `git stash create` snapshot (leaving your working tree and stash stack untouched) or from clean `HEAD`.
- **Per-file diff tabs, full-width inspection & persisted chat cards:** Inspect multi-file diffs per file with `+ins/-del` badges, click **Full view** (`pichamber.onItem`) for full-width inspection, and review persisted summary cards in the transcript after reload.
- **Cross-extension synergy:**
  - **Judge A vs B (`/bakeoff-judge`):** Runs a read-only judge pass over both diffs and verify outputs, automatically reusing `pi-live-reviewer`'s configured reviewer model over `pi.events` when available.
  - **Capture Winner as ADR (`/bakeoff-capture-adr`):** Hands off a pre-filled ADR form to `pi-decision-capture` via `pi.events`.
- **Crash-resilient cleanup:** Writes sibling `.pi-bakeoff-meta.json` metadata inside `os.tmpdir()/pi-bakeoff`, sweeps dead-PID orphans on `session_start` and `/bakeoff cleanup`, and kills full Windows/POSIX process trees on Cancel, Timeout, Apply, Discard, and `session_shutdown`.

## Commands

| Command | Description |
| :--- | :--- |
| `/bakeoff [task \| status \| judge \| cancel \| discard \| cleanup]` | Start a bakeoff or manage the active run / orphan worktrees |
| `/bakeoff-new [task]` | Open the Worktree Bakeoff configuration dialog |
| `/bakeoff-judge` | Run a 3rd judge model to compare Model A vs Model B diffs & verify outputs |
| `/bakeoff-capture-adr <a\|b>` | Open `pi-decision-capture` pre-filled with the chosen winner as an ADR |
| `/bakeoff-apply-branch <a\|b>` | Commit winner changes to `bakeoff/<slug>-a\|b` (primary tree untouched) and clean up worktrees |
| `/bakeoff-apply-patch <a\|b>` | Dry-run `git apply --check` and apply winner patch to the primary working tree, then clean up |
| `/bakeoff-cancel` | Abort running contenders and remove temporary worktrees |
| `/bakeoff-discard` | Discard results and delete temporary worktrees without applying |

## Optional Repo Config (`.pi/bakeoff.json`)

Place an optional `.pi/bakeoff.json` in a repository root to pre-fill bakeoff defaults:

```json
{
  "verifyCmd": "npm test",
  "bootstrap": "link-deps",
  "linkDirs": ["node_modules", ".venv"],
  "setupCmd": ""
}
```

If `setupCmd` is non-empty, `pi-worktree-bakeoff` always prompts for explicit confirmation before executing it inside each isolated worktree.

## PiChamber vs Plain Pi CLI

- **PiChamber:** Registers the `worktree-bakeoff` right-rail panel with live tool-step logs, per-file diff tabs, full-width item detail views, persisted summary chat cards, and `pichamber.form` / `pichamber.choose` dialogs.
- **Plain Pi CLI:** Runs interactively via `ctx.ui.input` / `ctx.ui.select` / `ctx.ui.confirm`, tracks progress on the status line, and prints a formatted summary with apply/discard commands.

## Recommended PiChamber Command Trigger

- `bakeoff` — launch a two-model coding bakeoff directly from a keyboard shortcut.

## Installation

Install the full pack or filter to just this extension in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/BlueBlock/pi-extensions",
      "extensions": ["extensions/pi-worktree-bakeoff/index.js"]
    }
  ]
}
```
