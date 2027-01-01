# `pi-decision-capture`

Structured ADR, Deferred/Won't-Do, and `AGENTS.md` rule capture extension for the Pi coding agent and PiChamber (`pichamber.apiVersion: 1`).

Zero default prompt token overhead (no LLM tools or system-prompt hooks).

![pi-decision-capture persisted ADR chat card in PiChamber with Markdown preview and Edit / Save to .pi/decisions actions](../../docs/images/decision-capture.png)

## Key Features

- **Three structured formats:**
  - **`deferred` (Deferred / Won't Do):** Captures **(1) why**, **(2) chosen alternative**, and **(3) concrete revisit trigger** so settled decisions stay transparent and are not re-debated in future sessions.
  - **`adr` (Architecture Decision Record):** Full ADR markdown saved as auto-numbered `.pi/decisions/0001-<slug>.md`, `0002-<slug>.md`, … (safely ignoring `YYYY-MM-DD-*` dated decision files).
  - **`rule` (`AGENTS.md` rule candidate):** Concise engineering rule with a 1-click **Append to `AGENTS.md`** action (`/capture-append-agents`) that inserts cleanly under `## Decisions & Rules` with confirmation and duplicate protection.
- **Survives session reloads:** Persists entries via `pi.appendEntry('pi-decision-capture', ...)` and rehydrates on `session_start` / `session_tree` so **Edit** and **Save** buttons on chat cards keep working after restarting or branching a session.
- **Collision-safe file writes:** Uses atomic exclusive writes (`wx`) with automatic `-2`/`-3` disambiguation on new same-day collisions, while updating an already-saved decision's own file in place when re-saving edits.
- **Decision browser (`/capture list`):** Scans `.pi/decisions/*.md`, displays recorded decisions and revisit triggers in a table card, and hydrates entries so `/capture-edit <slug>` can reopen them directly.
- **Cross-extension handoff:** Listens on `pi.events` (`pi-decision-capture:open`) so `pi-worktree-bakeoff`'s **Capture Winner as ADR** (`/bakeoff-capture-adr`) and `pi-live-reviewer`'s **Promote to rule** (`/live-review-promote`) buttons open pre-filled capture forms seamlessly.

## Commands

| Command | Description |
| :--- | :--- |
| `/capture [title \| list]` | Open the decision capture form (or list recorded `.pi/decisions/*.md` entries) |
| `/capture-list` | Scan `.pi/decisions/*.md` and show a summary table card / list |
| `/capture-edit <slug>` | Reopen a captured or saved decision in the edit dialog |
| `/capture-save <slug>` | Save to `.pi/decisions/` (`0001-<slug>.md` for ADRs; `<date>-<slug>.md` for Deferred/Rule) |
| `/capture-append-agents <slug>` | Append a captured rule under `## Decisions & Rules` in `AGENTS.md` (with confirmation) |

## PiChamber vs Plain Pi CLI

- **PiChamber:** Uses `pichamber.form` for structured capture/editing and renders persisted chat cards with Markdown previews plus **Edit**, **Save to `.pi/decisions`**, and (for rules) **Append to `AGENTS.md`** buttons.
- **Plain Pi CLI:** Prompts interactively via `ctx.ui.input` and outputs formatted Markdown or decision summaries via `ctx.ui.notify`.

## Recommended PiChamber Command Trigger

- `capture` — record an ADR, Deferred/Won't-Do decision, or `AGENTS.md` rule without interrupting flow.

## Installation

Install the full pack or filter to just this extension in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "npm:@blueblock/pi-extensions",
      "extensions": ["extensions/pi-decision-capture/index.js"]
    }
  ]
}
```
