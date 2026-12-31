# `pi-model-compare`

Side-by-side prompt A/B panel for 2–4 local or API models in the Pi coding agent and PiChamber (`pichamber.apiVersion: 1`).

Runs `--no-tools` and **sequential by default** so single-GPU local setups never thrash VRAM, with optional parallel opt-in for multi-GPU or remote endpoints. Zero default prompt token overhead.

![pi-model-compare three-model side-by-side panel with TTFT/throughput metrics, Judge summary, and Switch/Copy/Load actions](../../docs/images/model-compare.png)

## Key Features

- **Model dropdown slots & per-slot `--thinking`:** Pick 2–4 models directly from Pi's available model registry (or enter a custom comma-separated list) and set `--thinking` levels (`default` / `off` / `low` / `medium` / `high`).
- **Blind A/B mode:** Masks real model names and thinking settings as `Candidate 1..N` in the panel DOM until you click **Reveal & Pick Winner** (or run `/compare-reveal`).
- **Live streaming & layout switcher:** Streams partial markdown output inside working cards with `200ms` throttled updates, and toggles cleanly between **Side by side** and **Stacked** layouts.
- **Actionable responses:** 1-click **Copy**, **Load into composer** (`/compare-load-composer`), **Judge summary** (`/compare-judge`), and direct active-session switching via `pi.setModel(...)` (**Switch to model**).
- **Clean cancellation & usage ledger:** Cancels in-flight runs and kills child process trees via `/compare-cancel`, the panel **Cancel** button, or `session_shutdown`; automatically enables `-e builtin:llama.cpp` for `llama.cpp/*` models and reports child token usage to Pi's session ledger.

## Commands

| Command | Description |
| :--- | :--- |
| `/compare [prompt]` | Open the model comparison form and run 2–4 models |
| `/compare-cancel` | Cancel an active comparison and terminate child processes |
| `/compare-reveal [index]` | Reveal Blind A/B model names (optionally marking winner index `0..N-1`) |
| `/compare-load-composer <index>` | Copy a candidate's response text into the composer input |
| `/compare-judge` | Run a brief judge summary comparing completed candidate responses |
| `/compare-use-model <provider/model>` | Switch the current session directly to the chosen model via `pi.setModel()` |

## PiChamber vs Plain Pi CLI

- **PiChamber:** Registers the `model-compare` rail panel with Side-by-side / Stacked layout buttons, live streaming cards, Blind A/B reveal controls, Judge box, and Copy / Load / Switch actions.
- **Plain Pi CLI:** Prompts for models and prompt via `ctx.ui.input` and outputs a formatted markdown comparison summary with latency, TTFT, and tok/s metrics.

## Recommended PiChamber Command Trigger

- `compare` — launch a side-by-side or Blind A/B prompt comparison with one shortcut.

## Installation

Install the full pack or filter to just this extension in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/BlueBlock/pi-extensions",
      "extensions": ["extensions/pi-model-compare/index.js"]
    }
  ]
}
```
