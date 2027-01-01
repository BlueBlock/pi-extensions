/**
 * pi-skill-adapter — Zero-prompt-token on-demand skill auditor & converter for
 * Pi CLI and PiChamber (`pichamber.apiVersion: 1`).
 *
 * - Zero LLM tools, zero system-prompt hooks, zero rail panels (fits PiChamber's
 *   4-panel rail alongside the other extensions with zero overflow).
 * - `/audit-skills`: scans Pi, shared `.agents`, Claude Code, Codex CLI, Cursor,
 *   Gemini CLI / Antigravity, GitHub Copilot, OpenCode, Windsurf, Cline, and Roo
 *   skill directories for prompt-token overhead, non-Pi tool names, non-Pi
 *   frontmatter directives, and broken cross-references.
 * - `/adapt-skill [name-or-path]`: opens a `pichamber.form` (or CLI prompt) to
 *   convert any external harness skill into a clean Pi-native `SKILL.md` with
 *   optional `disable-model-invocation: true` (0 baseline prompt tokens) and
 *   explicit preview + confirmation before writing.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  adaptSkillContent,
  auditAllSkills,
  formatAuditReportMarkdown,
  getDefaultSkillRoots,
  sanitizeSkillName,
} from './lib/adapter.ts';
import type {
  AdaptSkillResult,
  AuditedSkill,
  GetDefaultSkillRootsOptions,
  SkillAuditResult,
  SkillRoot,
} from './lib/adapter.ts';

const CUSTOM_SOURCE_OPTION = 'Custom path (enter below)';

export interface GetPiUserSkillsDirOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface SkillAdapterExtensionOptions {
  getRoots?: (opts?: GetDefaultSkillRootsOptions) => SkillRoot[];
  getUserSkillsDir?: (opts?: GetPiUserSkillsDirOptions) => string;
}

interface PendingPreview {
  targetPath: string;
  adapted: AdaptSkillResult;
  sourcePath: string;
}

interface ShowCardOptions {
  id: string;
  title: string;
  body: string;
  actions?: PiChamberCardAction[];
}

function getPiChamber(): PiChamberAPI | null {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error && (error as { message?: unknown }).message) {
    return String((error as { message?: unknown }).message);
  }
  return String(error);
}

function getPiUserSkillsDir({ env = process.env, homeDir = os.homedir() }: GetPiUserSkillsDirOptions = {}): string {
  const agentDir = String(env?.PI_CODING_AGENT_DIR || '').trim() || path.join(homeDir, '.pi', 'agent');
  return path.join(agentDir, 'skills');
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export function createSkillAdapterExtension({
  getRoots = getDefaultSkillRoots,
  getUserSkillsDir = getPiUserSkillsDir,
}: SkillAdapterExtensionOptions = {}): (pi: PiExtensionAPI) => void {
  return function skillAdapterExtension(pi: PiExtensionAPI): void {
    if (process.env.PI_EXTENSION_CHILD === '1') return;

    const pendingPreviews = new Map<string, PendingPreview>();

    pi.on('session_shutdown', () => {
      pendingPreviews.clear();
    });

    const showCardOrNotify = async (ctx: PiContext, { id, title, body, actions = [] }: ShowCardOptions): Promise<void> => {
      const pichamber = getPiChamber();
      if (typeof pichamber?.card === 'function') {
        try {
          await pichamber.card(ctx, {
            id,
            title,
            component: 'markdown',
            props: { body },
            actions,
          });
          return;
        } catch {}
      }
      ctx?.ui?.notify?.(body, 'info');
    };

    const runAudit = async (ctx: PiContext): Promise<SkillAuditResult> => {
      const cwd = ctx?.cwd || process.cwd();
      const audit = await auditAllSkills({ roots: getRoots({ cwd }) });
      const md = formatAuditReportMarkdown(audit);
      await showCardOrNotify(ctx, {
        id: 'skill-adapter-audit',
        title: `Skill Audit (${audit.piActiveAutoCount} auto · ~${audit.totalBaselinePromptTokens} tok/turn)`,
        body: md,
        actions: [
          { label: 'Adapt a skill…', command: 'adapt-skill', variant: 'outline' },
        ],
      });
      return audit;
    };

    const runAdaptFlow = async (ctx: PiContext, rawArg = ''): Promise<void> => {
      const cwd = ctx?.cwd || process.cwd();
      const arg = String(rawArg || '').trim();
      const audit = await auditAllSkills({ roots: getRoots({ cwd }) });

      // Prefer non-Pi, tool-mismatched, or frontmatter-mismatched skills first in the picker.
      const sortedSkills = [...audit.skills].sort((a, b) => {
        const scoreA = (!a.loadedByPi ? 4 : 0)
          + (a.toolFindings.length > 0 ? 2 : 0)
          + ((a.frontmatterFindings?.length || 0) > 0 ? 1 : 0)
          + (a.missingSkillRefs.length > 0 ? 1 : 0);
        const scoreB = (!b.loadedByPi ? 4 : 0)
          + (b.toolFindings.length > 0 ? 2 : 0)
          + ((b.frontmatterFindings?.length || 0) > 0 ? 1 : 0)
          + (b.missingSkillRefs.length > 0 ? 1 : 0);
        return (scoreB - scoreA) || a.name.localeCompare(b.name);
      });

      const optionToSkill = new Map<string, AuditedSkill>();
      const options: string[] = [];
      for (const s of sortedSkills) {
        const tag = !s.loadedByPi ? s.rootId : (s.toolFindings.length > 0 ? `${s.rootId}, non-Pi tools` : s.rootId);
        const label = `${s.name} [${tag}]`;
        if (!optionToSkill.has(label)) {
          optionToSkill.set(label, s);
          options.push(label);
        }
      }
      options.push(CUSTOM_SOURCE_OPTION);

      let initialOption = options[0] || CUSTOM_SOURCE_OPTION;
      let initialCustomPath = '';
      if (arg) {
        const byName = sortedSkills.find((s) => s.name.toLowerCase() === arg.toLowerCase() || s.dirName.toLowerCase() === arg.toLowerCase());
        if (byName) {
          const matchedLabel = [...optionToSkill.entries()].find(([, v]) => v.filePath === byName.filePath)?.[0];
          if (matchedLabel) initialOption = matchedLabel;
        } else {
          initialOption = CUSTOM_SOURCE_OPTION;
          initialCustomPath = arg;
        }
      }

      let sourcePath = '';
      let targetName = '';
      let targetScope: 'user' | 'project' = 'user';
      let disableModelInvocation = true;

      const pichamber = getPiChamber();
      if (typeof pichamber?.form === 'function') {
        const values = await pichamber.form(ctx, 'Adapt Skill for Pi', [
          {
            id: 'sourceChoice',
            label: 'Source skill (non-Pi and tool-mismatched listed first)',
            type: 'select',
            options,
            initial: initialOption,
          },
          {
            id: 'customPath',
            label: 'Custom source SKILL.md path (optional)',
            type: 'text',
            placeholder: 'C:\\path\\to\\SKILL.md',
            initial: initialCustomPath,
          },
          {
            id: 'targetName',
            label: 'Target Pi skill name (leave blank to keep source name)',
            type: 'text',
            placeholder: 'e.g. release-checklist',
            initial: '',
          },
          {
            id: 'targetScope',
            label: 'Save destination',
            type: 'select',
            options: ['user (~/.pi/agent/skills)', 'project (.agents/skills)'],
            initial: 'user (~/.pi/agent/skills)',
          },
          {
            id: 'disableModelInvocation',
            label: 'Manual-only (/skill:name, 0 baseline prompt tokens — recommended for project runbooks)',
            type: 'checkbox',
            initial: 'true',
          },
        ]);
        if (!values) return;

        const custom = String(values.customPath || '').trim();
        const picked = optionToSkill.get(String(values.sourceChoice || ''));
        sourcePath = custom || picked?.filePath || '';
        targetName = String(values.targetName || '').trim() || picked?.name || '';
        targetScope = String(values.targetScope || '').startsWith('project') ? 'project' : 'user';
        disableModelInvocation = values.disableModelInvocation !== 'false' && values.disableModelInvocation !== false;
      } else {
        let picked: AuditedSkill | null = arg
          ? (sortedSkills.find((s) => s.name.toLowerCase() === arg.toLowerCase() || s.filePath === arg) ?? null)
          : null;
        if (!picked && !arg && options.length > 1 && typeof ctx?.ui?.select === 'function') {
          const choice = await ctx.ui.select('Choose skill to adapt for Pi', options);
          if (!choice) return;
          picked = optionToSkill.get(choice) || null;
        }
        sourcePath = picked?.filePath || arg || String((await ctx?.ui?.input?.('Source SKILL.md path', '')) || '').trim();
        if (!sourcePath) return;
        targetName = picked?.name || '';
        if (typeof ctx?.ui?.select === 'function') {
          const scopeChoice = await ctx.ui.select('Save destination', ['user (~/.pi/agent/skills)', 'project (.agents/skills)']);
          if (scopeChoice?.startsWith('project')) targetScope = 'project';
        }
        if (typeof ctx?.ui?.confirm === 'function') {
          disableModelInvocation = Boolean(await ctx.ui.confirm(
            'Disable automatic model invocation?',
            'Set disable-model-invocation: true (0 baseline prompt tokens, invoke via /skill:<name>)?',
          ));
        }
      }

      if (!sourcePath) {
        ctx?.ui?.notify?.('Please select a source skill or enter a SKILL.md path.', 'warning');
        return;
      }

      let resolvedSourcePath = path.isAbsolute(sourcePath) ? sourcePath : path.resolve(cwd, sourcePath);
      try {
        const st = await fs.stat(resolvedSourcePath);
        if (st.isDirectory()) {
          resolvedSourcePath = path.join(resolvedSourcePath, 'SKILL.md');
        }
      } catch {
        // Fall through to readFile error handler.
      }

      let raw: string;
      try {
        raw = await fs.readFile(resolvedSourcePath, 'utf8');
      } catch (error) {
        ctx?.ui?.notify?.(`Could not read source skill at ${resolvedSourcePath}: ${getErrorMessage(error)}`, 'error');
        return;
      }

      const adapted = adaptSkillContent(raw, {
        targetName,
        disableModelInvocation,
        sourcePath: resolvedSourcePath,
      });

      const destRoot = targetScope === 'project'
        ? path.join(cwd, '.agents', 'skills')
        : getUserSkillsDir();
      const targetPath = path.join(destRoot, sanitizeSkillName(adapted.name), 'SKILL.md');
      const previewId = `${sanitizeSkillName(adapted.name).slice(0, 24)}-${crypto.randomBytes(3).toString('hex')}`;
      if (pendingPreviews.size >= 25) {
        const oldestKey = pendingPreviews.keys().next().value;
        if (oldestKey) pendingPreviews.delete(oldestKey);
      }
      pendingPreviews.set(previewId, { targetPath, adapted, sourcePath: resolvedSourcePath });

      const existsAlready = await fileExists(targetPath);
      const previewLines = [
        `**Source:** \`${resolvedSourcePath}\``,
        `**Destination:** \`${targetPath}\`${existsAlready ? ' *(will overwrite after confirmation)*' : ' *(new file)*'}`,
        `**Prompt cost:** ~${adapted.promptTokensBefore} tok/turn → **${adapted.promptTokensAfter} tok/turn** (${adapted.disableModelInvocation ? 'manual `/skill:' + adapted.name + '`' : 'auto-invocable'})`,
        '',
        adapted.changes.length > 0
          ? `**Automatic Pi tool rewrites (${adapted.changes.length}):**\n${adapted.changes.map((c) => `- ${c}`).join('\n')}`
          : '**Automatic Pi tool rewrites:** None needed (already Pi-clean).',
      ];
      if (adapted.warnings.length > 0) {
        previewLines.push('', `**Manual review notes (${adapted.warnings.length}):**\n${adapted.warnings.map((w) => `- ${w}`).join('\n')}`);
      }
      previewLines.push('', '```markdown', adapted.outputMarkdown.slice(0, 1800) + (adapted.outputMarkdown.length > 1800 ? '\n… [preview truncated]' : ''), '```');
      if (typeof getPiChamber()?.card !== 'function') {
        previewLines.push('', `Run \`/adapt-skill-apply ${previewId}\` to write this skill.`);
      }

      await showCardOrNotify(ctx, {
        id: `skill-adapt-${previewId}`.slice(0, 64),
        title: `Skill Adapt Preview: ${adapted.name}`,
        body: previewLines.join('\n'),
        actions: [
          {
            label: existsAlready ? 'Overwrite Pi Skill' : 'Write Pi Skill',
            command: 'adapt-skill-apply',
            args: previewId,
            variant: 'default',
            confirm: existsAlready
              ? `Overwrite existing skill at ${targetPath}?`
              : `Write adapted Pi skill to ${targetPath}?`,
          },
        ],
      });
    };

    const applyPreview = async (ctx: PiContext, previewIdArg = ''): Promise<void> => {
      const id = String(previewIdArg || '').trim();
      const entry = pendingPreviews.get(id);
      if (!entry) {
        ctx?.ui?.notify?.('Preview not found or expired. Re-run /adapt-skill.', 'warning');
        return;
      }
      const existsAlready = await fileExists(entry.targetPath);
      if (existsAlready && !getPiChamber()?.card && typeof ctx?.ui?.confirm === 'function') {
        const ok = await ctx.ui.confirm('Overwrite existing Pi skill?', `Overwrite ${entry.targetPath}?`);
        if (!ok) return;
      }
      try {
        await fs.mkdir(path.dirname(entry.targetPath), { recursive: true });
        await fs.writeFile(entry.targetPath, entry.adapted.outputMarkdown, 'utf8');
        pendingPreviews.delete(id);
        await showCardOrNotify(ctx, {
          id: `skill-adapt-${id}`.slice(0, 64),
          title: `Pi Skill Saved: ${entry.adapted.name}`,
          body: [
            `Saved Pi-native skill to \`${entry.targetPath}\`.`,
            `Run \`/reload\` in Pi (or start a new session in PiChamber) to load \`/skill:${entry.adapted.name}\`.`,
          ].join('\n'),
        });
      } catch (error) {
        ctx?.ui?.notify?.(`Failed to write ${entry.targetPath}: ${getErrorMessage(error)}`, 'error');
      }
    };

    pi.registerCommand('audit-skills', {
      description: 'Audit Pi, .agents, Claude, Codex, Cursor, Gemini, Copilot, OpenCode, Windsurf, Cline & Roo skills',
      handler: async (_args, ctx) => {
        await runAudit(ctx);
      },
    });

    pi.registerCommand('adapt-skill', {
      description: 'Convert a Claude, Codex, Cursor, Gemini, Copilot, OpenCode, Windsurf, Cline, or Roo skill into Pi SKILL.md',
      handler: async (args, ctx) => {
        await runAdaptFlow(ctx, args);
      },
    });

    pi.registerCommand('adapt-skill-apply', {
      description: 'Write a previewed adapted skill to disk',
      handler: async (args, ctx) => {
        await applyPreview(ctx, args);
      },
    });
  };
}

export default createSkillAdapterExtension();
