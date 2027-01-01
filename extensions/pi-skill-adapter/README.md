# `pi-skill-adapter`

Zero-prompt-token, panel-free on-demand skill auditor and converter for the Pi coding agent and PiChamber (`pichamber.apiVersion: 1`).

## Why?

Pi implements the Agent Skills `SKILL.md` format (auto-loading `~/.pi/agent/skills/`, `.pi/skills/`, `~/.agents/skills/`, and `.agents/skills/`), while skills authored for other coding agents often carry two quiet reliability hazards on local models:

1. **Non-Pi tool names, frontmatter directives & broken cross-references:** Instructions referencing harness-specific tools (`Bash`/`Read`/`Edit`/`Glob`, `exec_command`/`apply_patch`, `run_terminal_cmd`, `run_in_terminal`/`replace_string_in_file`, `run_command`/`read_file`, `execute_command`/`replace_in_file`, `TodoWrite`, `WebFetch`, `update_steps`), non-Pi frontmatter (`context: fork`, `allowed-tools`, `hooks`, `globs`, `alwaysApply`, `applyTo`), or missing sibling skills confuse local coding models.
2. **System-prompt token bloat:** Every always-invocable skill injects its `name` + `description` + `location` into every turn's system prompt. Setting `disable-model-invocation: true` in frontmatter (or scoping repo-specific skills into `<repo>/.agents/skills/`) cuts baseline prompt overhead to **0 tokens** while keeping `/skill:<name>` ready on demand.

## Supported Harnesses (User & Project Roots + Tool/Frontmatter Mapping)

- **Pi & Agent Skills standard (auto-loaded):** `~/.pi/agent/skills`, `.pi/skills`, `~/.agents/skills`, `.agents/skills` (respects `PI_CODING_AGENT_DIR`)
- **Claude Code:** `~/.claude/skills`, `.claude/skills` (respects `CLAUDE_CONFIG_DIR`) — rewrites backticked `` `Bash` ``/`` `Read` ``/`` `Edit` ``/`` `Write` ``/`` `Grep` ``/`` `Glob` ``/`` `LS` `` and `AskUserQuestion` without touching plain prose; flags `` `Task` ``/`` `Agent` ``, `WebSearch`/`WebFetch`, `TodoWrite`/`NotebookEdit`/`MultiEdit`/`EnterPlanMode`/`ExitPlanMode`, and strips/notes `context`, `allowed-tools`, `agent`, `model`, `hooks`, `user-invocable`
- **OpenAI Codex CLI:** `~/.codex/skills`, `.codex/skills` (respects `CODEX_HOME`) — rewrites `exec_command`/`shell_command`, `apply_patch`, `spawn_agent`/`wait_agent`; flags `update_plan`
- **Cursor & Windsurf:** `~/.cursor/skills`, `.cursor/skills`, `~/.codeium/windsurf/skills`, `.windsurf/skills` — rewrites `run_terminal_cmd`, `codebase_search`/`grep_search`, `file_search`, `list_dir`, `replace_file_content`; flags `delete_file` and strips/notes `globs`/`alwaysApply`/`trigger`
- **Gemini CLI & Antigravity:** `~/.gemini/config/skills`, `~/.gemini/skills`, `.gemini/skills` — rewrites `run_command`, `read_file`/`view_file`, `edit_file`/`replace_file_content`, `write_file`/`write_to_file`, `grep_search`, `find_by_name`, `list_dir`, `invoke_subagent`/`manage_subagents`, `ask_question`; flags `search_web`, `update_steps`/`update_focus`, `<plugin-card>`, `browser subagent`
- **GitHub Copilot / VS Code:** `~/.copilot/skills`, `.github/skills` — rewrites `run_in_terminal`, `create_file`, `replace_string_in_file`/`multi_replace_string_in_file`, `read_file`, `file_search`, `grep_search`, `list_dir`; flags `fetch_webpage` and strips/notes `applyTo`
- **OpenCode, Cline & Roo Code:** `~/.config/opencode/skills` (`XDG_CONFIG_HOME`), `.opencode/skills`, `~/.cline/skills`, `.clinerules/skills`, `~/.roo/skills`, `.roo/skills` — rewrites `execute_command`, `replace_in_file`, `write_to_file`, `search_files`, `list_files`, `ask_followup_question`; flags `attempt_completion`

## Commands

| Command | Description |
| :--- | :--- |
| `/audit-skills` | Recursively scan Pi, `.agents`, and all major external harness skill roots for baseline prompt-token cost, non-Pi tool references, non-Pi frontmatter directives, missing descriptions, and broken skill links |
| `/adapt-skill [name-or-path]` | Inspect and convert any external harness skill (by skill name, directory path, or `SKILL.md` file path) into a clean Pi-native `SKILL.md` with preview and confirmation before writing |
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
