import assert from 'node:assert/strict';
import test from 'node:test';

import {
  computeContextBudget,
  formatCliReport,
  isExcludedShellEntry,
} from './lib/budget.js';

test('skips !! shell entries from context estimate', () => {
  assert.equal(isExcludedShellEntry({ role: 'user', content: '!!git status' }), true);
  assert.equal(isExcludedShellEntry({ role: 'bashExecution', command: '!!ls', excludeFromContext: true }), true);
  assert.equal(isExcludedShellEntry({ role: 'user', content: '!git status' }), false);

  const budget = computeContextBudget({
    systemPrompt: 'You are helpful.',
    tools: [
      { name: 'read_file', description: 'Read a file' },
      { name: 'mcp__docs__search', description: 'Search docs' },
    ],
    messages: [
      { role: 'user', content: '!!very long excluded output '.repeat(100) },
      { role: 'toolResult', toolName: 'read_file', content: 'a'.repeat(400) },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], usage: { totalTokens: 512 } },
    ],
    contextWindow: 1024,
  });

  assert.equal(budget.excludedCount, 1);
  assert.equal(budget.authoritativeTotal, 512);
  assert.equal(budget.percent, 50);
  assert.equal(budget.sourceLabel, 'provider');
  assert.equal(budget.overThreshold, false);
  assert.ok(budget.categories.find((c) => c.id === 'mcp').tokens > 0);
  assert.ok(budget.categories.find((c) => c.id === 'files').tokens >= 100);
});

test('marks threshold warning and labels estimates honestly without provider usage', () => {
  const budget = computeContextBudget({
    systemPrompt: 's'.repeat(400),
    messages: [{ role: 'user', content: 'u'.repeat(3000) }],
    contextWindow: 1000,
    warnPercent: 70,
  });

  assert.equal(budget.authoritativeTotal, null);
  assert.equal(budget.sourceLabel, 'est.');
  assert.equal(budget.overThreshold, true);
  const report = formatCliReport(budget);
  assert.match(report, /est\./);
  assert.match(report, /Warning/);
});
