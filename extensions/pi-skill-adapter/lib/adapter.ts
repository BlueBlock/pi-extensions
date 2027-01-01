/**
 * Pure skill discovery, frontmatter parser/serializer, multi-harness tool &
 * frontmatter auditor, and deterministic converter into Pi-native `SKILL.md`
 * files (Agent Skills spec compliant).
 *
 * Covers Pi, shared `.agents`, Claude Code, OpenAI Codex CLI, Cursor,
 * Gemini CLI / Antigravity, GitHub Copilot / VS Code, OpenCode, Windsurf,
 * Cline, and Roo Code. Zero external dependencies (`node:*` only).
 */

import type { Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

export const CHARS_PER_TOKEN = 4;
export const MAX_SKILL_DESCRIPTION_CHARS = 1024;
const MAX_SCAN_DEPTH = 3;

export type SkillFrontmatterValue = string | boolean;
export type SkillFrontmatter = Record<string, SkillFrontmatterValue>;
export type NonPiToolRuleKind = 'tool' | 'unsupported';

export interface NonPiToolRule {
  readonly id: string;
  readonly harnesses: readonly string[];
  readonly pattern: RegExp;
  readonly bareReplacement: string | null;
  readonly kind: NonPiToolRuleKind;
  readonly note: string;
}

export interface ParsedSkillMarkdown {
  hasFrontmatter: boolean;
  frontmatter: SkillFrontmatter;
  rawFrontmatter: string;
  body: string;
}

export interface FrontmatterFinding {
  key: string;
  note: string;
}

export interface ToolFinding {
  id: string;
  kind: NonPiToolRuleKind;
  count: number;
  note: string;
}

export interface SerializeSkillOptions {
  name: string;
  description?: string;
  disableModelInvocation?: boolean;
  extraFrontmatter?: SkillFrontmatter;
  body?: string;
}

export interface PromptTokenEstimateInput {
  name?: string;
  description?: string;
  filePath?: string;
  disableModelInvocation?: boolean;
}

export interface SkillRoot {
  id: string;
  label: string;
  dir: string;
  loadedByPi: boolean;
}

export interface GetDefaultSkillRootsOptions {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AuditedSkill {
  rootId: string;
  rootLabel: string;
  loadedByPi: boolean;
  dirName: string;
  name: string;
  description: string;
  disableModelInvocation: boolean;
  filePath: string;
  bodyChars: number;
  bodyTokens: number;
  promptTokens: number;
  toolFindings: ToolFinding[];
  frontmatterFindings: FrontmatterFinding[];
  referencedSkills: string[];
  missingSkillRefs: string[];
}

export interface DuplicateSkillEntry {
  name: string;
  rootId: string;
  filePath: string;
}

export interface SkillAuditResult {
  skills: AuditedSkill[];
  piActiveAutoCount: number;
  piManualOnlyCount: number;
  totalBaselinePromptTokens: number;
  duplicates: DuplicateSkillEntry[];
  withNonPiTools: AuditedSkill[];
  withFrontmatterIssues: AuditedSkill[];
  withMissingRefs: AuditedSkill[];
  nonPiOnly: AuditedSkill[];
}

export interface AuditAllSkillsOptions {
  roots?: readonly SkillRoot[];
}

export interface AdaptSkillOptions {
  targetName?: string;
  disableModelInvocation?: boolean;
  sourcePath?: string;
  homeDir?: string;
}

export interface AdaptSkillResult {
  name: string;
  description: string;
  disableModelInvocation: boolean;
  outputMarkdown: string;
  changes: string[];
  warnings: string[];
  promptTokensBefore: number;
  promptTokensAfter: number;
}

interface DiscoveredSkillFile {
  dirName: string;
  filePath: string;
}

/**
 * Portable frontmatter fields defined by the Agent Skills spec / Pi.
 * Any other harness-specific frontmatter fields are flagged during audit and
 * omitted during adaptation so Pi loads clean, portable `SKILL.md` files.
 */
export const PORTABLE_FRONTMATTER_KEYS = new Set<string>([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'disable-model-invocation',
]);

/**
 * Harness-specific frontmatter keys that Pi ignores or handles differently.
 */
export const HARNESS_FRONTMATTER_NOTES: Readonly<Record<string, string>> = Object.freeze({
  'allowed-tools': 'Harness `allowed-tools` restriction is omitted (Pi tool access is controlled by session `--tools` / extensions).',
  context: 'Claude Code `context` directive (e.g. `fork`) is not automatic in Pi; use Pi `subagent` explicitly if isolated execution is required.',
  agent: 'Claude Code `agent` frontmatter is not used in Pi; invoke Pi `subagent` directly if delegation is needed.',
  model: 'Per-skill `model` override is ignored by Pi (select models via `/model` or subagent parameters).',
  hooks: 'Skill-scoped `hooks` frontmatter is ignored by Pi (implement lifecycle hooks in a Pi extension instead).',
  'user-invocable': 'Claude Code `user-invocable` is omitted (Pi uses `disable-model-invocation: true` for manual-only `/skill:<name>`).',
  'argument-hint': 'Slash-command `argument-hint` frontmatter is omitted (document expected arguments in the skill body).',
  globs: 'Cursor/Windsurf `globs` auto-attach rules are not used in Pi (include file/trigger scope in `description`).',
  alwaysapply: 'Cursor `alwaysApply` is not used in Pi (Pi routes via `description` or explicit `/skill:<name>`).',
  applyto: 'Copilot `applyTo` glob rules are not used in Pi (include trigger scope in `description`).',
  trigger: 'Windsurf `trigger` frontmatter is omitted (Pi routes via `description` or `disable-model-invocation: true`).',
});

/**
 * Known non-Pi tool names and harness directives across Antigravity/Gemini,
 * Claude Code, Codex CLI, Cursor, GitHub Copilot / VS Code, OpenCode,
 * Windsurf, Cline, and Roo Code, mapped to Pi equivalents or review notes.
 *
 * PascalCase single-word Claude Code tools (`Bash`, `Read`, `Edit`, `Write`,
 * `Grep`, `Glob`, `LS`, `Task`, `Agent`) are matched ONLY when backticked
 * (case-sensitive) so normal English prose is never mangled.
 */
export const NON_PI_TOOL_RULES: readonly NonPiToolRule[] = Object.freeze([
  // --- Shell execution -> bash ---
  Object.freeze({
    id: 'run_command',
    harnesses: Object.freeze(['gemini', 'antigravity']),
    pattern: /\brun_command\b/g,
    bareReplacement: 'bash',
    kind: 'tool',
    note: 'Replaced `run_command` with Pi `bash` tool.',
  }),
  Object.freeze({
    id: 'run_terminal_cmd',
    harnesses: Object.freeze(['cursor', 'windsurf']),
    pattern: /\brun_terminal_cmd\b/g,
    bareReplacement: 'bash',
    kind: 'tool',
    note: 'Replaced `run_terminal_cmd` with Pi `bash` tool.',
  }),
  Object.freeze({
    id: 'run_in_terminal',
    harnesses: Object.freeze(['copilot']),
    pattern: /\brun_in_terminal\b/g,
    bareReplacement: 'bash',
    kind: 'tool',
    note: 'Replaced `run_in_terminal` with Pi `bash` tool.',
  }),
  Object.freeze({
    id: 'exec_command',
    harnesses: Object.freeze(['codex']),
    pattern: /\b(?:exec_command|shell_command)\b/g,
    bareReplacement: 'bash',
    kind: 'tool',
    note: 'Replaced Codex `exec_command`/`shell_command` with Pi `bash` tool.',
  }),
  Object.freeze({
    id: 'execute_command',
    harnesses: Object.freeze(['cline', 'roo']),
    pattern: /\bexecute_command\b/g,
    bareReplacement: 'bash',
    kind: 'tool',
    note: 'Replaced `execute_command` with Pi `bash` tool.',
  }),
  Object.freeze({
    id: 'claude_bash',
    harnesses: Object.freeze(['claude']),
    pattern: /`Bash`/g,
    bareReplacement: '`bash`',
    kind: 'tool',
    note: 'Replaced Claude Code `` `Bash` `` with Pi `` `bash` `` tool.',
  }),

  // --- File read -> read ---
  Object.freeze({
    id: 'read_file',
    harnesses: Object.freeze(['gemini', 'antigravity', 'cursor', 'copilot', 'cline', 'roo']),
    pattern: /\b(?:read_file|view_file)\b/g,
    bareReplacement: 'read',
    kind: 'tool',
    note: 'Replaced `read_file`/`view_file` with Pi `read` tool.',
  }),
  Object.freeze({
    id: 'claude_read',
    harnesses: Object.freeze(['claude']),
    pattern: /`Read`/g,
    bareReplacement: '`read`',
    kind: 'tool',
    note: 'Replaced Claude Code `` `Read` `` with Pi `` `read` `` tool.',
  }),

  // --- File edit -> edit ---
  Object.freeze({
    id: 'edit_file',
    harnesses: Object.freeze(['gemini', 'antigravity', 'cursor']),
    pattern: /\bedit_file\b/g,
    bareReplacement: 'edit',
    kind: 'tool',
    note: 'Replaced `edit_file` with Pi `edit` tool.',
  }),
  Object.freeze({
    id: 'replace_file_content',
    harnesses: Object.freeze(['gemini', 'windsurf']),
    pattern: /\b(?:multi_)?replace_file_content\b/g,
    bareReplacement: 'edit',
    kind: 'tool',
    note: 'Replaced `replace_file_content` with Pi `edit` tool.',
  }),
  Object.freeze({
    id: 'replace_string_in_file',
    harnesses: Object.freeze(['copilot']),
    pattern: /\b(?:multi_)?replace_string_in_file\b/g,
    bareReplacement: 'edit',
    kind: 'tool',
    note: 'Replaced Copilot `replace_string_in_file` with Pi `edit` tool.',
  }),
  Object.freeze({
    id: 'replace_in_file',
    harnesses: Object.freeze(['cline', 'roo']),
    pattern: /\breplace_in_file\b/g,
    bareReplacement: 'edit',
    kind: 'tool',
    note: 'Replaced `replace_in_file` with Pi `edit` tool.',
  }),
  Object.freeze({
    id: 'apply_patch',
    harnesses: Object.freeze(['codex']),
    pattern: /\bapply_patch\b/g,
    bareReplacement: 'edit',
    kind: 'tool',
    note: 'Replaced Codex `apply_patch` with Pi `edit` tool.',
  }),
  Object.freeze({
    id: 'claude_edit',
    harnesses: Object.freeze(['claude']),
    pattern: /`Edit`/g,
    bareReplacement: '`edit`',
    kind: 'tool',
    note: 'Replaced Claude Code `` `Edit` `` with Pi `` `edit` `` tool.',
  }),

  // --- File write -> write ---
  Object.freeze({
    id: 'write_file',
    harnesses: Object.freeze(['gemini', 'antigravity', 'cline', 'roo', 'windsurf']),
    pattern: /\b(?:write_file|write_to_file)\b/g,
    bareReplacement: 'write',
    kind: 'tool',
    note: 'Replaced `write_file`/`write_to_file` with Pi `write` tool.',
  }),
  Object.freeze({
    id: 'create_file',
    harnesses: Object.freeze(['copilot']),
    pattern: /\bcreate_file\b/g,
    bareReplacement: 'write',
    kind: 'tool',
    note: 'Replaced Copilot `create_file` with Pi `write` tool.',
  }),
  Object.freeze({
    id: 'claude_write',
    harnesses: Object.freeze(['claude']),
    pattern: /`Write`/g,
    bareReplacement: '`write`',
    kind: 'tool',
    note: 'Replaced Claude Code `` `Write` `` with Pi `` `write` `` tool.',
  }),

  // --- Search / find / list -> grep / find / ls ---
  Object.freeze({
    id: 'grep_search',
    harnesses: Object.freeze(['gemini', 'cursor', 'copilot', 'cline', 'roo', 'windsurf']),
    pattern: /\b(?:grep_search|search_files|codebase_search)\b/g,
    bareReplacement: 'grep',
    kind: 'tool',
    note: 'Replaced `grep_search`/`search_files`/`codebase_search` with Pi `grep` tool.',
  }),
  Object.freeze({
    id: 'claude_grep',
    harnesses: Object.freeze(['claude']),
    pattern: /`Grep`/g,
    bareReplacement: '`grep`',
    kind: 'tool',
    note: 'Replaced Claude Code `` `Grep` `` with Pi `` `grep` `` tool.',
  }),
  Object.freeze({
    id: 'find_by_name',
    harnesses: Object.freeze(['gemini', 'cursor', 'copilot', 'windsurf']),
    pattern: /\b(?:find_by_name|file_search)\b/g,
    bareReplacement: 'find',
    kind: 'tool',
    note: 'Replaced `find_by_name`/`file_search` with Pi `find` tool.',
  }),
  Object.freeze({
    id: 'claude_glob',
    harnesses: Object.freeze(['claude']),
    pattern: /`Glob`/g,
    bareReplacement: '`find`',
    kind: 'tool',
    note: 'Replaced Claude Code `` `Glob` `` with Pi `` `find` `` tool.',
  }),
  Object.freeze({
    id: 'list_dir',
    harnesses: Object.freeze(['gemini', 'cursor', 'copilot', 'cline', 'roo', 'windsurf']),
    pattern: /\b(?:list_dir|list_files)\b/g,
    bareReplacement: 'ls',
    kind: 'tool',
    note: 'Replaced `list_dir`/`list_files` with Pi `ls` tool.',
  }),
  Object.freeze({
    id: 'claude_ls',
    harnesses: Object.freeze(['claude']),
    pattern: /`LS`/g,
    bareReplacement: '`ls`',
    kind: 'tool',
    note: 'Replaced Claude Code `` `LS` `` with Pi `` `ls` `` tool.',
  }),

  // --- Subagent & user prompts ---
  Object.freeze({
    id: 'invoke_subagent',
    harnesses: Object.freeze(['gemini', 'antigravity']),
    pattern: /\b(?:invoke_subagent|manage_subagents)\b/g,
    bareReplacement: 'subagent',
    kind: 'tool',
    note: 'Replaced `invoke_subagent`/`manage_subagents` with Pi `subagent` tool.',
  }),
  Object.freeze({
    id: 'codex_subagent',
    harnesses: Object.freeze(['codex']),
    pattern: /\b(?:spawn_agent|wait_agent)\b/g,
    bareReplacement: 'subagent',
    kind: 'tool',
    note: 'Replaced Codex `spawn_agent`/`wait_agent` with Pi `subagent` tool.',
  }),
  Object.freeze({
    id: 'ask_question',
    harnesses: Object.freeze(['gemini', 'antigravity', 'claude', 'cline', 'roo']),
    pattern: /\b(?:ask_question|ask_followup_question|AskUserQuestion)\b/g,
    bareReplacement: 'direct question',
    kind: 'tool',
    note: 'Replaced `ask_question`/`ask_followup_question`/`AskUserQuestion` with direct user prompt.',
  }),

  // --- Unsupported harness-specific tools / directives (review notes only) ---
  Object.freeze({
    id: 'web_search_fetch',
    harnesses: Object.freeze(['gemini', 'antigravity', 'claude', 'copilot']),
    pattern: /\b(?:search_web|WebSearch|WebFetch|fetch_webpage)\b/g,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References cloud web search/fetch tool (`search_web`/`WebSearch`/`WebFetch`/`fetch_webpage`); no built-in cloud web tool in local-only Pi.',
  }),
  Object.freeze({
    id: 'ui_progress_tools',
    harnesses: Object.freeze(['gemini', 'antigravity', 'codex']),
    pattern: /\b(?:update_steps|update_focus|update_plan)\b/g,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References harness UI progress tool (`update_steps`/`update_focus`/`update_plan`), which does not exist in Pi.',
  }),
  Object.freeze({
    id: 'claude_special_tools',
    harnesses: Object.freeze(['claude']),
    pattern: /\b(?:TodoWrite|NotebookEdit|MultiEdit|EnterPlanMode|ExitPlanMode)\b/g,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Claude Code-specific tool (`TodoWrite`/`NotebookEdit`/`MultiEdit`/`EnterPlanMode`/`ExitPlanMode`); adapt to Pi `edit`/`write` or plain markdown.',
  }),
  Object.freeze({
    id: 'claude_task_agent',
    harnesses: Object.freeze(['claude']),
    pattern: /`(?:Task|Agent)`/g,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Claude Code `` `Task` ``/`` `Agent` `` subagent tool; review and map to Pi `subagent` if delegation is needed.',
  }),
  Object.freeze({
    id: 'plugin_card',
    harnesses: Object.freeze(['gemini', 'antigravity']),
    pattern: /<plugin-card\b/gi,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Antigravity `<plugin-card>` markup (not rendered in Pi).',
  }),
  Object.freeze({
    id: 'browser_subagent',
    harnesses: Object.freeze(['gemini', 'antigravity']),
    pattern: /\bbrowser subagent\b/gi,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Antigravity `browser` subagent (use Playwright or PiChamber Server Browser in Pi).',
  }),
  Object.freeze({
    id: 'delete_file',
    harnesses: Object.freeze(['cursor', 'windsurf']),
    pattern: /\bdelete_file\b/g,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Cursor/Windsurf `delete_file` tool (use `bash` `rm` in Pi).',
  }),
  Object.freeze({
    id: 'attempt_completion',
    harnesses: Object.freeze(['cline', 'roo']),
    pattern: /\battempt_completion\b/g,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Cline/Roo `attempt_completion` tool (not needed in Pi; respond directly when done).',
  }),
]);

export function sanitizeSkillName(raw: unknown): string {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  return slug || 'adapted-skill';
}

export function estimateTokens(text: unknown): number {
  const s = String(text || '');
  if (!s) return 0;
  return Math.max(1, Math.ceil(s.length / CHARS_PER_TOKEN));
}

/**
 * Parse a `SKILL.md` YAML frontmatter block cleanly without external YAML deps.
 * Supports quoted/unquoted scalars and folded/literal multiline blocks (`>`, `>-`, `|`, `|-`).
 */
export function parseSkillMarkdown(rawText: unknown): ParsedSkillMarkdown {
  const text = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) {
    return { hasFrontmatter: false, frontmatter: {}, rawFrontmatter: '', body: text };
  }

  const rawFrontmatter = match[1];
  const body = match[2];
  const frontmatter: SkillFrontmatter = {};
  const lines = rawFrontmatter.split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();

    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      const folded = val.startsWith('>');
      const blockLines: string[] = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i += 1;
        blockLines.push(lines[i].replace(/^\s{1,4}/, ''));
      }
      val = folded
        ? blockLines.map((l) => l.trim()).filter(Boolean).join(' ')
        : blockLines.join('\n').trim();
    } else if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1).replace(/''/g, "'");
    }

    if (val === 'true') frontmatter[key] = true;
    else if (val === 'false') frontmatter[key] = false;
    else frontmatter[key] = val;
  }

  return { hasFrontmatter: true, frontmatter, rawFrontmatter, body };
}

/**
 * Detect non-Pi / harness-specific frontmatter fields (Claude Code `context: fork`,
 * `allowed-tools`, `hooks`, Cursor `globs`/`alwaysApply`, Copilot `applyTo`, etc.).
 */
export function detectFrontmatterFindings(frontmatter: SkillFrontmatter | null = {}): FrontmatterFinding[] {
  const findings: FrontmatterFinding[] = [];
  if (!frontmatter || typeof frontmatter !== 'object') return findings;
  for (const key of Object.keys(frontmatter)) {
    const lower = key.toLowerCase();
    if (PORTABLE_FRONTMATTER_KEYS.has(lower)) continue;
    const note = HARNESS_FRONTMATTER_NOTES[lower]
      || `Non-standard frontmatter key \`${key}\` is omitted for portable Pi/Agent Skills compatibility.`;
    findings.push({ key, note });
  }
  return findings;
}

function escapeYamlString(str: unknown): string {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  return `'${clean.replace(/'/g, "''")}'`;
}

export function serializeSkillMarkdown({
  name,
  description,
  disableModelInvocation = false,
  extraFrontmatter = {},
  body = '',
}: SerializeSkillOptions): string {
  const cleanDesc = String(description || `Adapted Pi skill: ${name}`).replace(/\s+/g, ' ').trim().slice(0, MAX_SKILL_DESCRIPTION_CHARS);
  const lines = [
    '---',
    `name: ${sanitizeSkillName(name)}`,
    `description: ${escapeYamlString(cleanDesc)}`,
  ];
  if (disableModelInvocation) {
    lines.push('disable-model-invocation: true');
  }
  for (const [k, v] of Object.entries(extraFrontmatter || {})) {
    const lower = k.toLowerCase();
    if (lower === 'name' || lower === 'description' || lower === 'disable-model-invocation') continue;
    if (!PORTABLE_FRONTMATTER_KEYS.has(lower)) continue;
    if (typeof v === 'boolean') lines.push(`${k}: ${v ? 'true' : 'false'}`);
    else if (typeof v === 'string' && v.trim()) lines.push(`${k}: ${escapeYamlString(v)}`);
  }
  lines.push('---', '');
  return `${lines.join('\n')}${String(body || '').replace(/^\n+/, '')}`;
}

/**
 * Estimate how many tokens a skill adds to Pi's baseline system prompt `<available_skills>` XML.
 */
export function estimatePromptEntryTokens(skill: PromptTokenEstimateInput | null | undefined): number {
  if (!skill || skill.disableModelInvocation || !String(skill.description || '').trim()) return 0;
  const xml = `  <skill>\n    <name>${skill.name}</name>\n    <description>${skill.description || ''}</description>\n    <location>${skill.filePath || ''}</location>\n  </skill>\n`;
  return estimateTokens(xml);
}

/**
 * Find sibling skill references like "use the `arena` skill" or "(use figure-it-out)"
 * and check them against the set of available Pi skill names.
 */
export function findReferencedSkillNames(text: unknown): string[] {
  const found = new Set<string>();
  const s = String(text || '');
  const patterns = [
    /\b(?:the\s+)?(?:local\s+)?`([a-z0-9][a-z0-9-]{1,40})`\s+skill\b/gi,
    /\bskill\s+`([a-z0-9][a-z0-9-]{1,40})`/gi,
    /\(use\s+`?([a-z0-9][a-z0-9-]{2,40})`?\)/gi,
  ];
  const ignore = new Set(['the', 'this', 'that', 'any', 'your', 'pi', 'new', 'one', 'read', 'edit', 'bash']);
  for (const rx of patterns) {
    let m: RegExpExecArray | null;
    while ((m = rx.exec(s)) !== null) {
      const candidate = m[1].toLowerCase();
      if (!ignore.has(candidate)) found.add(candidate);
    }
  }
  return [...found];
}

export function getDefaultSkillRoots({
  cwd = process.cwd(),
  homeDir = os.homedir(),
  env = process.env,
}: GetDefaultSkillRootsOptions = {}): SkillRoot[] {
  const agentDir = String(env?.PI_CODING_AGENT_DIR || '').trim() || path.join(homeDir, '.pi', 'agent');
  const claudeDir = String(env?.CLAUDE_CONFIG_DIR || '').trim() || path.join(homeDir, '.claude');
  const codexDir = String(env?.CODEX_HOME || '').trim() || path.join(homeDir, '.codex');
  const xdgConfigDir = String(env?.XDG_CONFIG_HOME || '').trim() || path.join(homeDir, '.config');

  return [
    // Pi & Agent Skills standard (auto-loaded by Pi)
    { id: 'pi-user', label: 'Pi User (~/.pi/agent/skills)', dir: path.join(agentDir, 'skills'), loadedByPi: true },
    { id: 'pi-project', label: 'Pi Project (.pi/skills)', dir: path.join(cwd, '.pi', 'skills'), loadedByPi: true },
    { id: 'agents-user', label: 'Shared Agent Skills (~/.agents/skills)', dir: path.join(homeDir, '.agents', 'skills'), loadedByPi: true },
    { id: 'agents-project', label: 'Project Agent Skills (.agents/skills)', dir: path.join(cwd, '.agents', 'skills'), loadedByPi: true },

    // Major external AI coding harnesses (user + project)
    { id: 'claude-user', label: 'Claude Code (~/.claude/skills)', dir: path.join(claudeDir, 'skills'), loadedByPi: false },
    { id: 'claude-project', label: 'Claude Code Project (.claude/skills)', dir: path.join(cwd, '.claude', 'skills'), loadedByPi: false },
    { id: 'codex-user', label: 'OpenAI Codex (~/.codex/skills)', dir: path.join(codexDir, 'skills'), loadedByPi: false },
    { id: 'codex-project', label: 'OpenAI Codex Project (.codex/skills)', dir: path.join(cwd, '.codex', 'skills'), loadedByPi: false },
    { id: 'cursor-user', label: 'Cursor (~/.cursor/skills)', dir: path.join(homeDir, '.cursor', 'skills'), loadedByPi: false },
    { id: 'cursor-project', label: 'Cursor Project (.cursor/skills)', dir: path.join(cwd, '.cursor', 'skills'), loadedByPi: false },
    { id: 'gemini-user', label: 'Gemini / Antigravity (~/.gemini/config/skills)', dir: path.join(homeDir, '.gemini', 'config', 'skills'), loadedByPi: false },
    { id: 'gemini-cli-user', label: 'Gemini CLI (~/.gemini/skills)', dir: path.join(homeDir, '.gemini', 'skills'), loadedByPi: false },
    { id: 'gemini-project', label: 'Gemini Project (.gemini/skills)', dir: path.join(cwd, '.gemini', 'skills'), loadedByPi: false },
    { id: 'copilot-user', label: 'GitHub Copilot (~/.copilot/skills)', dir: path.join(homeDir, '.copilot', 'skills'), loadedByPi: false },
    { id: 'copilot-project', label: 'GitHub Copilot Project (.github/skills)', dir: path.join(cwd, '.github', 'skills'), loadedByPi: false },
    { id: 'opencode-user', label: 'OpenCode (~/.config/opencode/skills)', dir: path.join(xdgConfigDir, 'opencode', 'skills'), loadedByPi: false },
    { id: 'opencode-project', label: 'OpenCode Project (.opencode/skills)', dir: path.join(cwd, '.opencode', 'skills'), loadedByPi: false },
    { id: 'windsurf-user', label: 'Windsurf (~/.codeium/windsurf/skills)', dir: path.join(homeDir, '.codeium', 'windsurf', 'skills'), loadedByPi: false },
    { id: 'windsurf-project', label: 'Windsurf Project (.windsurf/skills)', dir: path.join(cwd, '.windsurf', 'skills'), loadedByPi: false },
    { id: 'cline-user', label: 'Cline (~/.cline/skills)', dir: path.join(homeDir, '.cline', 'skills'), loadedByPi: false },
    { id: 'cline-project', label: 'Cline Project (.clinerules/skills)', dir: path.join(cwd, '.clinerules', 'skills'), loadedByPi: false },
    { id: 'roo-user', label: 'Roo Code (~/.roo/skills)', dir: path.join(homeDir, '.roo', 'skills'), loadedByPi: false },
    { id: 'roo-project', label: 'Roo Code Project (.roo/skills)', dir: path.join(cwd, '.roo', 'skills'), loadedByPi: false },
  ];
}

async function collectSkillFilesRecursive(
  dir: string,
  depth: number,
  visitedRealDirs: Set<string>,
  outFiles: DiscoveredSkillFile[],
): Promise<void> {
  if (depth > MAX_SCAN_DEPTH) return;
  let realDir = dir;
  try {
    realDir = await fs.realpath(dir);
  } catch {
    return;
  }
  const realKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
  if (visitedRealDirs.has(realKey)) return;
  visitedRealDirs.add(realKey);

  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  // If this directory directly contains SKILL.md, treat it as a skill package root and do not recurse further.
  if (depth > 0) {
    const skillEntry = entries.find((e) => e.name === 'SKILL.md');
    if (skillEntry) {
      const fullPath = path.join(dir, 'SKILL.md');
      try {
        const st = await fs.stat(fullPath);
        if (st.isFile()) {
          outFiles.push({ dirName: path.basename(dir), filePath: fullPath });
          return;
        }
      } catch {
        // Broken symlink or unreadable file.
      }
    }
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const childPath = path.join(dir, entry.name);
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDir = (await fs.stat(childPath)).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDir) {
      await collectSkillFilesRecursive(childPath, depth + 1, visitedRealDirs, outFiles);
    }
  }
}

async function scanRootForSkills(root: SkillRoot, seenRealFiles: Set<string>): Promise<AuditedSkill[]> {
  const out: AuditedSkill[] = [];
  const discovered: DiscoveredSkillFile[] = [];
  await collectSkillFilesRecursive(root.dir, 0, new Set<string>(), discovered);

  for (const { dirName, filePath: skillFile } of discovered) {
    let realFile = skillFile;
    try {
      realFile = await fs.realpath(skillFile);
    } catch {
      continue;
    }
    const fileKey = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
    if (seenRealFiles.has(fileKey)) continue;
    seenRealFiles.add(fileKey);

    let raw: string;
    try {
      raw = await fs.readFile(skillFile, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseSkillMarkdown(raw);
    const name = String(parsed.frontmatter.name || dirName).trim();
    const description = String(parsed.frontmatter.description || '').trim();
    const disableModelInvocation = parsed.frontmatter['disable-model-invocation'] === true;

    const toolFindings: ToolFinding[] = [];
    for (const rule of NON_PI_TOOL_RULES) {
      rule.pattern.lastIndex = 0;
      const matches = parsed.body.match(rule.pattern);
      if (matches && matches.length > 0) {
        toolFindings.push({
          id: rule.id,
          kind: rule.kind,
          count: matches.length,
          note: rule.note,
        });
      }
    }

    const frontmatterFindings = detectFrontmatterFindings(parsed.frontmatter);
    if (!description) {
      frontmatterFindings.push({
        key: 'description',
        note: 'Missing `description` in frontmatter (Pi skips skills without a description).',
      });
    }

    const item: AuditedSkill = {
      rootId: root.id,
      rootLabel: root.label,
      loadedByPi: root.loadedByPi,
      dirName,
      name,
      description,
      disableModelInvocation,
      filePath: skillFile,
      bodyChars: parsed.body.length,
      bodyTokens: estimateTokens(parsed.body),
      promptTokens: 0,
      toolFindings,
      frontmatterFindings,
      referencedSkills: findReferencedSkillNames(raw).filter((r) => r !== name.toLowerCase()),
      missingSkillRefs: [],
    };
    item.promptTokens = estimatePromptEntryTokens(item);
    out.push(item);
  }
  return out;
}

export async function auditAllSkills({ roots = getDefaultSkillRoots() }: AuditAllSkillsOptions = {}): Promise<SkillAuditResult> {
  const all: AuditedSkill[] = [];
  const seenRootDirs = new Set<string>();
  const seenRealFiles = new Set<string>();
  for (const root of roots) {
    const resolvedDir = path.resolve(String(root?.dir || ''));
    const dirKey = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
    if (!resolvedDir || seenRootDirs.has(dirKey)) continue;
    seenRootDirs.add(dirKey);
    const found = await scanRootForSkills(root, seenRealFiles);
    all.push(...found);
  }

  const piLoadedNames = new Set(
    all.filter((s) => s.loadedByPi).map((s) => s.name.toLowerCase()),
  );

  // De-duplicate Pi-loaded skills by name (Pi keeps the first discovered skill).
  const seenPiNames = new Set<string>();
  let totalBaselinePromptTokens = 0;
  let piActiveAutoCount = 0;
  let piManualOnlyCount = 0;
  const duplicates: DuplicateSkillEntry[] = [];

  for (const s of all) {
    s.missingSkillRefs = s.referencedSkills.filter((ref) => !piLoadedNames.has(ref));
    if (s.loadedByPi) {
      const lower = s.name.toLowerCase();
      if (seenPiNames.has(lower)) {
        duplicates.push({ name: s.name, rootId: s.rootId, filePath: s.filePath });
      } else {
        seenPiNames.add(lower);
        if (s.disableModelInvocation) {
          piManualOnlyCount += 1;
        } else if (s.description) {
          piActiveAutoCount += 1;
          totalBaselinePromptTokens += s.promptTokens;
        }
      }
    }
  }

  const withNonPiTools = all.filter((s) => s.toolFindings.length > 0);
  const withFrontmatterIssues = all.filter((s) => s.frontmatterFindings.length > 0);
  const withMissingRefs = all.filter((s) => s.missingSkillRefs.length > 0);
  const nonPiOnly = all.filter((s) => !s.loadedByPi && !piLoadedNames.has(s.name.toLowerCase()));

  return {
    skills: all,
    piActiveAutoCount,
    piManualOnlyCount,
    totalBaselinePromptTokens,
    duplicates,
    withNonPiTools,
    withFrontmatterIssues,
    withMissingRefs,
    nonPiOnly,
  };
}

export function contractHomePath(rawPath: unknown, homeDir = os.homedir()): string {
  const clean = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!clean) return '';
  const normHome = String(homeDir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normHome) return clean;
  const cmpPath = process.platform === 'win32' ? clean.toLowerCase() : clean;
  const cmpHome = process.platform === 'win32' ? normHome.toLowerCase() : normHome;
  if (cmpPath === cmpHome) return '~';
  if (cmpPath.startsWith(`${cmpHome}/`)) {
    return `~${clean.slice(normHome.length)}`;
  }
  return clean;
}

/**
 * Deterministically convert a non-Pi `SKILL.md` (from Claude Code, Codex CLI,
 * Cursor, Gemini CLI / Antigravity, Copilot, OpenCode, Windsurf, Cline, or Roo)
 * into a clean Pi-native `SKILL.md`.
 * Returns `{ name, outputMarkdown, changes, warnings, promptTokensBefore, promptTokensAfter }`.
 */
export function adaptSkillContent(rawMarkdown: unknown, {
  targetName = '',
  disableModelInvocation = true,
  sourcePath = '',
  homeDir = os.homedir(),
}: AdaptSkillOptions = {}): AdaptSkillResult {
  const parsed = parseSkillMarkdown(rawMarkdown);
  const name = sanitizeSkillName(targetName || parsed.frontmatter.name || path.basename(path.dirname(sourcePath || 'skill')));
  const rawDescription = String(parsed.frontmatter.description || '').replace(/\s+/g, ' ').trim();
  const description = (rawDescription || `Pi-adapted skill: ${name}`).slice(0, MAX_SKILL_DESCRIPTION_CHARS);
  const promptTokensBefore = estimatePromptEntryTokens({ name, description, filePath: sourcePath, disableModelInvocation: false });

  let body = parsed.body;
  const changes: string[] = [];
  const warnings: string[] = [];

  for (const fm of detectFrontmatterFindings(parsed.frontmatter)) {
    warnings.push(fm.note);
  }
  if (!rawDescription) {
    warnings.push('Added fallback `description` (Pi requires a non-empty description to load a skill).');
  } else if (rawDescription.length > MAX_SKILL_DESCRIPTION_CHARS) {
    warnings.push(`Truncated \`description\` to ${MAX_SKILL_DESCRIPTION_CHARS} chars per Agent Skills / Pi spec.`);
  }

  for (const rule of NON_PI_TOOL_RULES) {
    rule.pattern.lastIndex = 0;
    const matches = body.match(rule.pattern);
    if (!matches || matches.length === 0) continue;
    if (rule.kind === 'tool' && rule.bareReplacement) {
      body = body.replace(rule.pattern, rule.bareReplacement);
      changes.push(`${rule.note} (${matches.length}x)`);
    } else {
      warnings.push(`${rule.note} (${matches.length}x)`);
    }
  }

  const displaySource = contractHomePath(sourcePath, homeDir);
  const headerNote = displaySource
    ? `<!-- Adapted for Pi from ${displaySource} via pi-skill-adapter -->\n`
    : '';
  const warnBlock = warnings.length > 0
    ? `> **Pi Adaptation Review Notes:**\n${warnings.map((w) => `> - ${w}`).join('\n')}\n\n`
    : '';

  const finalBody = `${headerNote}${warnBlock}${body.replace(/^\n+/, '')}`;
  const outputMarkdown = serializeSkillMarkdown({
    name,
    description,
    disableModelInvocation: Boolean(disableModelInvocation),
    extraFrontmatter: parsed.frontmatter,
    body: finalBody,
  });

  const promptTokensAfter = disableModelInvocation
    ? 0
    : estimatePromptEntryTokens({ name, description, filePath: sourcePath, disableModelInvocation: false });

  return {
    name,
    description,
    disableModelInvocation: Boolean(disableModelInvocation),
    outputMarkdown,
    changes,
    warnings,
    promptTokensBefore,
    promptTokensAfter,
  };
}

export function formatAuditReportMarkdown(audit: SkillAuditResult): string {
  const lines = [
    `### Pi Skill Audit`,
    `- **Auto-invocable Pi skills:** ${audit.piActiveAutoCount} (~**${audit.totalBaselinePromptTokens} tok/turn** in baseline system prompt)`,
    `- **Manual-only Pi skills (\`disable-model-invocation: true\`):** ${audit.piManualOnlyCount} (0 baseline tokens)`,
    `- **External harness skills available to convert:** ${audit.nonPiOnly.length}`,
  ];

  if (audit.nonPiOnly.length > 0) {
    const byRoot = new Map<string, number>();
    for (const s of audit.nonPiOnly) {
      byRoot.set(s.rootId, (byRoot.get(s.rootId) || 0) + 1);
    }
    const breakdown = [...byRoot.entries()].map(([id, n]) => `${id}: ${n}`).join(', ');
    lines.push(`- **External sources found:** ${breakdown}`);
  }

  if (audit.withNonPiTools.length > 0) {
    lines.push('', '#### Skills Referencing Non-Pi Tools');
    for (const s of audit.withNonPiTools.slice(0, 15)) {
      const tag = s.loadedByPi ? 'loaded by Pi' : s.rootId;
      const tools = s.toolFindings.map((f) => `${f.id}(${f.count})`).join(', ');
      lines.push(`- \`${s.name}\` (${tag}, ~${s.promptTokens} prompt tok): ${tools}`);
    }
  }

  if (Array.isArray(audit.withFrontmatterIssues) && audit.withFrontmatterIssues.length > 0) {
    lines.push('', '#### Skills With Non-Pi Frontmatter Directives');
    for (const s of audit.withFrontmatterIssues.slice(0, 10)) {
      const keys = s.frontmatterFindings.map((f) => `\`${f.key}\``).join(', ');
      lines.push(`- \`${s.name}\` (${s.rootId}): ${keys}`);
    }
  }

  if (audit.withMissingRefs.length > 0) {
    lines.push('', '#### Skills With Broken Cross-References');
    for (const s of audit.withMissingRefs.slice(0, 10)) {
      lines.push(`- \`${s.name}\` (${s.rootId}): missing ${s.missingSkillRefs.map((r) => `\`${r}\``).join(', ')}`);
    }
  }

  const heavyAuto = audit.skills
    .filter((s) => s.loadedByPi && !s.disableModelInvocation && s.promptTokens >= 70)
    .sort((a, b) => b.promptTokens - a.promptTokens);
  if (heavyAuto.length > 0) {
    lines.push('', '#### Top Prompt-Token Consumers (Consider `disable-model-invocation: true` or Project Scoping)');
    for (const s of heavyAuto.slice(0, 10)) {
      lines.push(`- \`${s.name}\` (${s.rootId}): ~${s.promptTokens} tok/turn`);
    }
  }

  lines.push('', 'Run `/adapt-skill <name-or-path>` to convert or optimize any skill into a Pi-native `SKILL.md`.');
  return lines.join('\n');
}
