# `pi-skill-adapter`

Zero-prompt-token, panel-free on-demand skill auditor and converter for the Pi coding agent and PiChamber (`pichamber.apiVersion: 1`).

## Why?

Pi already reads the Agent Skills `SKILL.md` format (including `~/.agents/skills/`), so non-Pi skills from Gemini/Antigravity, Claude Code, or Cursor often *load* without error — while quietly causing two problems on local models:

1. **Non-Pi tool names & broken cross-references:** Instructions referencing `run_command`, `read_file`, `edit_file`, `write_file`, `invoke_subagent`, `update_steps`, `<plugin-card>`, `TodoWrite`, or missing sibling skills confuse local coding models.
2. **System-prompt token bloat:** Every always-invocable skill injects its `name` + `description` + `location` into every turn's system prompt. Setting `disable-model-invocation: true` in frontmatter (or scoping repo-specific skills into `<repo>/.agents/skills/`) cuts baseline prompt overhead to **0 tokens** while keeping `/skill:<name>` ready on demand.

## Commands

| Command | Description |
| :--- | :--- |
| `/audit-skills` | Scan `~/.pi/agent/skills/`, `~/.agents/skills/`, project `.agents/skills/`, `~/.gemini/config/skills/`, `~/.claude/skills/`, and `~/.cursor/skills/` for baseline prompt-token cost, non-Pi tool references, and broken skill links |
| `/adapt-skill [name-or-path]` | Inspect and convert a non-Pi skill (by skill name, directory path, or `SKILL.md` file path) into a clean Pi-native `SKILL.md` with preview and confirmation before writing |
| `/adapt-skill-apply <id>` | Write a previewed adapted skill to disk (confirms before overwriting an existing file) |

## PiChamber vs Plain Pi CLI & Privacy

- Registers **0 LLM tools**, **0 system-prompt hooks**, and **0 rail panels** (leaving PiChamber's 4-panel rail untouched).
- **PiChamber:** Uses `pichamber.form` for source/destination selection and `pichamber.card` for audit reports and confirmed preview writes.
- **Plain Pi CLI:** Prompts via `ctx.ui.select` / `ctx.ui.input` / `ctx.ui.confirm` and prints the exact `/adapt-skill-apply <id>` command in the preview output.
- Contracts home-directory prefixes in provenance comments to `~` so adapting a user skill into a project `.agents/skills/` folder never leaks your local OS username.

## Installation

Install the full pack or filter to just this extension in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "npm:@blueblock/pi-extensions",
      "extensions": ["extensions/pi-skill-adapter/index.js"]
    }
  ]
}
```
