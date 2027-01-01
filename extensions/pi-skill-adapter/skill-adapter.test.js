import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { createSkillAdapterExtension } from './index.js';
import {
  adaptSkillContent,
  auditAllSkills,
  formatAuditReportMarkdown,
  parseSkillMarkdown,
} from './lib/adapter.js';

function createFakePi() {
  const handlers = new Map();
  const commands = new Map();
  let registeredTools = 0;
  return {
    handlers,
    commands,
    get registeredTools() { return registeredTools; },
    registerTool() { registeredTools += 1; },
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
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
  const cards = [];

  globalThis.pichamber = {
    apiVersion: 1,
    card: async (_ctx, c) => { cards.push(c); },
    form: async (_ctx, _title, fields) => {
      assert.ok(fields.every((f) => !('defaultValue' in f)));
      return {
        sourceChoice: fields[0].options[0],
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

    const ctx = { cwd: tmp, ui: { notify: () => {} } };
    await fakePi.commands.get('audit-skills').handler('', ctx);
    assert.equal(cards.length, 1);
    assert.match(cards[0].props.body, /ui-verify/);

    await fakePi.commands.get('adapt-skill').handler('ui-verify', ctx);
    assert.equal(cards.length, 2);
    const applyAction = cards[1].actions.find((a) => a.command === 'adapt-skill-apply');
    assert.ok(applyAction?.args);

    await fakePi.commands.get('adapt-skill-apply').handler(applyAction.args, ctx);
    const written = await fs.readFile(path.join(piUserDir, 'ui-verify', 'SKILL.md'), 'utf8');
    assert.match(written, /disable-model-invocation: true/);
    assert.match(written, /`bash`/);
    assert.match(written, /`read`/);

    // Plain Pi CLI fallback: directory arg resolves SKILL.md and notifies exact /adapt-skill-apply <id>.
    globalThis.pichamber = undefined;
    const cliNotes = [];
    const cliCtx = {
      cwd: tmp,
      ui: {
        notify: (msg) => { cliNotes.push(String(msg)); },
        select: async () => 'project (.agents/skills)',
        confirm: async () => false,
      },
    };
    await fakePi.commands.get('adapt-skill').handler(path.join('gemini-skills', 'ui-verify'), cliCtx);
    const previewNote = cliNotes[cliNotes.length - 1] || '';
    const applyMatch = /\/adapt-skill-apply\s+([a-z0-9-]+)/i.exec(previewNote);
    assert.ok(applyMatch, 'Plain Pi CLI preview must include runnable /adapt-skill-apply <id>');
    await fakePi.commands.get('adapt-skill-apply').handler(applyMatch[1], cliCtx);
    const projWritten = await fs.readFile(path.join(tmp, '.agents', 'skills', 'ui-verify', 'SKILL.md'), 'utf8');
    assert.doesNotMatch(projWritten, /disable-model-invocation: true/);
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
