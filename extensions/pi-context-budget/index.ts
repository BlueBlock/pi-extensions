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
} from './lib/budget.ts';
import type {
  BudgetMessageLike,
  BudgetToolInfo,
  ContextBudgetResult,
} from './lib/budget.ts';

export const PANEL_ID = 'context-budget';
export const CONTROL_ID = 'ctx-budget';

export interface CompactPreset {
  readonly label: string;
  readonly instructions: string;
}

export const COMPACT_PRESETS: readonly CompactPreset[] = Object.freeze([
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

export interface ActiveToolsProvider {
  getActiveTools?: () => Array<string | BudgetToolInfo>;
  getAllTools?: () => BudgetToolInfo[];
}

export type ContextBudgetPiAPI = Omit<PiExtensionAPI, 'getActiveTools' | 'getAllTools'> & ActiveToolsProvider;

type CompactState = 'idle' | 'compacting' | 'completed' | 'failed';

interface BudgetSessionManager extends Omit<PiSessionManager, 'buildSessionContext'> {
  buildSessionContext?: () => { messages?: BudgetMessageLike[] } | null | undefined;
}

interface BudgetPiContext extends Omit<PiContext, 'sessionManager' | 'getActiveTools'> {
  sessionManager?: BudgetSessionManager;
  getActiveTools?: () => Array<string | BudgetToolInfo>;
}

interface ContextBudgetPanelBlock {
  component: string;
  props: Record<string, unknown>;
}

interface ContextBudgetPanelPatch {
  id: string;
  title: string;
  icon: string;
  badge: string;
  attention: 'warning' | null;
  body: {
    blocks: ContextBudgetPanelBlock[];
  };
}

interface ContextBudgetControlConfig extends Omit<PiChamberControlConfig, 'kind'> {
  kind: PiChamberControlConfig['kind'] | 'action';
}

interface CompactFailedEvent {
  aborted?: boolean;
  error?: unknown;
}

function getPiChamber(): PiChamberAPI | null {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

/**
 * Resolve active tool definitions from Pi's SDK (`pi.getActiveTools()` returns
 * active tool names, `pi.getAllTools()` returns full `ToolInfo` definitions),
 * retaining a backwards-compatible fallback for legacy/mock `ctx.getActiveTools()`.
 */
export function resolveActiveTools(
  pi: ActiveToolsProvider | null | undefined,
  ctx?: Pick<BudgetPiContext, 'getActiveTools'> | null,
): BudgetToolInfo[] {
  try {
    const hasAll = typeof pi?.getAllTools === 'function';
    const hasActive = typeof pi?.getActiveTools === 'function';

    if (hasAll) {
      const allList = pi.getAllTools?.() || [];
      const allByName = new Map<string, BudgetToolInfo>();
      for (const info of Array.isArray(allList) ? allList : []) {
        if (info && typeof info === 'object' && info.name) {
          allByName.set(String(info.name), info);
        }
      }
      if (hasActive) {
        const activeList = pi.getActiveTools?.() || [];
        const resolved: BudgetToolInfo[] = [];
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
      const activeList = pi.getActiveTools?.() || [];
      return (Array.isArray(activeList) ? activeList : [])
        .map((item): BudgetToolInfo | null => (typeof item === 'string' ? { name: item } : item))
        .filter((item): item is BudgetToolInfo => Boolean(item));
    }

    if (typeof ctx?.getActiveTools === 'function') {
      const legacy = ctx.getActiveTools() || [];
      return (Array.isArray(legacy) ? legacy : [])
        .map((item): BudgetToolInfo | null => (typeof item === 'string' ? { name: item } : item))
        .filter((item): item is BudgetToolInfo => Boolean(item));
    }
  } catch {
    // Non-fatal fallback.
  }
  return [];
}

function readSnapshot(pi: ActiveToolsProvider, ctx: BudgetPiContext | null | undefined): ContextBudgetResult {
  let systemPrompt = '';
  try {
    systemPrompt = typeof ctx?.getSystemPrompt === 'function' ? (ctx.getSystemPrompt() || '') : '';
  } catch {
    systemPrompt = '';
  }

  const tools = resolveActiveTools(pi, ctx);

  let messages: BudgetMessageLike[] = [];
  try {
    if (typeof ctx?.sessionManager?.buildSessionContext === 'function') {
      const built = ctx.sessionManager.buildSessionContext();
      messages = Array.isArray(built?.messages) ? built.messages : [];
    } else if (typeof ctx?.sessionManager?.getBranch === 'function') {
      messages = ctx.sessionManager.getBranch()
        .map((entry): BudgetMessageLike | undefined => (entry?.message ?? entry) as BudgetMessageLike | undefined)
        .filter((entry): entry is BudgetMessageLike => Boolean(entry));
    }
  } catch {
    messages = [];
  }

  let providerUsage: PiContextUsage | null = null;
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

function buildPanelPayload(budget: ContextBudgetResult, compactState: CompactState): ContextBudgetPanelPatch {
  const badge = budget.percent !== null ? `${budget.percent}%` : formatNumber(budget.primaryTotal);
  const progressValue = budget.contextWindow ? Math.min(budget.contextWindow, budget.primaryTotal) : budget.primaryTotal;
  const progressMax = budget.contextWindow || Math.max(budget.primaryTotal, 1);
  const summaryRows: Array<{ label: string; value: string; tone: string }> = [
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

  const blocks: ContextBudgetPanelBlock[] = [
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

export default function contextBudgetExtension(pi: ContextBudgetPiAPI): void {
  let compactState: CompactState = 'idle';
  let lastBudget: ContextBudgetResult = computeContextBudget({});

  const refresh = async (ctx: PiContext, { notifyCli = false }: { notifyCli?: boolean } = {}): Promise<ContextBudgetResult> => {
    lastBudget = readSnapshot(pi, ctx);
    const pichamber = getPiChamber();
    if (!pichamber?.panel) {
      if (notifyCli) ctx?.ui?.notify?.(formatCliReport(lastBudget, { compactState }), 'info');
      return lastBudget;
    }

    const label = lastBudget.percent !== null ? `${lastBudget.percent}% ctx` : 'Context';
    try {
      // PiChamber v1 panel body supports declarative `blocks` alongside `html`.
      await pichamber.panel(ctx, buildPanelPayload(lastBudget, compactState) as unknown as PiChamberPanelPatch);
      if (pichamber.control) {
        const controlConfig: ContextBudgetControlConfig = {
          id: CONTROL_ID,
          kind: 'action',
          label,
          icon: 'brain',
          description: 'Refresh context budget breakdown',
          command: 'context',
        };
        await pichamber.control(ctx, controlConfig as PiChamberControlConfig);
      }
    } catch {
      // Ignore transient host rejections outside active UI contexts.
    }
    return lastBudget;
  };

  const runCompactWithInstructions = async (ctx: PiContext): Promise<void> => {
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
        onError: (err: unknown) => {
          const aborted = Boolean(
            err && typeof err === 'object' && 'aborted' in err && (err as { aborted?: unknown }).aborted,
          );
          compactState = aborted ? 'idle' : 'failed';
          void refresh(ctx);
        },
      });
    } catch {
      compactState = 'failed';
      await refresh(ctx);
    }
  };

  pi.on('session_start', (_event: unknown, ctx: PiContext) => {
    compactState = 'idle';
    void refresh(ctx);
  });
  pi.on('turn_end', (_event: unknown, ctx: PiContext) => {
    void refresh(ctx);
  });
  pi.on('model_select', (_event: unknown, ctx: PiContext) => {
    void refresh(ctx);
  });
  pi.on('session_before_compact', (_event: unknown, ctx: PiContext) => {
    compactState = 'compacting';
    void refresh(ctx);
  });
  pi.on('session_compact', (_event: unknown, ctx: PiContext) => {
    compactState = 'completed';
    void refresh(ctx);
  });
  pi.on('session_compact_failed', (event: CompactFailedEvent | undefined, ctx: PiContext) => {
    compactState = event?.aborted ? 'idle' : 'failed';
    void refresh(ctx);
  });

  pi.registerCommand('context', {
    description: 'Inspect estimated context budget breakdown',
    handler: async (_args: string, ctx: PiContext) => {
      await refresh(ctx, { notifyCli: true });
    },
  });

  pi.registerCommand('context-compact', {
    description: 'Compact context with optional presets and custom instructions',
    handler: async (_args: string, ctx: PiContext) => {
      await runCompactWithInstructions(ctx);
    },
  });
}
