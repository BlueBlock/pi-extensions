import assert from 'node:assert/strict';
import test from 'node:test';

import decisionCaptureExtension from './index.js';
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
