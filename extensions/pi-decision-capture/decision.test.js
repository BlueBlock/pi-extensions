import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import decisionCaptureExtension, { ENTRY_TYPE } from './index.js';
import { buildDecisionEntry } from './lib/decision.js';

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
  const formsSeen = [];
  const cards = [];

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
    const commands = new Map();
    decisionCaptureExtension({
      registerCommand: (name, spec) => commands.set(name, spec),
    });

    const ctx = { cwd: process.cwd(), ui: { notify: () => {} } };
    await commands.get('capture').handler('Initial title', ctx);
    assert.equal(formsSeen.length, 1);
    for (const field of formsSeen[0]) {
      assert.equal('defaultValue' in field, false, `field ${field.id} must not use defaultValue`);
      assert.equal(typeof field.initial, 'string', `field ${field.id} must set string initial`);
    }
    assert.equal(formsSeen[0].find((f) => f.id === 'title').initial, 'Initial title');
    assert.equal(cards.length, 1);

    // Trigger edit flow to verify existing values populate `initial` as well.
    await commands.get('capture-edit').handler('use-pure-core', ctx);
    assert.equal(formsSeen.length, 2);
    for (const field of formsSeen[1]) {
      assert.equal('defaultValue' in field, false, `edit field ${field.id} must not use defaultValue`);
      assert.equal(typeof field.initial, 'string', `edit field ${field.id} must set string initial`);
    }
    assert.equal(formsSeen[1].find((f) => f.id === 'format').initial, 'adr');
    assert.equal(formsSeen[1].find((f) => f.id === 'why').initial, 'Fast deterministic tests');
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});

test('persists entries across session reload and avoids silent same-day file overwrites on /capture-save', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-decision-test-'));
  const persistedBranch = [];
  const cards = [];
  const notices = [];
  let formAnswer = null;

  globalThis.pichamber = {
    apiVersion: 1,
    form: async () => formAnswer,
    card: async (_ctx, card) => { cards.push(card); },
  };

  function makeFakePi() {
    const handlers = new Map();
    const commands = new Map();
    return {
      handlers,
      commands,
      on(ev, fn) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(fn);
      },
      registerCommand(name, spec) { commands.set(name, spec); },
      appendEntry(customType, data) {
        persistedBranch.push({ type: 'custom', customType, data: structuredClone(data) });
      },
      async emit(ev, payload, ctx) {
        for (const fn of handlers.get(ev) || []) await fn(payload, ctx);
      },
    };
  }

  try {
    const ctx = {
      cwd: tmpDir,
      sessionManager: { getBranch: () => persistedBranch },
      ui: { notify: (msg, type) => notices.push({ msg, type }) },
    };

    // Session 1: create and save decision A.
    const pi1 = makeFakePi();
    decisionCaptureExtension(pi1);
    await pi1.emit('session_start', {}, ctx);

    formAnswer = {
      format: 'adr',
      status: 'Accepted',
      title: 'Use SQLite',
      why: 'Embedded zero-ops persistence',
      alternative: 'Flat JSON files',
      revisitTrigger: 'If multi-node writes are needed',
    };
    await pi1.commands.get('capture').handler('', ctx);
    assert.equal(persistedBranch.length, 1);
    assert.equal(persistedBranch[0].customType, ENTRY_TYPE);

    // Pre-create a conflicting same-day file from an earlier external decision so
    // save MUST disambiguate to -2.md instead of silently clobbering it!
    const today = new Date().toISOString().slice(0, 10);
    const decisionsDir = path.join(tmpDir, '.pi', 'decisions');
    await fs.mkdir(decisionsDir, { recursive: true });
    const existingFile = path.join(decisionsDir, `${today}-use-sqlite.md`);
    await fs.writeFile(existingFile, '# Existing decision from earlier\n', 'utf8');

    await pi1.commands.get('capture-save').handler('use-sqlite', ctx);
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
      format: 'adr',
      status: 'Accepted',
      title: 'Use SQLite',
      why: 'Updated rationale after reload',
      alternative: 'Flat JSON files',
      revisitTrigger: 'If multi-node writes are needed',
    };
    await pi2.commands.get('capture-edit').handler('use-sqlite', ctx);
    await pi2.commands.get('capture-save').handler('use-sqlite', ctx);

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
    await pi2.commands.get('capture').handler('', ctx);
    const lastCard = cards[cards.length - 1];
    assert.equal(lastCard.id, 'decision-use-sqlite-2');
    assert.equal(lastCard.actions[0].args, 'use-sqlite-2');
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
