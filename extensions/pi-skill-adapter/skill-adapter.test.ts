import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { createSkillAdapterExtension } from './index.ts';
import {
  adaptSkillContent,
  auditAllSkills,
  formatAuditReportMarkdown,
  getDefaultSkillRoots,
  parseSkillMarkdown,
  sanitizeSkillName,
} from './lib/adapter.ts';

type FakeEventHandler = (event: unknown, ctx: PiContext) => unknown;

interface FakePi extends PiExtensionAPI {
  handlers: Map<string, FakeEventHandler[]>;
  commands: Map<string, PiCommandDefinition>;
  readonly registeredTools: number;
}

function createFakePi(): FakePi {
  const handlers = new Map<string, FakeEventHandler[]>();
  const commands = new Map<string, PiCommandDefinition>();
  let registeredTools = 0;
  return {
    handlers,
    commands,
    get registeredTools() { return registeredTools; },
    registerTool() { registeredTools += 1; },
    on(ev, fn) {
      let list = handlers.get(ev);
      if (!list) {
        list = [];
        handlers.set(ev, list);
      }
      list.push(fn);
    },
    registerCommand(name, def) { commands.set(name, def); },
  };
}

test('parseSkillMarkdown parses single-line and folded >- YAML frontmatter cleanly', () => {
  const raw = [
    '---',
    'name: demo-skill',
    'description: >-',
    '  Line one of description',
    '  and line two.',
    'disable-model-invocation: true',
    '---',
    '',
    '# Demo',
    'Use `run_command` and `read_file`.',
  ].join('\n');
  const parsed = parseSkillMarkdown(raw);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.frontmatter.name, 'demo-skill');
  assert.equal(parsed.frontmatter.description, 'Line one of description and line two.');
  assert.equal(parsed.frontmatter['disable-model-invocation'], true);
  assert.match(parsed.body, /# Demo/);
});

test('adaptSkillContent rewrites Antigravity/Gemini tools to Pi equivalents, contracts homeDir to ~, flags unsupported refs, and sets disable-model-invocation', () => {
  const src = [
    '---',
    'name: ui-verify',
    'description: Verify desktop UI layout',
    '---',
    '',
    '1. Call `run_command` to launch build.',
    '2. Inspect PNGs with `read_file` and patch via `edit_file` or `write_file`.',
    '3. Delegate with `invoke_subagent` and track with `update_steps`.',
  ].join('\n');

  const out = adaptSkillContent(src, {
    disableModelInvocation: true,
    homeDir: 'C:\\Users\\demo',
    sourcePath: 'C:\\Users\\demo\\.gemini\\config\\skills\\ui-verify\\SKILL.md',
  });

  assert.equal(out.name, 'ui-verify');
  assert.equal(out.promptTokensAfter, 0);
  assert.ok(out.promptTokensBefore > 0);
  assert.ok(out.changes.length >= 4);
  assert.equal(out.warnings.length, 1);
  assert.match(out.outputMarkdown, /disable-model-invocation: true/);
  assert.match(out.outputMarkdown, /~\/\.gemini\/config\/skills\/ui-verify\/SKILL\.md/);
  assert.doesNotMatch(out.outputMarkdown, /Users\/demo/i);
  assert.match(out.outputMarkdown, /`bash`/);
  assert.match(out.outputMarkdown, /`read`/);
  assert.match(out.outputMarkdown, /`edit`/);
  assert.match(out.outputMarkdown, /`write`/);
  assert.match(out.outputMarkdown, /`subagent`/);
  assert.match(out.outputMarkdown, /Pi Adaptation Review Notes/);
});

test('auditAllSkills detects baseline prompt tokens, non-Pi tool refs, missing sibling skills, deduplicates identical root dirs, and finds non-Pi-only candidates', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-skill-audit-'));
  try {
    const piDir = path.join(tmp, 'pi-skills');
    const geminiDir = path.join(tmp, 'gemini-skills');
    await fs.mkdir(path.join(piDir, 'blast-radius'), { recursive: true });
    await fs.mkdir(path.join(geminiDir, 'ui-verify'), { recursive: true });

    await fs.writeFile(
      path.join(piDir, 'blast-radius', 'SKILL.md'),
      '---\nname: blast-radius\ndescription: Check blast radius (use figure-it-out) or the `arena` skill.\n---\nRun code.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(geminiDir, 'ui-verify', 'SKILL.md'),
      '---\nname: ui-verify\ndescription: Desktop UI verify\n---\nUse `run_command` and `read_file`.\n',
      'utf8',
    );

    const audit = await auditAllSkills({
      roots: [
        { id: 'pi-user', label: 'Pi User', dir: piDir, loadedByPi: true },
        { id: 'project-agents', label: 'Duplicate Pi Root', dir: piDir, loadedByPi: true },
        { id: 'gemini-user', label: 'Gemini', dir: geminiDir, loadedByPi: false },
      ],
    });

    assert.equal(audit.piActiveAutoCount, 1);
    assert.equal(audit.duplicates.length, 0, 'Identical root paths must be deduplicated');
    assert.ok(audit.totalBaselinePromptTokens > 0);
    assert.equal(audit.nonPiOnly.length, 1);
    assert.equal(audit.nonPiOnly[0].name, 'ui-verify');
    assert.equal(audit.withNonPiTools.length, 1);
    assert.equal(audit.withMissingRefs.length, 1);
    assert.deepEqual(audit.withMissingRefs[0].missingSkillRefs.sort(), ['arena', 'figure-it-out']);

    const md = formatAuditReportMarkdown(audit);
    assert.match(md, /ui-verify/);
    assert.match(md, /arena/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('extension registers zero tools and adapts + writes a Pi skill in both PiChamber and plain Pi CLI modes', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-skill-ext-'));
  const geminiDir = path.join(tmp, 'gemini-skills');
  const piUserDir = path.join(tmp, 'pi-user-skills');
  const cards: PiChamberCardConfig[] = [];

  globalThis.pichamber = {
    apiVersion: 1,
    card: async (_ctx, c) => { cards.push(c); },
    form: async (_ctx, _title, fields) => {
      assert.ok(fields.every((f) => !('defaultValue' in f)));
      return {
        sourceChoice: fields[0].options?.[0] ?? '',
        customPath: '',
        targetName: 'ui-verify',
        targetScope: 'user (~/.pi/agent/skills)',
        disableModelInvocation: 'true',
      };
    },
  };

  try {
    await fs.mkdir(path.join(geminiDir, 'ui-verify'), { recursive: true });
    await fs.writeFile(
      path.join(geminiDir, 'ui-verify', 'SKILL.md'),
      '---\nname: ui-verify\ndescription: Verify desktop UI app\n---\nRun `run_command` and `read_file`.\n',
      'utf8',
    );

    const fakePi = createFakePi();
    const ext = createSkillAdapterExtension({
      getRoots: () => [{ id: 'gemini-user', label: 'Gemini', dir: geminiDir, loadedByPi: false }],
      getUserSkillsDir: () => piUserDir,
    });
    ext(fakePi);
    assert.equal(fakePi.registeredTools, 0);

    const ctx: PiContext = { cwd: tmp, ui: { notify: () => {} } };
    const auditCmd = fakePi.commands.get('audit-skills');
    const adaptCmd = fakePi.commands.get('adapt-skill');
    const applyCmd = fakePi.commands.get('adapt-skill-apply');
    assert.ok(auditCmd && adaptCmd && applyCmd);

    await auditCmd.handler('', ctx);
    assert.equal(cards.length, 1);
    assert.match(String(cards[0].props?.body ?? ''), /ui-verify/);

    await adaptCmd.handler('ui-verify', ctx);
    assert.equal(cards.length, 2);
    const applyAction = cards[1].actions?.find((a) => a.command === 'adapt-skill-apply');
    assert.ok(applyAction?.args);

    await applyCmd.handler(applyAction.args, ctx);
    const written = await fs.readFile(path.join(piUserDir, 'ui-verify', 'SKILL.md'), 'utf8');
    assert.match(written, /disable-model-invocation: true/);
    assert.match(written, /`bash`/);
    assert.match(written, /`read`/);

    // Plain Pi CLI fallback: directory arg resolves SKILL.md and notifies exact /adapt-skill-apply <id>.
    globalThis.pichamber = undefined;
    const cliNotes: string[] = [];
    const cliCtx: PiContext = {
      cwd: tmp,
      ui: {
        notify: (msg) => { cliNotes.push(String(msg)); },
        select: async () => 'project (.agents/skills)',
        confirm: async () => false,
      },
    };
    await adaptCmd.handler(path.join('gemini-skills', 'ui-verify'), cliCtx);
    const previewNote = cliNotes[cliNotes.length - 1] || '';
    const applyMatch = /\/adapt-skill-apply\s+([a-z0-9-]+)/i.exec(previewNote);
    assert.ok(applyMatch, 'Plain Pi CLI preview must include runnable /adapt-skill-apply <id>');
    await applyCmd.handler(applyMatch[1], cliCtx);
    const projWritten = await fs.readFile(path.join(tmp, '.agents', 'skills', 'ui-verify', 'SKILL.md'), 'utf8');
    assert.doesNotMatch(projWritten, /disable-model-invocation: true/);
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('adapts Claude Code, Codex CLI, Cursor/Windsurf, Copilot, and Cline/Roo skills without mangling plain English prose', () => {
  // 1. Claude Code: backticked PascalCase tools + non-Pi frontmatter, preserving plain English words.
  const claudeSrc = [
    '---',
    'name: pr--review',
    'description: Review PR diffs thoroughly',
    'allowed-tools: Read, Bash(git:*), Glob',
    'context: fork',
    'agent: reviewer',
    'hooks: pre-tool',
    '---',
    '',
    'Read the docs first and run a Bash script for your Task list.',
    'Use `Read`, `Edit`, `Write`, `Bash`, `Grep`, `Glob`, `LS`, `Task`, `WebFetch`, and `TodoWrite`.',
  ].join('\n');
  const claudeOut = adaptSkillContent(claudeSrc, { disableModelInvocation: true });
  assert.equal(claudeOut.name, 'pr-review', 'Consecutive hyphens must collapse per Agent Skills spec');
  assert.match(claudeOut.outputMarkdown, /Read the docs first and run a Bash script for your Task list\./, 'Plain prose must not be mangled');
  assert.match(claudeOut.outputMarkdown, /Use `read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`, `Task`, `WebFetch`, and `TodoWrite`\./);
  assert.doesNotMatch(claudeOut.outputMarkdown, /^allowed-tools:/m);
  assert.doesNotMatch(claudeOut.outputMarkdown, /^context:/m);
  assert.doesNotMatch(claudeOut.outputMarkdown, /^agent:/m);
  assert.doesNotMatch(claudeOut.outputMarkdown, /^hooks:/m);
  assert.ok(claudeOut.warnings.some((w) => /context/.test(w)));
  assert.ok(claudeOut.warnings.some((w) => /allowed-tools/.test(w)));
  assert.ok(claudeOut.warnings.some((w) => /WebFetch/.test(w)));
  assert.ok(claudeOut.warnings.some((w) => /TodoWrite/.test(w)));
  assert.ok(claudeOut.warnings.some((w) => /`Task`/.test(w)));

  // 2. OpenAI Codex CLI
  const codexSrc = '---\nname: codex-flow\ndescription: Codex helper\n---\nRun `exec_command`, patch with `apply_patch`, delegate via `spawn_agent`, track with `update_plan`.\n';
  const codexOut = adaptSkillContent(codexSrc);
  assert.match(codexOut.outputMarkdown, /Run `bash`, patch with `edit`, delegate via `subagent`/);
  assert.ok(codexOut.warnings.some((w) => /update_plan/.test(w)));

  // 3. Cursor / Windsurf
  const cursorSrc = '---\nname: cursor-flow\ndescription: Cursor helper\nglobs: "*.ts"\nalwaysApply: true\n---\nUse `run_terminal_cmd`, `codebase_search`, `file_search`, `list_dir`, and `delete_file`.\n';
  const cursorOut = adaptSkillContent(cursorSrc);
  assert.match(cursorOut.outputMarkdown, /Use `bash`, `grep`, `find`, `ls`, and `delete_file`/);
  assert.doesNotMatch(cursorOut.outputMarkdown, /^globs:/m);
  assert.doesNotMatch(cursorOut.outputMarkdown, /^alwaysApply:/m);
  assert.ok(cursorOut.warnings.some((w) => /delete_file/.test(w)));

  // 4. GitHub Copilot / VS Code
  const copilotSrc = '---\nname: copilot-flow\ndescription: Copilot helper\napplyTo: "**/*.js"\n---\nUse `run_in_terminal`, `create_file`, `replace_string_in_file`, and `fetch_webpage`.\n';
  const copilotOut = adaptSkillContent(copilotSrc);
  assert.match(copilotOut.outputMarkdown, /Use `bash`, `write`, `edit`, and `fetch_webpage`/);
  assert.doesNotMatch(copilotOut.outputMarkdown, /^applyTo:/m);
  assert.ok(copilotOut.warnings.some((w) => /fetch_webpage/.test(w)));

  // 5. Cline / Roo Code + missing description fallback
  const clineSrc = '---\nname: cline-flow\n---\nUse `execute_command`, `replace_in_file`, `write_to_file`, `search_files`, `list_files`, `ask_followup_question`, and `attempt_completion`.\n';
  const clineOut = adaptSkillContent(clineSrc);
  assert.match(clineOut.outputMarkdown, /^description: 'Pi-adapted skill: cline-flow'$/m);
  assert.match(clineOut.outputMarkdown, /Use `bash`, `edit`, `write`, `grep`, `ls`, `direct question`, and `attempt_completion`/);
  assert.ok(clineOut.warnings.some((w) => /attempt_completion/.test(w)));
  assert.ok(clineOut.warnings.some((w) => /fallback `description`/.test(w)));

  assert.equal(sanitizeSkillName('Foo  --  Bar!'), 'foo-bar');
});

test('getDefaultSkillRoots covers all major harnesses and auditAllSkills scans nested skills + reports frontmatter issues', async () => {
  const roots = getDefaultSkillRoots({
    cwd: '/repo',
    homeDir: '/home/dev',
    env: {
      PI_CODING_AGENT_DIR: '/custom/pi',
      CLAUDE_CONFIG_DIR: '/custom/claude',
      CODEX_HOME: '/custom/codex',
      XDG_CONFIG_HOME: '/custom/xdg',
    },
  });
  const ids = new Set(roots.map((r) => r.id));
  for (const expected of [
    'pi-user', 'pi-project', 'agents-user', 'agents-project',
    'claude-user', 'claude-project', 'codex-user', 'codex-project',
    'cursor-user', 'cursor-project', 'gemini-user', 'gemini-cli-user', 'gemini-project',
    'copilot-user', 'copilot-project', 'opencode-user', 'opencode-project',
    'windsurf-user', 'windsurf-project', 'cline-user', 'cline-project', 'roo-user', 'roo-project',
  ]) {
    assert.ok(ids.has(expected), `Expected default skill root "${expected}"`);
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-skill-nested-'));
  try {
    const claudeNested = path.join(tmp, 'claude', 'team', 'release-check');
    await fs.mkdir(claudeNested, { recursive: true });
    await fs.writeFile(
      path.join(claudeNested, 'SKILL.md'),
      '---\nname: release-check\ndescription: Release check\ncontext: fork\n---\nRun `Bash` and `Glob`.\n',
      'utf8',
    );
    const audit = await auditAllSkills({
      roots: [{ id: 'claude-user', label: 'Claude Code', dir: path.join(tmp, 'claude'), loadedByPi: false }],
    });
    assert.equal(audit.nonPiOnly.length, 1);
    assert.equal(audit.withNonPiTools.length, 1);
    assert.equal(audit.withFrontmatterIssues.length, 1);
    const md = formatAuditReportMarkdown(audit);
    assert.match(md, /claude-user: 1/);
    assert.match(md, /Non-Pi Frontmatter Directives/);
    assert.match(md, /`context`/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
