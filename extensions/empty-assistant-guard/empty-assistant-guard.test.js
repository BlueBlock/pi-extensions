import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EMPTY_STREAK_ABORT,
  NOTICE,
  countTrailingEmptyAssistants,
  createEmptyAssistantGuard,
  isEmptyAssistant,
} from './index.js';

function createFakePi() {
  const handlers = new Map();
  const registeredTools = [];
  const registeredCommands = [];
  return {
    handlers,
    registeredTools,
    registeredCommands,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerTool(spec) { registeredTools.push(spec); },
    registerCommand(name, spec) { registeredCommands.push({ name, spec }); },
    async emit(event, payload, ctx) {
      let last;
      for (const fn of handlers.get(event) || []) {
        last = await fn(payload, ctx);
      }
      return last;
    },
  };
}

test('isEmptyAssistant detects empty 0-token/unknown-finish turns while keeping text, tool, and thinking turns', () => {
  assert.equal(isEmptyAssistant({ role: 'user', content: [] }), false);
  assert.equal(isEmptyAssistant({ role: 'assistant', content: [], usage: { input: 0, output: 0 } }), true);
  assert.equal(isEmptyAssistant({ role: 'assistant', content: [{ type: 'text', text: '   ' }], stopReason: 'unknown' }), true);
  assert.equal(isEmptyAssistant({ role: 'assistant', content: [{ type: 'text', text: 'Hello' }], usage: { input: 10, output: 5 } }), false);
  assert.equal(isEmptyAssistant({ role: 'assistant', content: [{ type: 'toolCall', name: 'read' }], usage: { input: 10, output: 0 } }), false);
  assert.equal(isEmptyAssistant({ role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }], usage: { input: 10, output: 0, reasoning: 12 } }), false);
});

test('countTrailingEmptyAssistants counts only consecutive trailing empty assistant turns', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [], usage: { input: 0, output: 0 } },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 5, output: 2 } },
    { role: 'assistant', content: [], usage: { input: 0, output: 0 } },
    { role: 'assistant', content: [], stopReason: 'unknown' },
  ];
  assert.equal(countTrailingEmptyAssistants(msgs), 2);
});

test('extension registers zero tools/commands, strips empty turns from context, and aborts after 2 consecutive empties', async () => {
  const pi = createFakePi();
  createEmptyAssistantGuard()(pi);
  assert.equal(pi.registeredTools.length, 0);
  assert.equal(pi.registeredCommands.length, 0);
  assert.equal(EMPTY_STREAK_ABORT, 2);

  let aborts = 0;
  const notices = [];
  const ctx = {
    abort: () => { aborts += 1; },
    ui: { notify: (msg, type) => notices.push({ msg, type }) },
  };

  await pi.emit('session_start', {}, ctx);

  // First empty turn does not abort yet.
  await pi.emit('turn_end', { message: { role: 'assistant', content: [], usage: { input: 0, output: 0 } } }, ctx);
  assert.equal(aborts, 0);

  // Non-empty turn resets streak.
  await pi.emit('turn_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 10, output: 4 } } }, ctx);
  await pi.emit('turn_end', { message: { role: 'assistant', content: [], usage: { input: 0, output: 0 } } }, ctx);
  assert.equal(aborts, 0);

  // Context filter strips empty turns without touching valid turns.
  const filtered = await pi.emit('context', {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [], usage: { input: 0, output: 0 } },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 10, output: 4 } },
    ],
  }, ctx);
  assert.equal(filtered.messages.length, 2);

  // Second consecutive empty turn triggers single abort + warning notice.
  await pi.emit('turn_end', { message: { role: 'assistant', content: [], stopReason: 'unknown' } }, ctx);
  assert.equal(aborts, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].msg, NOTICE);
  assert.equal(notices[0].type, 'warning');

  // Further empty turns in the same run do not double-abort until agent_start resets.
  await pi.emit('turn_end', { message: { role: 'assistant', content: [], stopReason: 'unknown' } }, ctx);
  assert.equal(aborts, 1);
});
