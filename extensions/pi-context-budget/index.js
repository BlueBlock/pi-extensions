/**
 * pi-context-budget — PiChamber & Pi CLI extension.
 *
 * Zero default prompt token overhead (no LLM tools, no system-prompt hooks).
 * Uses `globalThis.pichamber` apiVersion 1 for:
 * - `pichamber.panel` (`context-budget`): live breakdown, KV cache hit rate,
 *   Top 5 Context Hogs table, and compact action
 * - `pichamber.control` (`ctx-budget`): compact composer pill with %
 * - `pichamber.form`: quick compact presets + custom-instruction dialog
 * Tracks compaction lifecycle events (`session_before_compact` / `session_compact`
 * / `session_compact_failed`) instead of assuming async compact returned immediately.
 */

import {
  DEFAULT_WARN_PERCENT,
  computeContextBudget,
  formatCliReport,
  formatNumber,
} from './lib/budget.js';

export const PANEL_ID = 'context-budget';
export const CONTROL_ID = 'ctx-budget';

export const COMPACT_PRESETS = Object.freeze([
  {
    label: 'Custom (use instructions below)',
    instructions: '',
  },
  {
    label: 'Preserve file paths, errors & open tasks',
    instructions: 'Preserve exact modified file paths, failing test/compiler error messages, verified root causes, and the remaining open task checklist verbatim.',
  },
  {
    label: 'Preserve architecture decisions & constraints',
    instructions: 'Preserve architectural decisions, non-negotiable constraints, API/protocol contracts, and deferred/rejected alternatives with their revisit triggers.',
  },
  {
    label: 'Minimal aggressive compact (active goal only)',
    instructions: 'Discard superseded exploration, verbose tool logs, and resolved tangents. Keep only the active goal, current code state, and exact next steps.',
  },
]);

function getPiChamber() {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

/**
 * Resolve active tool definitions from Pi's SDK (`pi.getActiveTools()` returns
 * active tool names, `pi.getAllTools()` returns full `ToolInfo` definitions),
 * retaining a backwards-compatible fallback for legacy/mock `ctx.getActiveTools()`.
 */
export function resolveActiveTools(pi, ctx) {
  try {
    const hasAll = typeof pi?.getAllTools === 'function';
    const hasActive = typeof pi?.getActiveTools === 'function';

    if (hasAll) {
      const allList = pi.getAllTools() || [];
      const allByName = new Map();
      for (const info of Array.isArray(allList) ? allList : []) {
        if (info && typeof info === 'object' && info.name) {
          allByName.set(String(info.name), info);
        }
      }
      if (hasActive) {
        const activeList = pi.getActiveTools() || [];
        const resolved = [];
        for (const item of Array.isArray(activeList) ? activeList : []) {
          if (typeof item === 'string') {
            resolved.push(allByName.get(item) || { name: item });
          } else if (item && typeof item === 'object') {
            const full = item.name ? allByName.get(String(item.name)) : null;
            resolved.push(full ? { ...full, ...item } : item);
          }
        }
        return resolved;
      }
      return Array.isArray(allList) ? allList : [];
    }

    if (hasActive) {
      const activeList = pi.getActiveTools() || [];
      return (Array.isArray(activeList) ? activeList : [])
        .map((item) => (typeof item === 'string' ? { name: item } : item))
        .filter(Boolean);
    }

    if (typeof ctx?.getActiveTools === 'function') {
      const legacy = ctx.getActiveTools() || [];
      return (Array.isArray(legacy) ? legacy : [])
        .map((item) => (typeof item === 'string' ? { name: item } : item))
        .filter(Boolean);
    }
  } catch {
    // Non-fatal fallback.
  }
  return [];
}

function readSnapshot(pi, ctx) {
  let systemPrompt = '';
  try {
    systemPrompt = typeof ctx?.getSystemPrompt === 'function' ? (ctx.getSystemPrompt() || '') : '';
  } catch {
    systemPrompt = '';
  }

  const tools = resolveActiveTools(pi, ctx);

  let messages = [];
  try {
    if (typeof ctx?.sessionManager?.buildSessionContext === 'function') {
      const built = ctx.sessionManager.buildSessionContext();
      messages = Array.isArray(built?.messages) ? built.messages : [];
    } else if (typeof ctx?.sessionManager?.getBranch === 'function') {
      messages = ctx.sessionManager.getBranch()
        .map((entry) => entry?.message ?? entry)
        .filter(Boolean);
    }
  } catch {
    messages = [];
  }

  let providerUsage = null;
  try {
    providerUsage = typeof ctx?.getContextUsage === 'function' ? (ctx.getContextUsage() || null) : null;
  } catch {
    providerUsage = null;
  }

  const contextWindow = Number(ctx?.model?.contextWindow || providerUsage?.contextWindow || 0);
  return computeContextBudget({
    systemPrompt,
    tools,
    messages,
    contextWindow,
    providerUsage,
    warnPercent: DEFAULT_WARN_PERCENT,
  });
}

function buildPanelPayload(budget, compactState) {
  const badge = budget.percent !== null ? `${budget.percent}%` : formatNumber(budget.primaryTotal);
  const progressValue = budget.contextWindow ? Math.min(budget.contextWindow, budget.primaryTotal) : budget.primaryTotal;
  const progressMax = budget.contextWindow || Math.max(budget.primaryTotal, 1);
  const summaryRows = [
    {
      label: 'Usage',
      value: budget.contextWindow
        ? `${formatNumber(budget.primaryTotal)} / ${formatNumber(budget.contextWindow)} (${budget.sourceLabel})`
        : `${formatNumber(budget.primaryTotal)} (${budget.sourceLabel})`,
      tone: budget.overThreshold ? 'warning' : 'info',
    },
    {
      label: 'Estimated sum',
      value: `${formatNumber(budget.estimatedTotal)} tokens (est.)`,
      tone: 'neutral',
    },
  ];
  if (budget.kvCache) {
    summaryRows.push({
      label: 'KV cache',
      value: `${budget.kvCache.hitPercent}% hit (${formatNumber(budget.kvCache.cacheRead)} read / ${formatNumber(budget.kvCache.input + budget.kvCache.cacheWrite)} new)`,
      tone: budget.kvCache.hitPercent >= 60 ? 'success' : 'info',
    });
  }
  summaryRows.push({
    label: 'Compaction',
    value: compactState,
    tone: compactState === 'compacting' ? 'info' : (compactState === 'failed' ? 'warning' : 'neutral'),
  });
  if (budget.excludedCount > 0) {
    summaryRows.push({
      label: 'Excluded !! entries',
      value: String(budget.excludedCount),
      tone: 'neutral',
    });
  }

  const blocks = [
    {
      component: 'progress',
      props: {
        label: budget.percent !== null
          ? `${budget.percent}% used (${budget.sourceLabel})`
          : `Estimated usage (${budget.sourceLabel})`,
        value: progressValue,
        max: progressMax,
      },
    },
    {
      component: 'kv',
      props: { rows: summaryRows },
    },
    {
      component: 'section',
      props: {
        title: 'Estimated breakdown (char/4)',
        blocks: [
          {
            component: 'table',
            props: {
              columns: ['Category', 'Est. Tokens'],
              rows: budget.categories.map((c) => [c.label.replace(' (est.)', ''), formatNumber(c.tokens)]),
            },
          },
        ],
      },
    },
  ];

  if (Array.isArray(budget.topHogs) && budget.topHogs.length > 0) {
    blocks.push({
      component: 'section',
      props: {
        title: 'Top 5 context hogs (est.)',
        count: budget.topHogs.length,
        blocks: [
          {
            component: 'table',
            props: {
              columns: ['Tool', 'Target / Snippet', 'Est. Tokens'],
              rows: budget.topHogs.map((h) => [
                String(h.toolName || 'tool').slice(0, 24),
                String(h.snippet || '').slice(0, 64),
                formatNumber(h.tokens),
              ]),
            },
          },
        ],
      },
    });
  }

  blocks.push({
    component: 'actions',
    props: {
      actions: [
        {
          label: compactState === 'compacting' ? 'Compacting…' : 'Compact with instructions',
          command: 'context-compact',
          disabled: compactState === 'compacting',
        },
        {
          label: 'Refresh',
          command: 'context',
          variant: 'outline',
        },
      ],
    },
  });

  return {
    id: PANEL_ID,
    title: 'Context Budget',
    icon: 'pie-chart',
    badge,
    attention: budget.overThreshold ? 'warning' : null,
    body: { blocks },
  };
}

export default function contextBudgetExtension(pi) {
  let compactState = 'idle';
  let lastBudget = computeContextBudget({});

  const refresh = async (ctx, { notifyCli = false } = {}) => {
    lastBudget = readSnapshot(pi, ctx);
    const pichamber = getPiChamber();
    if (!pichamber?.panel) {
      if (notifyCli) ctx?.ui?.notify?.(formatCliReport(lastBudget, { compactState }), 'info');
      return lastBudget;
    }

    const label = lastBudget.percent !== null ? `${lastBudget.percent}% ctx` : 'Context';
    try {
      await pichamber.panel(ctx, buildPanelPayload(lastBudget, compactState));
      if (pichamber.control) {
        await pichamber.control(ctx, {
          id: CONTROL_ID,
          kind: 'action',
          label,
          icon: 'brain',
          description: 'Refresh context budget breakdown',
          command: 'context',
        });
      }
    } catch {
      // Ignore transient host rejections outside active UI contexts.
    }
    return lastBudget;
  };

  const runCompactWithInstructions = async (ctx) => {
    const pichamber = getPiChamber();
    let instructions = '';
    if (pichamber?.form) {
      const values = await pichamber.form(
        ctx,
        'Compact context',
        [
          {
            id: 'preset',
            label: 'Quick preset',
            type: 'select',
            options: COMPACT_PRESETS.map((p) => p.label),
            initial: COMPACT_PRESETS[0].label,
          },
          {
            id: 'instructions',
            label: 'Additional instructions (optional)',
            type: 'textarea',
            placeholder: 'Optional: preserve exact errors, file paths, decisions, or open tasks…',
            initial: '',
          },
        ],
      );
      if (!values) return;
      const preset = COMPACT_PRESETS.find((p) => p.label === values.preset);
      const custom = String(values.instructions || '').trim();
      instructions = [preset?.instructions || '', custom].filter(Boolean).join('\n\n');
    } else if (typeof ctx?.ui?.input === 'function') {
      const entered = await ctx.ui.input('Compact instructions (optional)', '');
      if (entered === undefined) return;
      instructions = String(entered || '').trim();
    }

    if (typeof ctx?.compact !== 'function') {
      ctx?.ui?.notify?.('Compaction API is unavailable in this Pi version.', 'warning');
      return;
    }

    compactState = 'compacting';
    await refresh(ctx);
    try {
      ctx.compact({
        customInstructions: instructions || undefined,
        onComplete: () => {
          compactState = 'completed';
          void refresh(ctx);
        },
        onError: (err) => {
          compactState = err?.aborted ? 'idle' : 'failed';
          void refresh(ctx);
        },
      });
    } catch {
      compactState = 'failed';
      await refresh(ctx);
    }
  };

  pi.on('session_start', (_event, ctx) => {
    compactState = 'idle';
    void refresh(ctx);
  });
  pi.on('turn_end', (_event, ctx) => {
    void refresh(ctx);
  });
  pi.on('model_select', (_event, ctx) => {
    void refresh(ctx);
  });
  pi.on('session_before_compact', (_event, ctx) => {
    compactState = 'compacting';
    void refresh(ctx);
  });
  pi.on('session_compact', (_event, ctx) => {
    compactState = 'completed';
    void refresh(ctx);
  });
  pi.on('session_compact_failed', (event, ctx) => {
    compactState = event?.aborted ? 'idle' : 'failed';
    void refresh(ctx);
  });

  pi.registerCommand('context', {
    description: 'Inspect estimated context budget breakdown',
    handler: async (_args, ctx) => {
      await refresh(ctx, { notifyCli: true });
    },
  });

  pi.registerCommand('context-compact', {
    description: 'Compact context with optional presets and custom instructions',
    handler: async (_args, ctx) => {
      await runCompactWithInstructions(ctx);
    },
  });
}
