import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import decisionCaptureExtension, { ENTRY_TYPE } from './index.ts';
import {
  appendRuleToAgentsMarkdown,
  buildDecisionEntry,
  computeNextAdrNumber,
  parseDecisionMarkdownFile,
} from './lib/decision.ts';

type PiEventHandler = Parameters<PiExtensionAPI['on']>[1];
type FormResult = Record<string, string | boolean | undefined> | null | undefined;

interface FakePi extends PiExtensionAPI {
  handlers: Map<string, PiEventHandler[]>;
  commands: Map<string, PiCommandDefinition>;
  emit: (ev: string, payload: unknown, ctx: PiContext) => Promise<void>;
}

function getCommand(commands: Map<string, PiCommandDefinition>, name: string): PiCommandDefinition {
  const cmd = commands.get(name);
  assert.ok(cmd, `Expected command "${name}" to be registered`);
  return cmd;
}

test('formats Deferred/Won\'t-Do entry with all three required fields', () => {
  const entry = buildDecisionEntry({
    format: 'deferred',
    status: "Won't Do",
    title: 'Hosted push relay',
    why: 'Adds cloud trust boundary.',
    alternative: 'Self-hosted ntfy/Gotify webhook.',
    revisitTrigger: 'Never unless self-hosted fails.',
    date: '2026-12-20',
  });

  assert.equal(entry.id, 'decision-hosted-push-relay');
  assert.equal(entry.fileName, '2026-12-20-hosted-push-relay.md');
  assert.match(entry.markdown, /### Won't Do: Hosted push relay \(2026-12-20\)/);
  assert.match(entry.markdown, /\*\*Why:\*\*/);
  assert.match(entry.markdown, /\*\*Chosen alternative:\*\*/);
  assert.match(entry.markdown, /\*\*Revisit trigger:\*\*/);
});

test('formats ADR and AGENTS.md rule variants', () => {
  const adr = buildDecisionEntry({ format: 'adr', title: 'Use pure core', status: 'Accepted', why: 'Testability', alternative: 'Zero NuGet deps', revisitTrigger: 'If perf bottleneck' });
  assert.match(adr.markdown, /# Use pure core/);
  assert.match(adr.markdown, /## Revisit Trigger/);

  const rule = buildDecisionEntry({ format: 'rule', title: 'No CDNs', why: 'Offline', alternative: 'Vendor locally', revisitTrigger: 'Explicit override' });
  assert.match(rule.markdown, /\*\*Rule:\*\* Vendor locally/);
});

test('pichamber.form uses initial (never defaultValue) on /capture and /capture-edit', async () => {
  const savedPiChamber = globalThis.pichamber;
  const formsSeen: PiChamberFormField[][] = [];
  const cards: PiChamberCardConfig[] = [];

  globalThis.pichamber = {
    apiVersion: 1,
    form: async (_ctx, _title, fields) => {
      formsSeen.push(fields);
      if (formsSeen.length === 1) {
        return {
          format: 'adr',
          status: 'Accepted',
          title: 'Use pure core',
          why: 'Fast deterministic tests',
          alternative: 'Keep I/O in index.js',
          revisitTrigger: 'If API changes',
        };
      }
      return undefined;
    },
    card: async (_ctx, card) => {
      cards.push(card);
    },
  };

  try {
    const commands = new Map<string, PiCommandDefinition>();
    decisionCaptureExtension({
      registerCommand: (name, spec) => { commands.set(name, spec); },
    });

    const ctx: PiContext = { cwd: process.cwd(), ui: { notify: () => {} } };
    await getCommand(commands, 'capture').handler('Initial title', ctx);
    assert.equal(formsSeen.length, 1);
    for (const field of formsSeen[0]) {
      assert.equal('defaultValue' in field, false, `field ${field.id} must not use defaultValue`);
      assert.equal(typeof field.initial, 'string', `field ${field.id} must set string initial`);
    }
    assert.equal(formsSeen[0].find((f) => f.id === 'title')?.initial, 'Initial title');
    assert.equal(cards.length, 1);

    // Trigger edit flow to verify existing values populate `initial` as well.
    await getCommand(commands, 'capture-edit').handler('use-pure-core', ctx);
    assert.equal(formsSeen.length, 2);
    for (const field of formsSeen[1]) {
      assert.equal('defaultValue' in field, false, `edit field ${field.id} must not use defaultValue`);
      assert.equal(typeof field.initial, 'string', `edit field ${field.id} must set string initial`);
    }
    assert.equal(formsSeen[1].find((f) => f.id === 'format')?.initial, 'adr');
    assert.equal(formsSeen[1].find((f) => f.id === 'why')?.initial, 'Fast deterministic tests');
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});

test('persists entries across session reload and avoids silent same-day file overwrites on /capture-save', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-decision-test-'));
  const persistedBranch: PiSessionEntry[] = [];
  const cards: PiChamberCardConfig[] = [];
  const notices: Array<{ msg: string; type?: string }> = [];
  let formAnswer: FormResult = null;

  globalThis.pichamber = {
    apiVersion: 1,
    form: async () => formAnswer,
    card: async (_ctx, card) => { cards.push(card); },
  };

  function makeFakePi(): FakePi {
    const handlers = new Map<string, PiEventHandler[]>();
    const commands = new Map<string, PiCommandDefinition>();
    return {
      handlers,
      commands,
      on(ev: string, fn: PiEventHandler): void {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerCommand(name: string, spec: PiCommandDefinition): void { commands.set(name, spec); },
      appendEntry(customType: string, data: unknown): void {
        persistedBranch.push({ type: 'custom', customType, data: structuredClone(data) });
      },
      async emit(ev: string, payload: unknown, ctx: PiContext): Promise<void> {
        for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
      },
    };
  }

  try {
    const ctx: PiContext = {
      cwd: tmpDir,
      sessionManager: { getBranch: () => persistedBranch },
      ui: { notify: (msg, type) => { notices.push({ msg, type }); } },
    };

    // Session 1: create and save a Deferred decision (verifies same-day collision avoidance).
    const pi1 = makeFakePi();
    decisionCaptureExtension(pi1);
    await pi1.emit('session_start', {}, ctx);

    formAnswer = {
      format: 'deferred',
      status: 'Deferred',
      title: 'Use SQLite',
      why: 'Embedded zero-ops persistence',
      alternative: 'Flat JSON files',
      revisitTrigger: 'If multi-node writes are needed',
    };
    await getCommand(pi1.commands, 'capture').handler('', ctx);
    assert.equal(persistedBranch.length, 1);
    assert.equal(persistedBranch[0].customType, ENTRY_TYPE);

    // Pre-create a conflicting same-day file from an earlier external decision so
    // save MUST disambiguate to -2.md instead of silently clobbering it!
    const today = new Date().toISOString().slice(0, 10);
    const decisionsDir = path.join(tmpDir, '.pi', 'decisions');
    await fs.mkdir(decisionsDir, { recursive: true });
    const existingFile = path.join(decisionsDir, `${today}-use-sqlite.md`);
    await fs.writeFile(existingFile, '# Existing decision from earlier\n', 'utf8');

    await getCommand(pi1.commands, 'capture-save').handler('use-sqlite', ctx);
    // Original file must remain intact!
    assert.equal(await fs.readFile(existingFile, 'utf8'), '# Existing decision from earlier\n');
    const disambiguatedFile = path.join(decisionsDir, `${today}-use-sqlite-2.md`);
    assert.match(await fs.readFile(disambiguatedFile, 'utf8'), /Embedded zero-ops persistence/);

    // Session 2 (fresh instance after reload): rehydrates from sessionManager.getBranch()
    // so Edit and Save on the old card continue to work AND update the same owned file in place!
    const pi2 = makeFakePi();
    decisionCaptureExtension(pi2);
    await pi2.emit('session_start', {}, ctx);

    formAnswer = {
      format: 'deferred',
      status: 'Deferred',
      title: 'Use SQLite',
      why: 'Updated rationale after reload',
      alternative: 'Flat JSON files',
      revisitTrigger: 'If multi-node writes are needed',
    };
    await getCommand(pi2.commands, 'capture-edit').handler('use-sqlite', ctx);
    await getCommand(pi2.commands, 'capture-save').handler('use-sqlite', ctx);

    // Original colliding file is STILL untouched, and -2.md was updated in place (no -3.md created)!
    assert.equal(await fs.readFile(existingFile, 'utf8'), '# Existing decision from earlier\n');
    assert.match(await fs.readFile(disambiguatedFile, 'utf8'), /Updated rationale after reload/);
    const filesInDir = (await fs.readdir(decisionsDir)).sort();
    assert.deepEqual(filesInDir, [`${today}-use-sqlite-2.md`, `${today}-use-sqlite.md`]);

    // Capturing a brand-new decision with the same title in the same session gets a distinct slug/card ID.
    formAnswer = {
      format: 'deferred',
      status: 'Deferred',
      title: 'Use SQLite',
      why: 'Second distinct decision',
      alternative: 'Keep memory map',
      revisitTrigger: 'Next quarter',
    };
    await getCommand(pi2.commands, 'capture').handler('', ctx);
    const lastCard = cards[cards.length - 1];
    assert.equal(lastCard.id, 'decision-use-sqlite-2');
    assert.equal(lastCard.actions?.[0]?.args, 'use-sqlite-2');
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('supports auto-numbered ADRs (0001-*.md), 1-click Append to AGENTS.md, /capture list, and pi.events prefill handoff', async () => {
  assert.equal(computeNextAdrNumber(['0001-first.md', '0004-fourth.md', '2026-12-30-note.md']), 5);

  const appended1 = appendRuleToAgentsMarkdown('# AGENTS.md\n\n## Layout\n- src/\n', '### No CDNs\n- **Rule:** Inline assets');
  assert.equal(appended1.alreadyPresent, false);
  assert.match(appended1.content, /## Decisions & Rules\n\n### No CDNs/);
  // Idempotent on repeat.
  const appendedDup = appendRuleToAgentsMarkdown(appended1.content, '### No CDNs\n- **Rule:** Inline assets');
  assert.equal(appendedDup.alreadyPresent, true);

  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-decision-v11-'));
  const cards: PiChamberCardConfig[] = [];
  const formsSeen: PiChamberFormField[][] = [];
  let formAnswer: FormResult = null;
  const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();

  globalThis.pichamber = {
    apiVersion: 1,
    form: async (_ctx, _title, fields) => {
      formsSeen.push(fields);
      return formAnswer;
    },
    card: async (_ctx, c) => { cards.push(c); },
  };

  try {
    const commands = new Map<string, PiCommandDefinition>();
    const events: Required<PiEventsBus> = {
      on: ((ch: string, fn: (payload: unknown) => void) => {
        const list = eventHandlers.get(ch) ?? [];
        list.push(fn);
        eventHandlers.set(ch, list);
      }) as NonNullable<PiEventsBus['on']>,
      emit: ((ch: string, data: unknown) => {
        for (const fn of eventHandlers.get(ch) ?? []) fn(data);
      }) as NonNullable<PiEventsBus['emit']>,
    };
    const fakePi: PiExtensionAPI = {
      on: () => {},
      registerCommand: (name, spec) => { commands.set(name, spec); },
      appendEntry: () => {},
      events,
    };
    decisionCaptureExtension(fakePi);

    const ctx: PiContext = {
      cwd: tmpDir,
      ui: { notify: () => {}, confirm: async () => true },
    };

    // 1. Auto-numbered ADRs (`0001-*.md`, `0002-*.md`).
    formAnswer = {
      format: 'adr',
      status: 'Accepted',
      title: 'Use pure ESM',
      why: 'Zero build step',
      alternative: 'TypeScript transpiler',
      revisitTrigger: 'If bundle grows past 50 files',
    };
    await getCommand(commands, 'capture').handler('', ctx);
    await getCommand(commands, 'capture-save').handler('use-pure-esm', ctx);
    const adr1Path = path.join(tmpDir, '.pi', 'decisions', '0001-use-pure-esm.md');
    const adr1Content = await fs.readFile(adr1Path, 'utf8');
    assert.match(adr1Content, /# Use pure ESM/);
    const parsedAdr = parseDecisionMarkdownFile('0001-use-pure-esm.md', adr1Content);
    assert.equal(parsedAdr.format, 'adr');
    assert.equal(parsedAdr.raw.revisitTrigger, 'If bundle grows past 50 files');

    formAnswer = {
      format: 'adr',
      status: 'Proposed',
      title: 'Adopt WAL mode',
      why: 'Concurrent readers',
      alternative: 'Journal mode',
      revisitTrigger: 'Never',
    };
    await getCommand(commands, 'capture').handler('', ctx);
    await getCommand(commands, 'capture-save').handler('adopt-wal-mode', ctx);
    assert.ok((await fs.stat(path.join(tmpDir, '.pi', 'decisions', '0002-adopt-wal-mode.md'))).isFile());

    // 2. Rule format gets Append to AGENTS.md card action and writes cleanly under `## Decisions & Rules`.
    formAnswer = {
      format: 'rule',
      status: 'Accepted',
      title: 'Zero third-party CDNs',
      why: 'Works offline',
      alternative: 'Inline CSS/JS in panel-html.js',
      revisitTrigger: 'Explicit override',
    };
    await getCommand(commands, 'capture').handler('', ctx);
    const ruleCard = cards[cards.length - 1];
    assert.ok(ruleCard.actions?.some((a) => a.command === 'capture-append-agents'));
    await getCommand(commands, 'capture-append-agents').handler('zero-third-party-cdns', ctx);
    const agentsMd = await fs.readFile(path.join(tmpDir, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /## Decisions & Rules/);
    assert.match(agentsMd, /### Zero third-party CDNs/);

    // 3. `/capture list` scans `.pi/decisions/*.md` and emits a table card!
    await getCommand(commands, 'capture').handler('list', ctx);
    const listCard = cards[cards.length - 1];
    assert.equal(listCard.id, 'decision-list');
    assert.equal(listCard.blocks?.[0]?.component, 'table');
    const listRows = listCard.blocks?.[0]?.props.rows as unknown[] | undefined;
    assert.equal(listRows?.length, 2);

    // 4. Cross-extension `pi-decision-capture:open` event opens pre-filled form!
    let acked = false;
    formAnswer = undefined;
    events.emit('pi-decision-capture:open', {
      ctx,
      prefill: { format: 'adr', status: 'Accepted', title: 'Bakeoff winner: parser', why: 'Model B passed tests' },
      ack: () => { acked = true; },
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(acked, true);
    const handoffFields = formsSeen[formsSeen.length - 1];
    assert.equal(handoffFields.find((f) => f.id === 'format')?.initial, 'adr');
    assert.equal(handoffFields.find((f) => f.id === 'title')?.initial, 'Bakeoff winner: parser');
    assert.equal(handoffFields.find((f) => f.id === 'why')?.initial, 'Model B passed tests');
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
