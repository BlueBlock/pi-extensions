# `empty-assistant-guard`

Zero-token reliability guard for local LLM engines in the Pi coding agent and PiChamber (`pichamber.apiVersion: 1`).

Registers **zero LLM tools** and **zero system-prompt hooks**, adding zero prompt tokens to every turn.

## Key Features

- **Protects local KV cache:** Strips empty `0`-token / `stopReason: 'unknown'` assistant turns and empty error/aborted shells from outgoing `context` messages before they poison or invalidate prompt caches on local engines (`llama.cpp`, vLLM, Ollama, LM Studio).
- **Stops empty spin loops cleanly:** Tracks consecutive empty assistant turns and calls `ctx.abort()` with a clear warning after 2 consecutive empties (`EMPTY_STREAK_ABORT = 2`), preventing runaway retry loops.
- **Separates API/network errors from local spins:** Distinguishes `stopReason: 'error' | 'aborted'` and `errorMessage` turns (such as transient HTTP 429/500 or user cancel) from local empty-finish spins — stripping empty error shells from outgoing context without misattributing them to the spin-loop streak.
- **Conservative stray control-token & empty `<think>` detection:** Detects lone chat-template/control tokens (`<|im_end|>`, `<|eot_id|>`, `</s>`, empty `<think></think>`) when `outputTokens <= 4` and no tool calls or non-text blocks exist, while always preserving real text, tool calls, images, and populated thinking blocks.
- **Zero-prompt-token diagnostics:** Inspect current session strip, error-shell, and abort counts anytime via `/empty-guard`.

## Commands

| Command | Description |
| :--- | :--- |
| `/empty-guard` | Show session strip, spin-turn, error-shell, and abort stats (zero LLM prompt overhead) |

## PiChamber vs Plain Pi CLI

Works identically in both PiChamber and plain Pi CLI — registers no rail panel or composer controls so it stays completely out of the way until needed.

## Installation

Install the full pack or filter to just this extension in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/BlueBlock/pi-extensions",
      "extensions": ["extensions/empty-assistant-guard/index.js"]
    }
  ]
}
```
