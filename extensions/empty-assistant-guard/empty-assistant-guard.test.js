import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EMPTY_STREAK_ABORT,
  NOTICE,
  countTrailingEmptyAssistants,
  createEmptyAssistantGuard,
  isEmptyAssistant,
  isEmptyErrorShell,
  isStrayEmptyShellText,
} from './index.js';

function createFakePi() {
  const handlers = new Map();
  const registeredTools = [];
  const registeredCommands = new Map();
  return {
    handlers,
    registeredTools,
    registeredCommands,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerTool(spec) { registeredTools.push(spec); },
    registerCommand(name, spec) { registeredCommands.set(name, spec); },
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

test('distinguishes stopReason error/aborted from spin turns and detects stray control-token / empty-think shells', () => {
  // Error and aborted empty turns are error shells, NOT local empty-finish spin turns.
  const err429 = { role: 'assistant', content: [], stopReason: 'error', errorMessage: '429 Too Many Requests', usage: { input: 0, output: 0 } };
  const errNoMsg = { role: 'assistant', content: [], stopReason: 'error', usage: { input: 0, output: 0 } };
  const abortedEmpty = { role: 'assistant', content: [], stopReason: 'aborted', usage: { input: 0, output: 0 } };
  const errWithText = { role: 'assistant', content: [{ type: 'text', text: 'Partial answer' }], stopReason: 'error' };

  assert.equal(isEmptyAssistant(err429), false);
  assert.equal(isEmptyErrorShell(err429), true);
  assert.equal(isEmptyAssistant(errNoMsg), false);
  assert.equal(isEmptyErrorShell(errNoMsg), true);
  assert.equal(isEmptyAssistant(abortedEmpty), false);
  assert.equal(isEmptyErrorShell(abortedEmpty), true);
  assert.equal(isEmptyErrorShell(errWithText), false);

  // Conservative lone control/template tokens and empty <think></think> with output <= 4.
  assert.equal(isStrayEmptyShellText('<|im_end|>'), true);
  assert.equal(isStrayEmptyShellText('  <think>\n</think> <|eot_id|> </s> '), true);
  assert.equal(isStrayEmptyShellText('Use <|im_end|> as EOS token'), false);
  assert.equal(isStrayEmptyShellText('<think>real thought</think>'), false);

  assert.equal(
    isEmptyAssistant({ role: 'assistant', content: [{ type: 'text', text: '<|im_end|>' }], usage: { input: 80, output: 1 }, stopReason: 'stop' }),
    true,
  );
  assert.equal(
    isEmptyAssistant({ role: 'assistant', content: [{ type: 'text', text: '<think>  </think>\n</s>' }], usage: { input: 80, output: 3 }, stopReason: 'stop' }),
    true,
  );
  assert.equal(
    isEmptyAssistant({ role: 'assistant', content: [{ type: 'text', text: '   ' }], usage: { input: 80, output: 1 }, stopReason: 'stop' }),
    true,
  );
  // Non-text multimodal blocks (e.g., images) are never treated as empty.
  assert.equal(
    isEmptyAssistant({ role: 'assistant', content: [{ type: 'image', data: 'abc' }], usage: { input: 80, output: 0 } }),
    false,
  );
  // Real text mentioning a control token or high output token count is preserved.
  assert.equal(
    isEmptyAssistant({ role: 'assistant', content: [{ type: 'text', text: 'EOS is <|im_end|>' }], usage: { input: 80, output: 4 }, stopReason: 'stop' }),
    false,
  );
  assert.equal(
    isEmptyAssistant({ role: 'assistant', content: [{ type: 'text', text: '<|im_end|>' }], usage: { input: 80, output: 10 }, stopReason: 'stop' }),
    false,
  );
  // Tool calls alongside stray text are never stripped.
  assert.equal(
    isEmptyAssistant({ role: 'assistant', content: [{ type: 'text', text: '<|im_end|>' }, { type: 'toolCall', name: 'read' }], usage: { input: 80, output: 2 } }),
    false,
  );
});

test('countTrailingEmptyAssistants counts only consecutive trailing empty spin assistant turns', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [], usage: { input: 0, output: 0 } },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 5, output: 2 } },
    { role: 'assistant', content: [], usage: { input: 0, output: 0 } },
    { role: 'assistant', content: [], stopReason: 'unknown' },
  ];
  assert.equal(countTrailingEmptyAssistants(msgs), 2);

  // Trailing error shells do not count toward the spin-loop abort streak.
  assert.equal(
    countTrailingEmptyAssistants([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 500' },
      { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 500' },
    ]),
    0,
  );
});

test('extension registers zero LLM tools, strips empty/error shells, ignores errors for spin cap, aborts after 2 empties, and reports /empty-guard stats', async () => {
  const pi = createFakePi();
  createEmptyAssistantGuard()(pi);
  assert.equal(pi.registeredTools.length, 0);
  assert.equal(pi.registeredCommands.has('empty-guard'), true);
  assert.equal(EMPTY_STREAK_ABORT, 2);

  let aborts = 0;
  const notices = [];
  const ctx = {
    abort: () => { aborts += 1; },
    ui: { notify: (msg, type) => notices.push({ msg, type }) },
  };

  await pi.emit('session_start', {}, ctx);

  // Transient HTTP 429/500 empty error turns must NOT increment spin streak or trigger abort!
  await pi.emit('turn_end', { message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 429' } }, ctx);
  await pi.emit('turn_end', { message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 500' } }, ctx);
  assert.equal(aborts, 0);
  assert.equal(notices.length, 0);

  // First real empty turn does not abort yet.
  await pi.emit('turn_end', { message: { role: 'assistant', content: [], usage: { input: 0, output: 0 } } }, ctx);
  assert.equal(aborts, 0);

  // Non-empty turn resets streak.
  await pi.emit('turn_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 10, output: 4 } } }, ctx);
  await pi.emit('turn_end', { message: { role: 'assistant', content: [{ type: 'text', text: '<|im_end|>' }], usage: { input: 10, output: 1 } } }, ctx);
  assert.equal(aborts, 0);

  // Context filter strips both empty spin turns and empty error shells without touching valid turns.
  const filtered = await pi.emit('context', {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [], usage: { input: 0, output: 0 } },
      { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 429' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 10, output: 4 } },
    ],
  }, ctx);
  assert.equal(filtered.messages.length, 2);

  // Second consecutive empty spin turn triggers single abort + warning notice.
  await pi.emit('turn_end', { message: { role: 'assistant', content: [], stopReason: 'unknown' } }, ctx);
  assert.equal(aborts, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].msg, NOTICE);
  assert.equal(notices[0].type, 'warning');

  // Further empty turns in the same run do not double-abort until agent_start resets.
  await pi.emit('turn_end', { message: { role: 'assistant', content: [], stopReason: 'unknown' } }, ctx);
  assert.equal(aborts, 1);

  // /empty-guard command reports accurate session counts.
  await pi.registeredCommands.get('empty-guard').handler('', ctx);
  const statusNotice = notices[notices.length - 1];
  assert.equal(statusNotice.type, 'info');
  assert.match(statusNotice.msg, /stripped from context: 2/);
  assert.match(statusNotice.msg, /empty spin turns: 4/);
  assert.match(statusNotice.msg, /error\/abort shells ignored for spin cap: 2/);
  assert.match(statusNotice.msg, /loop aborts: 1/);
});
