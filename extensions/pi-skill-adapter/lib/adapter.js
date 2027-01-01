/**
 * Pure skill discovery, frontmatter parser/serializer, non-Pi tool & token
 * auditor, and deterministic Gemini/Antigravity/Claude -> Pi SKILL.md converter.
 *
 * Zero external dependencies (`node:*` only).
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

export const CHARS_PER_TOKEN = 4;

/**
 * Known non-Pi tool names / harness directives found in Antigravity/Gemini,
 * Claude Code, and Cursor skills, mapped to Pi equivalents or manual-review notes.
 */
export const NON_PI_TOOL_RULES = Object.freeze([
  Object.freeze({
    id: 'run_command',
    pattern: /\brun_command\b/g,
    replacement: '`bash` / `powershell`',
    bareReplacement: 'bash',
    kind: 'tool',
    note: 'Replaced `run_command` with Pi shell tool (`bash`).',
  }),
  Object.freeze({
    id: 'read_file',
    pattern: /\bread_file\b/g,
    replacement: 'read',
    bareReplacement: 'read',
    kind: 'tool',
    note: 'Replaced `read_file` with Pi `read` tool.',
  }),
  Object.freeze({
    id: 'edit_file',
    pattern: /\bedit_file\b/g,
    replacement: 'edit',
    bareReplacement: 'edit',
    kind: 'tool',
    note: 'Replaced `edit_file` with Pi `edit` tool.',
  }),
  Object.freeze({
    id: 'write_file',
    pattern: /\bwrite_file\b/g,
    replacement: 'write',
    bareReplacement: 'write',
    kind: 'tool',
    note: 'Replaced `write_file` with Pi `write` tool.',
  }),
  Object.freeze({
    id: 'invoke_subagent',
    pattern: /\binvoke_subagent\b/g,
    replacement: 'subagent',
    bareReplacement: 'subagent',
    kind: 'tool',
    note: 'Replaced `invoke_subagent` with Pi `subagent` tool.',
  }),
  Object.freeze({
    id: 'manage_subagents',
    pattern: /\bmanage_subagents\b/g,
    replacement: 'subagent',
    bareReplacement: 'subagent',
    kind: 'tool',
    note: 'Replaced `manage_subagents` with Pi `subagent` tool.',
  }),
  Object.freeze({
    id: 'ask_question',
    pattern: /\bask_question\b/g,
    replacement: 'pichamber.choose / direct question',
    bareReplacement: 'direct question',
    kind: 'tool',
    note: 'Replaced `ask_question` with direct user prompt.',
  }),
  Object.freeze({
    id: 'search_web',
    pattern: /\bsearch_web\b/g,
    replacement: null,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References `search_web` (no built-in cloud web search in local-only Pi; review manually).',
  }),
  Object.freeze({
    id: 'update_steps',
    pattern: /\b(?:update_steps|update_focus)\b/g,
    replacement: null,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Antigravity UI progress tools (`update_steps`/`update_focus`), which do not exist in Pi.',
  }),
  Object.freeze({
    id: 'plugin_card',
    pattern: /<plugin-card\b/gi,
    replacement: null,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Antigravity `<plugin-card>` markup (not rendered in Pi).',
  }),
  Object.freeze({
    id: 'browser_subagent',
    pattern: /\bbrowser subagent\b/gi,
    replacement: null,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Antigravity `browser` subagent (use Playwright or PiChamber Server Browser in Pi).',
  }),
  Object.freeze({
    id: 'claude_todowrite',
    pattern: /\b(?:TodoWrite|NotebookEdit|MultiEdit)\b/g,
    replacement: null,
    bareReplacement: null,
    kind: 'unsupported',
    note: 'References Claude Code tool (`TodoWrite`/`NotebookEdit`/`MultiEdit`); adapt to Pi `edit`/`write`.',
  }),
]);

export function sanitizeSkillName(raw) {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'adapted-skill';
}

export function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  return Math.max(1, Math.ceil(s.length / CHARS_PER_TOKEN));
}

/**
 * Parse a `SKILL.md` YAML frontmatter block cleanly without external YAML deps.
 * Supports quoted/unquoted scalars and folded/literal multiline blocks (`>`, `>-`, `|`, `|-`).
 */
export function parseSkillMarkdown(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) {
    return { hasFrontmatter: false, frontmatter: {}, rawFrontmatter: '', body: text };
  }

  const rawFrontmatter = match[1];
  const body = match[2];
  const frontmatter = {};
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
      const blockLines = [];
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

function escapeYamlString(str) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  return `'${clean.replace(/'/g, "''")}'`;
}

export function serializeSkillMarkdown({ name, description, disableModelInvocation = false, extraFrontmatter = {}, body = '' }) {
  const lines = [
    '---',
    `name: ${sanitizeSkillName(name)}`,
    `description: ${escapeYamlString(description || `Adapted Pi skill: ${name}`)}`,
  ];
  if (disableModelInvocation) {
    lines.push('disable-model-invocation: true');
  }
  for (const [k, v] of Object.entries(extraFrontmatter || {})) {
    if (k === 'name' || k === 'description' || k === 'disable-model-invocation') continue;
    if (typeof v === 'boolean') lines.push(`${k}: ${v ? 'true' : 'false'}`);
    else if (typeof v === 'string' && v.trim()) lines.push(`${k}: ${escapeYamlString(v)}`);
  }
  lines.push('---', '');
  return `${lines.join('\n')}${String(body || '').replace(/^\n+/, '')}`;
}

/**
 * Estimate how many tokens a skill adds to Pi's baseline system prompt `<available_skills>` XML.
 */
export function estimatePromptEntryTokens(skill) {
  if (!skill || skill.disableModelInvocation) return 0;
  const xml = `  <skill>\n    <name>${skill.name}</name>\n    <description>${skill.description || ''}</description>\n    <location>${skill.filePath || ''}</location>\n  </skill>\n`;
  return estimateTokens(xml);
}

/**
 * Find sibling skill references like "use the `arena` skill" or "(use figure-it-out)"
 * and check them against the set of available Pi skill names.
 */
export function findReferencedSkillNames(text) {
  const found = new Set();
  const s = String(text || '');
  const patterns = [
    /\b(?:the\s+)?(?:local\s+)?`([a-z0-9][a-z0-9-]{1,40})`\s+skill\b/gi,
    /\bskill\s+`([a-z0-9][a-z0-9-]{1,40})`/gi,
    /\(use\s+`?([a-z0-9][a-z0-9-]{2,40})`?\)/gi,
  ];
  const ignore = new Set(['the', 'this', 'that', 'any', 'your', 'pi', 'new', 'one', 'read', 'edit', 'bash']);
  for (const rx of patterns) {
    let m;
    while ((m = rx.exec(s)) !== null) {
      const candidate = m[1].toLowerCase();
      if (!ignore.has(candidate)) found.add(candidate);
    }
  }
  return [...found];
}

export function getDefaultSkillRoots({ cwd = process.cwd(), homeDir = os.homedir(), env = process.env } = {}) {
  const agentDir = String(env?.PI_CODING_AGENT_DIR || '').trim() || path.join(homeDir, '.pi', 'agent');
  return [
    { id: 'pi-user', label: 'Pi User (~/.pi/agent/skills)', dir: path.join(agentDir, 'skills'), loadedByPi: true },
    { id: 'agents-user', label: 'Shared Agent Skills (~/.agents/skills)', dir: path.join(homeDir, '.agents', 'skills'), loadedByPi: true },
    { id: 'project-agents', label: 'Project (.agents/skills)', dir: path.join(cwd, '.agents', 'skills'), loadedByPi: true },
    { id: 'gemini-user', label: 'Gemini / Antigravity (~/.gemini/config/skills)', dir: path.join(homeDir, '.gemini', 'config', 'skills'), loadedByPi: false },
    { id: 'claude-user', label: 'Claude Code (~/.claude/skills)', dir: path.join(homeDir, '.claude', 'skills'), loadedByPi: false },
    { id: 'cursor-user', label: 'Cursor (~/.cursor/skills)', dir: path.join(homeDir, '.cursor', 'skills'), loadedByPi: false },
  ];
}

async function scanRootForSkills(root) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(root.dir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillDir = path.join(root.dir, entry.name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    let raw;
    try {
      raw = await fs.readFile(skillFile, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseSkillMarkdown(raw);
    const name = String(parsed.frontmatter.name || entry.name).trim();
    const description = String(parsed.frontmatter.description || '').trim();
    const disableModelInvocation = parsed.frontmatter['disable-model-invocation'] === true;

    const toolFindings = [];
    for (const rule of NON_PI_TOOL_RULES) {
      rule.pattern.lastIndex = 0;
      const matches = raw.match(rule.pattern);
      if (matches && matches.length > 0) {
        toolFindings.push({
          id: rule.id,
          kind: rule.kind,
          count: matches.length,
          note: rule.note,
        });
      }
    }

    const item = {
      rootId: root.id,
      rootLabel: root.label,
      loadedByPi: root.loadedByPi,
      dirName: entry.name,
      name,
      description,
      disableModelInvocation,
      filePath: skillFile,
      bodyChars: parsed.body.length,
      bodyTokens: estimateTokens(parsed.body),
      promptTokens: 0,
      toolFindings,
      referencedSkills: findReferencedSkillNames(raw).filter((r) => r !== name.toLowerCase()),
      missingSkillRefs: [],
    };
    item.promptTokens = estimatePromptEntryTokens(item);
    out.push(item);
  }
  return out;
}

export async function auditAllSkills({ roots = getDefaultSkillRoots() } = {}) {
  const all = [];
  const seenRootDirs = new Set();
  for (const root of roots) {
    const resolvedDir = path.resolve(String(root?.dir || ''));
    const dirKey = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
    if (!resolvedDir || seenRootDirs.has(dirKey)) continue;
    seenRootDirs.add(dirKey);
    const found = await scanRootForSkills(root);
    all.push(...found);
  }

  const piLoadedNames = new Set(
    all.filter((s) => s.loadedByPi).map((s) => s.name.toLowerCase()),
  );

  // De-duplicate Pi-loaded skills by name (Pi keeps the first discovered skill).
  const seenPiNames = new Set();
  let totalBaselinePromptTokens = 0;
  let piActiveAutoCount = 0;
  let piManualOnlyCount = 0;
  const duplicates = [];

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
        } else {
          piActiveAutoCount += 1;
          totalBaselinePromptTokens += s.promptTokens;
        }
      }
    }
  }

  const withNonPiTools = all.filter((s) => s.toolFindings.length > 0);
  const withMissingRefs = all.filter((s) => s.missingSkillRefs.length > 0);
  const nonPiOnly = all.filter((s) => !s.loadedByPi && !piLoadedNames.has(s.name.toLowerCase()));

  return {
    skills: all,
    piActiveAutoCount,
    piManualOnlyCount,
    totalBaselinePromptTokens,
    duplicates,
    withNonPiTools,
    withMissingRefs,
    nonPiOnly,
  };
}

export function contractHomePath(rawPath, homeDir = os.homedir()) {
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
 * Deterministically convert a non-Pi `SKILL.md` into a Pi-native `SKILL.md`.
 * Returns `{ name, outputMarkdown, changes, warnings, promptTokensBefore, promptTokensAfter }`.
 */
export function adaptSkillContent(rawMarkdown, {
  targetName = '',
  disableModelInvocation = true,
  sourcePath = '',
  homeDir = os.homedir(),
} = {}) {
  const parsed = parseSkillMarkdown(rawMarkdown);
  const name = sanitizeSkillName(targetName || parsed.frontmatter.name || path.basename(path.dirname(sourcePath || 'skill')));
  const description = String(parsed.frontmatter.description || `Pi-adapted skill: ${name}`).trim();
  const promptTokensBefore = estimatePromptEntryTokens({ name, description, filePath: sourcePath, disableModelInvocation: false });

  let body = parsed.body;
  const changes = [];
  const warnings = [];

  for (const rule of NON_PI_TOOL_RULES) {
    rule.pattern.lastIndex = 0;
    const matches = body.match(rule.pattern);
    if (!matches || matches.length === 0) continue;
    if (rule.kind === 'tool' && rule.bareReplacement) {
      // Preserve backtick code spans cleanly without double-backticking.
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

export function formatAuditReportMarkdown(audit) {
  const lines = [
    `### Pi Skill Audit`,
    `- **Auto-invocable Pi skills:** ${audit.piActiveAutoCount} (~**${audit.totalBaselinePromptTokens} tok/turn** in baseline system prompt)`,
    `- **Manual-only Pi skills (\`disable-model-invocation: true\`):** ${audit.piManualOnlyCount} (0 baseline tokens)`,
    `- **Non-Pi-only skills available to convert:** ${audit.nonPiOnly.length}`,
  ];

  if (audit.withNonPiTools.length > 0) {
    lines.push('', '#### Skills Referencing Non-Pi Tools');
    for (const s of audit.withNonPiTools.slice(0, 15)) {
      const tag = s.loadedByPi ? 'loaded by Pi' : s.rootId;
      const tools = s.toolFindings.map((f) => `${f.id}(${f.count})`).join(', ');
      lines.push(`- \`${s.name}\` (${tag}, ~${s.promptTokens} prompt tok): ${tools}`);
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
