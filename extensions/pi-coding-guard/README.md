# `pi-coding-guard`

Zero-prompt-token coding reliability guard for the Pi coding agent and PiChamber (`pichamber.apiVersion: 1`). Adds **0 system-prompt tokens**, registers **0 LLM tools**, and uses **0 rail panels** (leaving PiChamber's 4-panel rail untouched).

## Key Features

1. **Default Shell Timeouts + Timeout Rescue Hint (ON by default):** Pi's built-in `bash`/`powershell` tool has no default timeout when the model omits one, so a hung test or interactive prompt can freeze a session indefinitely. `pi-coding-guard` injects **`90s`** for normal commands/unit tests and **`240s`** for slow package-install/build/container commands (`npm install`, `bun install`, `dotnet build`/`publish`, `cargo build`, `docker build`, `pip install`, `cmake`, `msbuild`, `make`, etc.) whenever `timeout` is omitted — never overriding an explicit `timeout` supplied by the model. When a shell command times out, it appends a concise rescue hint pointing to hung tests, unclosed timers/handles/sockets, stdin prompts, or pre-aborted `AbortSignal` listener races. Configure via `PI_CODING_GUARD_SHELL_TIMEOUT_SEC` (`0` disables) or `/coding-guard timeout <sec|off|default>`.
2. **Edit-Mismatch Nearest-Lines Rescue (ON by default):** When an `edit` call fails due to whitespace or line drift (including multi-edit payloads and short single-line expression drift), locates the closest matching region in the target file and appends a concise, bounded numbered snippet directly to the tool error (skipping binary files and files over 512 KB) so local models succeed on Retry #1 instead of re-reading huge files.
3. **KV-Cache-Friendly Shell Log Compactor (ON by default):** When `bash` or `powershell` output exceeds 10 KB, preserves the head, all highlighted error/fail/warning lines, and the tail while collapsing repetitive middle build noise.
4. **Deterministic `agent_before_settle` Verify Gate (opt-in via `/coding-guard verify on`, `PI_CODING_GUARD_VERIFY=1`, or `.pi/verify.json`):** Before the agent settles after mutating files (`edit`/`write`), runs the configured (or auto-detected) build/test check with bounded process-tree teardown on abort, timeout, or `session_shutdown`. Adds zero tokens when green; if failing, automatically continues the agent with concise failing diagnostics (capped at 2 consecutive retries per user turn).

## Optional Repo Config (`.pi/verify.json`) & Env Overrides

```json
{
  "command": "node --test",
  "enabled": true,
  "timeoutSec": 90,
  "maxRetries": 2
}
```

- When `.pi/verify.json` is absent, `pi-coding-guard` auto-detects lightweight check commands for Node (`package.json`), .NET (`*.slnx`/`*.sln`/`*.csproj`), Rust (`Cargo.toml`), Go (`go.mod`), and Python (`pyproject.toml`/`pytest.ini`), staying **OFF** by default until enabled via `/coding-guard verify on`, `/coding-guard-verify-toggle`, or `PI_CODING_GUARD_VERIFY=1` (`PI_CODING_GUARD_VERIFY=0` overrides `.pi/verify.json` off).
- Set `PI_CODING_GUARD_SHELL_TIMEOUT_SEC=<5..3600>` to change the default shell timeout tier, or `PI_CODING_GUARD_SHELL_TIMEOUT_SEC=0` to disable default timeout injection.

## Commands

| Command | Description |
| :--- | :--- |
| `/coding-guard [status\|verify on\|verify off\|rescue on\|rescue off\|compact on\|compact off\|timeout <sec\|off\|default>\|run]` | Inspect or configure `pi-coding-guard` |
| `/coding-guard-verify-toggle` | Toggle the deterministic `agent_before_settle` verify gate on/off |
| `/coding-guard-run` | Run the project verify command immediately |

## PiChamber vs Plain Pi CLI

- **PiChamber:** Registers a compact `coding-guard` composer menu pill (`icon: 'shield-check'`) to toggle the verify gate, run verification immediately, or inspect session rescue/compaction stats.
- **Plain Pi CLI:** Updates the status line when the verify gate is enabled and supports all slash commands cleanly.

## Installation

Install the full pack or filter to just this extension in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "npm:@blueblock/pi-extensions",
      "extensions": ["extensions/pi-coding-guard/index.ts"]
    }
  ]
}
```
