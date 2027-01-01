import assert from 'node:assert/strict';
import test from 'node:test';

import contextBudgetExtension, { resolveActiveTools } from './index.ts';
import type { ContextBudgetPiAPI } from './index.ts';
import {
  computeContextBudget,
  formatCliReport,
  isExcludedShellEntry,
  isMcpTool,
} from './lib/budget.ts';
import type { BudgetMessageLike, BudgetToolInfo } from './lib/budget.ts';

type PiEventHandler = Parameters<PiExtensionAPI['on']>[1];

interface FakePi extends ContextBudgetPiAPI {
  handlers: Map<string, PiEventHandler[]>;
  commands: Map<string, PiCommandDefinition>;
  emit: (event: string, payload: unknown, ctx: PiContext) => Promise<void>;
}

interface FakePiOptions {
  activeTools?: Array<string | BudgetToolInfo>;
  allTools?: BudgetToolInfo[];
}

interface TestContext extends Omit<PiContext, 'sessionManager'> {
  sessionManager?: PiSessionManager & {
    buildSessionContext?: () => { messages: BudgetMessageLike[] };
  };
}

interface PanelBlock {
  component: string;
  props: {
    title?: string;
    rows?: Array<unknown>;
    blocks?: PanelBlock[];
    actions?: Array<{ command?: string; disabled?: boolean }>;
  };
}

interface CapturedPanel {
  id: string;
  icon?: string;
  body?: {
    blocks?: PanelBlock[];
  };
}

function createFakePi({ activeTools = [], allTools = [] }: FakePiOptions = {}): FakePi {
  const handlers = new Map<string, PiEventHandler[]>();
  const commands = new Map<string, PiCommandDefinition>();
  return {
    handlers,
    commands,
    getActiveTools: () => activeTools,
    getAllTools: () => allTools,
    on(event: string, fn: PiEventHandler): void {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, spec: PiCommandDefinition): void {
      commands.set(name, spec);
    },
    async emit(event: string, payload: unknown, ctx: PiContext): Promise<void> {
      for (const fn of handlers.get(event) ?? []) {
        await fn(payload, ctx);
      }
    },
  };
}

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
  const mcpCat = budget.categories.find((c) => c.id === 'mcp');
  const filesCat = budget.categories.find((c) => c.id === 'files');
  assert.ok(mcpCat && mcpCat.tokens > 0);
  assert.ok(filesCat && filesCat.tokens >= 100);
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

test('resolves active tools via pi.getActiveTools + pi.getAllTools, classifies MCP namespaces, and counts parameters + promptGuidelines', () => {
  assert.equal(isMcpTool({ name: 'search', namespace: { name: 'mcp__docs' } }), true);
  assert.equal(isMcpTool({ name: 'mail_inbox', namespace: { name: 'agent-mail', type: 'mcp' } }), true);
  assert.equal(isMcpTool({ name: 'mcp__github__list_prs' }), true);
  assert.equal(isMcpTool({ name: 'read', namespace: { name: 'core' } }), false);

  const allTools: BudgetToolInfo[] = [
    {
      name: 'read',
      description: 'Read a file from disk',
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Relative path to read' } } },
      promptGuidelines: ['Always check file bounds before reading huge files.'],
    },
    {
      name: 'search_docs',
      description: 'Query documentation index',
      namespace: { name: 'mcp__docs' },
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      promptGuidelines: ['Prefer short keyword queries.'],
    },
    {
      name: 'inactive_tool',
      description: 'Should not be counted because it is not in getActiveTools()',
      parameters: { type: 'object', properties: { huge: { type: 'string', description: 'x'.repeat(2000) } } },
    },
  ];

  const pi = createFakePi({
    activeTools: ['read', 'search_docs'],
    allTools,
  });

  const resolved = resolveActiveTools(pi, {});
  assert.deepEqual(resolved.map((t) => t.name), ['read', 'search_docs']);

  const withRichSchemas = computeContextBudget({ tools: resolved });
  const withoutRichSchemas = computeContextBudget({
    tools: resolved.map((t) => ({ name: t.name, description: t.description, namespace: t.namespace })),
  });

  const toolCat = withRichSchemas.categories.find((c) => c.id === 'tools');
  const mcpCat = withRichSchemas.categories.find((c) => c.id === 'mcp');
  const plainToolCat = withoutRichSchemas.categories.find((c) => c.id === 'tools');
  const plainMcpCat = withoutRichSchemas.categories.find((c) => c.id === 'mcp');
  assert.ok(toolCat && plainToolCat && toolCat.tokens > plainToolCat.tokens);
  assert.ok(mcpCat && plainMcpCat && mcpCat.tokens > plainMcpCat.tokens);

  // Backwards-compatible fallback for unit mocks providing ctx.getActiveTools().
  const legacyResolved = resolveActiveTools({}, { getActiveTools: () => [{ name: 'bash', description: 'Run cmd' }] });
  assert.deepEqual(legacyResolved.map((t) => t.name), ['bash']);
});

test('recovers from session_compact_failed so the Compact button never stays wedged', async () => {
  const savedPiChamber = globalThis.pichamber;
  const panels: CapturedPanel[] = [];
  globalThis.pichamber = {
    apiVersion: 1,
    panel: async (_ctx, panel) => { panels.push(panel as unknown as CapturedPanel); },
    control: async () => {},
  };

  try {
    const pi = createFakePi({
      activeTools: ['read', 'query'],
      allTools: [
        { name: 'read', description: 'Read file', parameters: { type: 'object' } },
        { name: 'query', description: 'MCP query', namespace: { name: 'mcp__db' }, parameters: { type: 'object' } },
      ],
    });
    contextBudgetExtension(pi);

    const ctx: TestContext = {
      model: { contextWindow: 10000 },
      getSystemPrompt: () => 'System instructions.',
      sessionManager: { buildSessionContext: () => ({ messages: [] }) },
      ui: { notify: () => {} },
    };

    const getCompactAction = () => {
      const latest = panels[panels.length - 1];
      const actionsBlock = latest.body?.blocks?.find((b) => b.component === 'actions');
      return actionsBlock?.props.actions?.find((a) => a.command === 'context-compact');
    };
    const getCompactionRow = () => {
      const latest = panels[panels.length - 1];
      const kvBlock = latest.body?.blocks?.find((b) => b.component === 'kv');
      const rows = (kvBlock?.props.rows ?? []) as Array<{ label: string; value: string }>;
      return rows.find((r) => r.label === 'Compaction');
    };

    await pi.emit('session_start', {}, ctx);
    await new Promise<void>((r) => setImmediate(r));

    // Verify tool and MCP schema rows are both non-zero in panel table!
    const sectionBlock = panels[panels.length - 1].body?.blocks?.find((b) => b.component === 'section');
    const tableBlock = sectionBlock?.props.blocks?.[0];
    const tableRows = (tableBlock?.props.rows ?? []) as string[][];
    const toolRow = tableRows.find((r) => r[0] === 'Tool schemas');
    const mcpRow = tableRows.find((r) => r[0] === 'MCP tool schemas');
    assert.ok(toolRow && toolRow[1] !== '0');
    assert.ok(mcpRow && mcpRow[1] !== '0');

    // Start compaction -> button disabled.
    await pi.emit('session_before_compact', {}, ctx);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(getCompactionRow()?.value, 'compacting');
    assert.equal(getCompactAction()?.disabled, true);

    // Failed compaction -> recovers to 'failed' and re-enables button.
    await pi.emit('session_compact_failed', { aborted: false, error: 'rate limited' }, ctx);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(getCompactionRow()?.value, 'failed');
    assert.equal(getCompactAction()?.disabled, false);

    // Aborted compaction -> recovers to 'idle' and re-enables button.
    await pi.emit('session_before_compact', {}, ctx);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(getCompactAction()?.disabled, true);
    await pi.emit('session_compact_failed', { aborted: true }, ctx);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(getCompactionRow()?.value, 'idle');
    assert.equal(getCompactAction()?.disabled, false);
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});

test('computes Top 5 context hogs, KV cache hit efficiency, and combines quick compact presets', async () => {
  const budget = computeContextBudget({
    systemPrompt: 'sys',
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'src/huge.js' } },
          { type: 'toolCall', id: 'tc2', name: 'bash', arguments: { command: 'npm test' } },
        ],
        usage: { input: 2000, cacheRead: 8000, cacheWrite: 0, output: 100, totalTokens: 10100 },
      },
      { role: 'toolResult', toolCallId: 'tc1', toolName: 'read', content: 'x'.repeat(4000) },
      { role: 'toolResult', toolCallId: 'tc2', toolName: 'bash', content: 'y'.repeat(1600) },
      { role: 'toolResult', toolName: 'grep', content: 'z'.repeat(800) },
      { role: 'toolResult', toolName: 'ls', content: 'w'.repeat(400) },
      { role: 'toolResult', toolName: 'find', content: 'v'.repeat(200) },
      { role: 'toolResult', toolName: 'tiny', content: 'a'.repeat(40) },
    ],
    contextWindow: 32000,
  });

  assert.ok(budget.kvCache);
  assert.equal(budget.kvCache.hitPercent, 80);
  assert.equal(budget.kvCache.cacheRead, 8000);
  assert.equal(budget.topHogs.length, 5);
  assert.equal(budget.topHogs[0].toolName, 'read');
  assert.equal(budget.topHogs[0].snippet, 'src/huge.js');
  assert.equal(budget.topHogs[1].toolName, 'bash');
  assert.equal(budget.topHogs[1].snippet, 'npm test');

  const cli = formatCliReport(budget);
  assert.match(cli, /KV cache: 80% hit/);
  assert.match(cli, /Top context hogs/);
  assert.match(cli, /src\/huge\.js/);

  // Verify panel renders KV cache row + Top 5 hogs table + /context-compact preset form.
  const savedPiChamber = globalThis.pichamber;
  const panels: CapturedPanel[] = [];
  let compactInstructionsSeen = '';
  const capturedForms: PiChamberFormField[][] = [];
  globalThis.pichamber = {
    apiVersion: 1,
    panel: async (_ctx, p) => { panels.push(p as unknown as CapturedPanel); },
    control: async () => {},
    form: async (_ctx, _title, fields) => {
      capturedForms.push(fields);
      return {
        preset: fields[0].options?.[1],
        instructions: 'Also keep PR #42 link.',
      };
    },
  };

  try {
    const pi = createFakePi();
    contextBudgetExtension(pi);
    const ctx: TestContext = {
      model: { contextWindow: 32000 },
      sessionManager: {
        buildSessionContext: () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'app.js' } }], usage: { input: 1000, cacheRead: 9000, totalTokens: 10000 } },
            { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: 'x'.repeat(2000) },
          ],
        }),
      },
      compact: (opts) => { compactInstructionsSeen = opts?.customInstructions ?? ''; },
      ui: { notify: () => {} },
    };

    const contextCmd = pi.commands.get('context');
    const compactCmd = pi.commands.get('context-compact');
    assert.ok(contextCmd && compactCmd);

    await contextCmd.handler('', ctx);
    const latest = panels[panels.length - 1];
    const kvBlock = latest.body?.blocks?.find((b) => b.component === 'kv');
    const kvRows = (kvBlock?.props.rows ?? []) as Array<{ label: string; value: string }>;
    assert.ok(kvRows.some((r) => r.label === 'KV cache' && r.value.includes('90% hit')));
    assert.ok(latest.body?.blocks?.some((b) => b.component === 'section' && /Top 5 context hogs/.test(b.props.title ?? '')));

    await compactCmd.handler('', ctx);
    const compactFormFields = capturedForms[0];
    assert.ok(compactFormFields);
    assert.equal(compactFormFields[0].id, 'preset');
    assert.equal('defaultValue' in compactFormFields[0], false);
    assert.match(compactInstructionsSeen, /Preserve exact modified file paths/);
    assert.match(compactInstructionsSeen, /Also keep PR #42 link/);
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});

test('registers ctx-budget composer control with brain icon and panel with pie-chart icon', async () => {
  const savedPiChamber = globalThis.pichamber;
  const panels: CapturedPanel[] = [];
  const controls: PiChamberControlConfig[] = [];
  globalThis.pichamber = {
    apiVersion: 1,
    panel: async (_ctx, panel) => { panels.push(panel as unknown as CapturedPanel); },
    control: async (_ctx, control) => { controls.push(control); },
  };

  try {
    const pi = createFakePi();
    contextBudgetExtension(pi);
    const contextCmd = pi.commands.get('context');
    assert.ok(contextCmd);

    const ctxWithoutWindow: TestContext = {
      sessionManager: { buildSessionContext: () => ({ messages: [] }) },
      ui: { notify: () => {} },
    };
    await contextCmd.handler('', ctxWithoutWindow);
    assert.equal(panels.length, 1);
    assert.equal(panels[0].icon, 'pie-chart');
    assert.equal(controls.length, 1);
    assert.deepEqual(controls[0], {
      id: 'ctx-budget',
      kind: 'action',
      label: 'Context',
      icon: 'brain',
      description: 'Refresh context budget breakdown',
      command: 'context',
    });

    const ctxWithWindow: TestContext = {
      model: { contextWindow: 32000 },
      sessionManager: {
        buildSessionContext: () => ({
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { totalTokens: 10000 } },
          ],
        }),
      },
      ui: { notify: () => {} },
    };
    await contextCmd.handler('', ctxWithWindow);
    assert.equal(controls.length, 2);
    assert.equal(controls[1].id, 'ctx-budget');
    assert.equal(controls[1].icon, 'brain');
    assert.equal(controls[1].label, '31% ctx');
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});
