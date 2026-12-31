# `pi-context-budget`

Live context-window breakdown, KV cache hit efficiency, Top 5 Context Hogs inspector, and quick-preset async `/compact` helper for the Pi coding agent and PiChamber (`pichamber.apiVersion: 1`).

Zero default prompt token overhead (no LLM tools or system-prompt hooks).

![pi-context-budget rail panel showing provider usage, KV cache hit efficiency, category breakdown, Top 5 context hogs, and composer pill](../../docs/images/context-budget.png)

## Key Features

- **Honest dual accounting:** Displays authoritative provider token usage whenever available alongside a transparent character-based (`~4 chars/token`) category breakdown — never conflating rough estimates with provider totals.
- **Accurate active tool & MCP schema tracking:** Intersects `pi.getActiveTools()` with `pi.getAllTools()`, classifies MCP tools by both `tool.namespace` and `mcp__*` naming conventions, and includes `parameters`, `outputSchema`, and `promptGuidelines` in schema estimates.
- **KV cache hit efficiency:** Computes prompt-cache hit ratio (`cacheRead / (input + cacheRead + cacheWrite)`) from assistant usage — especially useful for monitoring local `llama.cpp` and Anthropic prompt caching.
- **Top 5 Context Hogs:** Correlates `toolCall` arguments (`path`, `command`, `pattern`, `query`) with tool results to surface the 5 largest context consumers in the current branch.
- **Excludes `!!` shell entries:** Skips excluded `!!` shell commands accurately so estimates reflect what actually reaches the model.
- **Quick-preset compaction & failure recovery:** `/context-compact` offers selectable compaction presets (e.g., preserve exact file paths/errors/open tasks or architecture decisions) combined with optional custom instructions, and listens to `session_compact_failed` so aborted or failed compactions never leave the UI wedged.

## Commands

| Command | Description |
| :--- | :--- |
| `/context` | Refresh and inspect the context budget breakdown, KV cache hit rate, and Top 5 hogs |
| `/context-compact` | Open the compaction preset + custom instructions dialog and trigger async `/compact` |

## PiChamber vs Plain Pi CLI

- **PiChamber:** Registers the `context-budget` rail panel (progress bar, summary KV rows, category breakdown table, Top 5 context hogs table, and Compact/Refresh buttons) plus the `ctx-budget` composer percentage pill with `>= 70%` threshold warning attention.
- **Plain Pi CLI:** Prints a concise markdown breakdown report via `ctx.ui.notify` on `/context` and prompts for optional instructions via `ctx.ui.input` on `/context-compact`.

## Recommended PiChamber Command Trigger

- `context-compact` — open quick-preset compaction immediately when approaching context limits.

## Installation

Install the full pack or filter to just this extension in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/BlueBlock/pi-extensions",
      "extensions": ["extensions/pi-context-budget/index.js"]
    }
  ]
}
```
