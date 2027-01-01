/**
 * pi-model-compare — PiChamber & Pi CLI extension.
 *
 * Zero default prompt token overhead (no LLM tools, no system-prompt hooks).
 * Spawns child `pi --mode json -p --no-session --no-tools --model <m>` processes:
 * - Sequential by default (prevents single-GPU VRAM model-swap thrashing).
 * - Model dropdown slots (2–4 models) with per-slot `--thinking`, Blind A/B
 *   mode (Reveal & Pick Winner), Copy, Load into composer, Judge summary,
 *   direct `pi.setModel(...)` switching, `reportChildUsage`, and clean
 *   cancellation on `/compare-cancel` and `session_shutdown`.
 */

import type { ChildProcess } from 'node:child_process';
import {
  applyPiJsonEvent,
  buildCompareJudgePrompt,
  finalizeVariantResult,
  formatCliSummary,
  parseModelList,
} from './lib/compare.ts';
import type {
  CompareRunState,
  CompareVariantResult,
  CompareVariantState,
  CompareVariantStatus,
} from './lib/compare.ts';
import { COMPARE_PANEL_HTML, compactComparePanelData } from './lib/panel-html.ts';
import {
  CHILD_RECURSION_ENV_KEY,
  VALID_THINKING_LEVELS,
  getModelExtensionArgs,
  getThinkingArgs,
  killProcessTree,
  normalizeThinkingLevel,
  reportChildUsage,
  spawnPiChild,
} from './lib/spawn.ts';
import type { ThinkingLevel } from './lib/spawn.ts';

export const PANEL_ID = 'model-compare';
const RUN_TIMEOUT_MS = 180_000;
const DEFAULT_PANEL_THROTTLE_MS = 200;
const NONE_OPTION = '(none)';
const SESSION_LIVENESS_SYMBOL = Symbol.for('@agegr/pi-web/session-liveness/v1');

export interface RunSingleModelOptions<TChild = ChildProcess> {
  model: string;
  thinking?: ThinkingLevel | string;
  prompt: string;
  cwd: string;
  signal?: AbortSignal;
  onProgress?: (partial: Partial<CompareVariantResult>) => void;
  onChild?: (child: TChild | null) => void;
}

export type RunSingleModelFn<TChild = ChildProcess> = (
  options: RunSingleModelOptions<TChild>,
) => Promise<CompareVariantResult>;

export type KillChildFn<TChild = ChildProcess> = (
  child: TChild | null | undefined,
) => Promise<void>;

export interface ModelCompareExtensionOptions<TChild = ChildProcess> {
  runModel?: RunSingleModelFn<TChild>;
  panelThrottleMs?: number;
  killChild?: KillChildFn<TChild>;
}

interface ModelSlotEntry {
  model: string;
  thinking: ThinkingLevel;
}

function getPiChamber(): PiChamberAPI | null {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

function getSessionLivenessRegistry(): PiSessionLivenessRegistry | null {
  const registry = (globalThis as Record<symbol, unknown>)[SESSION_LIVENESS_SYMBOL] as
    | PiSessionLivenessRegistry
    | undefined;
  return registry?.version === 1 && typeof registry.register === 'function' ? registry : null;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error && (error as { message?: unknown }).message) {
    return String((error as { message?: unknown }).message);
  }
  return String(error);
}

function collectAvailableModelSpecs(ctx: PiContext | null | undefined): string[] {
  const specs: string[] = [];
  const add = (list: PiModel[] | undefined): void => {
    for (const m of Array.isArray(list) ? list : []) {
      if (m?.provider && m?.id) specs.push(`${m.provider}/${m.id}`);
    }
  };
  try {
    if (typeof ctx?.modelRegistry?.getAvailable === 'function') add(ctx.modelRegistry.getAvailable());
    else if (typeof ctx?.modelRegistry?.getAll === 'function') add(ctx.modelRegistry.getAll());
  } catch {}
  if (specs.length === 0 && Array.isArray(ctx?.scopedModels)) {
    for (const sm of ctx.scopedModels) {
      const m = sm?.model || sm;
      if (m?.provider && m?.id) specs.push(`${m.provider}/${m.id}`);
    }
  }
  return [...new Set(specs)];
}

function findRegistryModel(ctx: PiContext | null | undefined, spec: unknown): PiModel | null {
  const target = String(spec || '').trim();
  if (!target) return null;
  const targetLower = target.toLowerCase();
  const candidates: PiModel[] = [];
  const seen = new Set<string>();

  const addList = (list: PiModel[] | undefined): void => {
    for (const m of Array.isArray(list) ? list : []) {
      if (!m || typeof m !== 'object' || !m.id) continue;
      const key = `${m.provider || ''}/${m.id}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(m);
    }
  };

  try {
    if (typeof ctx?.modelRegistry?.getAvailable === 'function') {
      addList(ctx.modelRegistry.getAvailable());
    }
  } catch {}
  try {
    if (typeof ctx?.modelRegistry?.getAll === 'function') {
      addList(ctx.modelRegistry.getAll());
    }
  } catch {}

  const hasSlash = target.includes('/');
  for (const m of candidates) {
    const full = m.provider ? `${m.provider}/${m.id}` : String(m.id);
    if (hasSlash ? full === target : String(m.id) === target) return m;
  }
  for (const m of candidates) {
    const full = m.provider ? `${m.provider}/${m.id}` : String(m.id);
    if (hasSlash ? full.toLowerCase() === targetLower : String(m.id).toLowerCase() === targetLower) return m;
  }
  return null;
}

function defaultRunSingleModel({
  model,
  thinking = 'default',
  prompt,
  cwd,
  signal,
  onProgress,
  onChild = () => {},
}: RunSingleModelOptions<ChildProcess>): Promise<CompareVariantResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const state: CompareVariantState = {
      id: model.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 64),
      model,
      thinking: normalizeThinkingLevel(thinking),
      status: 'working',
      text: '',
      error: '',
      ttftMs: null,
      totalMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };

    let stdoutBuffer = '';
    let stderrText = '';
    let settled = false;

    const finish = (status: CompareVariantStatus, extraError = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      onChild(null);
      state.totalMs = Date.now() - startedAt;
      state.status = status;
      if (extraError && !state.error) state.error = extraError;
      resolve(finalizeVariantResult(state));
    };

    const cliArgs = [
      '--mode', 'json',
      '-p',
      '--no-session',
      '--no-extensions',
      ...getModelExtensionArgs(model),
      ...getThinkingArgs(thinking),
      '--no-skills',
      '--no-mcp',
      '--no-prompt-templates',
      '--no-tools',
      '--model', model,
    ];

    let child: ChildProcess;
    try {
      ({ child } = spawnPiChild({ args: cliArgs, cwd }));
    } catch (error) {
      finish('failed', getErrorMessage(error) || 'Failed to spawn pi');
      return;
    }

    onChild(child);

    const onAbort = (): void => {
      void killProcessTree(child).finally(() => finish('failed', 'Cancelled'));
    };

    const timer = setTimeout(() => {
      void killProcessTree(child).finally(() => {
        finish('failed', `Timed out after ${Math.round(RUN_TIMEOUT_MS / 1000)}s`);
      });
    }, RUN_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      let nl: number;
      while ((nl = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, nl);
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        applyPiJsonEvent(state, line, Date.now() - startedAt);
      }
      onProgress?.({ ...state, totalMs: Date.now() - startedAt });
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 2000) stderrText += chunk.toString('utf8');
    });

    child.on('error', (error) => {
      finish('failed', error?.message || 'Failed to execute pi');
    });

    child.on('close', (code) => {
      if (stdoutBuffer.trim()) {
        applyPiJsonEvent(state, stdoutBuffer, Date.now() - startedAt);
      }
      if (code === 0 && !state.error) {
        finish('done');
      } else {
        finish('failed', state.error || stderrText.trim() || `pi exited with code ${code}`);
      }
    });

    try {
      child.stdin?.on('error', () => {});
      child.stdin?.end(prompt, 'utf8');
    } catch (error) {
      void killProcessTree(child).finally(() => {
        finish('failed', getErrorMessage(error) || 'Failed to write prompt to stdin');
      });
    }
  });
}

export function createModelCompareExtension<TChild = ChildProcess>({
  runModel = defaultRunSingleModel as unknown as RunSingleModelFn<TChild>,
  panelThrottleMs = DEFAULT_PANEL_THROTTLE_MS,
  killChild = killProcessTree as unknown as KillChildFn<TChild>,
}: ModelCompareExtensionOptions<TChild> = {}): (pi: PiExtensionAPI) => void {
  return function modelCompareExtension(pi: PiExtensionAPI): void {
    if (process.env[CHILD_RECURSION_ENV_KEY] === '1') return;

    let activeCtx: PiContext | null = null;
    let sessionGen = 0;
    let activeRuns = 0;
    let activeAbort: AbortController | null = null;
    let judgeAbort: AbortController | null = null;
    let releaseLiveness: () => void = () => {};
    let panelMounted = false;
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    const liveChildren = new Set<TChild>();
    let lastRun: CompareRunState = {
      prompt: '',
      parallel: false,
      running: false,
      blind: false,
      revealed: true,
      winnerIndex: null,
      judge: null,
      results: [],
    };

    const clearSyncTimer = (): void => {
      if (syncTimer) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
    };

    const syncPanelNow = async (ctx: PiContext | null, { initial = false }: { initial?: boolean } = {}): Promise<void> => {
      clearSyncTimer();
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;
      const pichamber = getPiChamber();
      if (!pichamber?.panel) return;
      const working = lastRun.results.filter((r) => r.status === 'working' || r.status === 'waiting').length;
      const data = compactComparePanelData(lastRun);
      const patch: PiChamberPanelPatch = {
        id: PANEL_ID,
        badge: working > 0 ? `${working} running` : (lastRun.results.length > 0 ? `${lastRun.results.length} done` : null),
      };
      if (initial || !panelMounted) {
        patch.title = 'Model Compare';
        patch.icon = 'layout-column';
        patch.body = { html: COMPARE_PANEL_HTML, data };
        panelMounted = true;
      } else {
        patch.body = { data };
      }
      try {
        await pichamber.panel(targetCtx, patch);
      } catch {
        panelMounted = false;
      }
    };

    const schedulePanelSync = (ctx: PiContext | null): void => {
      if (syncTimer) return;
      syncTimer = setTimeout(() => {
        syncTimer = null;
        void syncPanelNow(ctx);
      }, panelThrottleMs);
      if (typeof syncTimer.unref === 'function') syncTimer.unref();
    };

    const cancelActiveRun = async (reason = 'Cancelled'): Promise<void> => {
      clearSyncTimer();
      const childrenBeforeAbort = [...liveChildren];
      if (activeAbort) {
        try { activeAbort.abort(new Error(reason)); } catch {}
        activeAbort = null;
      }
      if (judgeAbort) {
        try { judgeAbort.abort(new Error(reason)); } catch {}
        judgeAbort = null;
      }
      const toKill = new Set<TChild>([...childrenBeforeAbort, ...liveChildren]);
      liveChildren.clear();
      await Promise.all([...toKill].map((ch) => killChild(ch)));
      lastRun.running = false;
      for (const r of lastRun.results) {
        if (r.status === 'waiting' || r.status === 'working') {
          r.status = 'failed';
          r.error = r.error || reason;
        }
      }
    };

    pi.on('session_start', (_event, ctx) => {
      sessionGen += 1;
      activeCtx = ctx;
      panelMounted = false;
      releaseLiveness();
      const registry = getSessionLivenessRegistry();
      if (registry) {
        releaseLiveness = registry.register({
          name: 'pi-model-compare',
          sessionId: ctx?.sessionManager?.getSessionId?.() || 'unknown',
          sessionFile: ctx?.sessionManager?.getSessionFile?.(),
          isActive: () => activeRuns > 0,
        });
      }
      void syncPanelNow(ctx, { initial: true });
    });

    pi.on('session_shutdown', async () => {
      sessionGen += 1;
      await cancelActiveRun('Session shutting down');
      activeRuns = 0;
      releaseLiveness();
      releaseLiveness = () => {};
      activeCtx = null;
      panelMounted = false;
    });

    pi.registerCommand('compare', {
      description: 'Compare 2-4 local models on one prompt (sequential, no-tools, optional Blind A/B)',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        if (activeRuns > 0) {
          ctx?.ui?.notify?.('A model comparison is already running. Cancel it first with /compare-cancel.', 'warning');
          return;
        }

        const mySessionGen = sessionGen;
        const pichamber = getPiChamber();
        let prompt = String(args || '').trim();
        let entries: ModelSlotEntry[] = [];
        let parallel = false;
        let blind = false;

        if (pichamber?.form) {
          const defaultModel = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : '';
          const available = collectAvailableModelSpecs(ctx);

          if (available.length > 0) {
            const firstDefault = available.includes(defaultModel) ? defaultModel : available[0];
            const secondDefault = available.find((m) => m !== firstDefault) || firstDefault;
            const optionalOptions = [NONE_OPTION, ...available];
            const values = await pichamber.form(ctx, 'Compare models', [
              { id: 'prompt', label: 'Prompt', type: 'textarea', required: true, initial: prompt },
              { id: 'model1', label: 'Model 1', type: 'select', options: available, required: true, initial: firstDefault },
              { id: 'thinking1', label: 'Model 1 thinking (--thinking)', type: 'select', options: [...VALID_THINKING_LEVELS], initial: 'default' },
              { id: 'model2', label: 'Model 2', type: 'select', options: available, required: true, initial: secondDefault },
              { id: 'thinking2', label: 'Model 2 thinking (--thinking)', type: 'select', options: [...VALID_THINKING_LEVELS], initial: 'default' },
              { id: 'model3', label: 'Model 3 (optional)', type: 'select', options: optionalOptions, initial: NONE_OPTION },
              { id: 'model4', label: 'Model 4 (optional)', type: 'select', options: optionalOptions, initial: NONE_OPTION },
              { id: 'models', label: 'Or custom comma-separated models override (optional)', placeholder: 'provider/model-a, provider/model-b', initial: '' },
              { id: 'parallel', label: 'Run in parallel (only for separate GPUs/hosts)', type: 'checkbox', initial: 'false' },
              { id: 'blind', label: 'Blind A/B mode (hide model names until reveal)', type: 'checkbox', initial: 'false' },
            ]);
            if (!values) return;
            prompt = String(values.prompt || '').trim();
            parallel = values.parallel === 'true';
            blind = values.blind === 'true';
            const customList = parseModelList(values.models);
            if (customList.length > 0) {
              entries = customList.map((m) => ({ model: m, thinking: 'default' }));
            } else {
              const slotEntries: ModelSlotEntry[] = [
                { model: String(values.model1 || '').trim(), thinking: normalizeThinkingLevel(values.thinking1) },
                { model: String(values.model2 || '').trim(), thinking: normalizeThinkingLevel(values.thinking2) },
                { model: String(values.model3 || '').trim(), thinking: 'default' },
                { model: String(values.model4 || '').trim(), thinking: 'default' },
              ];
              entries = slotEntries.filter((e) => e.model && e.model !== NONE_OPTION).slice(0, 4);
            }
          } else {
            const values = await pichamber.form(ctx, 'Compare models', [
              { id: 'prompt', label: 'Prompt', type: 'textarea', required: true, initial: prompt },
              { id: 'models', label: 'Models (comma-separated, 2–4)', required: true, placeholder: 'provider/model-a, provider/model-b', initial: defaultModel },
              { id: 'thinking', label: 'Thinking level (--thinking)', type: 'select', options: [...VALID_THINKING_LEVELS], initial: 'default' },
              { id: 'parallel', label: 'Run in parallel (only for separate GPUs/hosts)', type: 'checkbox', initial: 'false' },
              { id: 'blind', label: 'Blind A/B mode (hide model names until reveal)', type: 'checkbox', initial: 'false' },
            ]);
            if (!values) return;
            prompt = String(values.prompt || '').trim();
            const thinking = normalizeThinkingLevel(values.thinking);
            entries = parseModelList(values.models).map((m) => ({ model: m, thinking }));
            parallel = values.parallel === 'true';
            blind = values.blind === 'true';
          }
        } else {
          const rawModels = (await ctx?.ui?.input?.('Models (comma-separated, 2–4)', '')) || '';
          entries = parseModelList(rawModels).map((m) => ({ model: m, thinking: 'default' }));
          if (!prompt) {
            prompt = ((await ctx?.ui?.input?.('Prompt', '')) || '').trim();
          }
        }

        if (mySessionGen !== sessionGen) return;
        if (!prompt || entries.length === 0) {
          ctx?.ui?.notify?.('Provide a prompt and at least one model.', 'warning');
          return;
        }

        const cwd = ctx?.cwd || process.cwd();
        const run: CompareRunState = {
          prompt,
          parallel,
          running: true,
          blind,
          revealed: !blind,
          winnerIndex: null,
          judge: null,
          results: entries.map((e, idx): CompareVariantResult => ({
            id: `${e.model.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 56)}-${idx + 1}`,
            model: e.model,
            thinking: e.thinking,
            status: 'waiting',
            text: '',
            truncated: false,
            error: '',
            totalMs: 0,
            ttftMs: null,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            tokPerSec: null,
          })),
        };
        lastRun = run;

        const controller = new AbortController();
        activeAbort = controller;
        activeRuns += 1;
        await syncPanelNow(ctx, { initial: true });

        try {
          const runIndex = async (idx: number): Promise<void> => {
            if (controller.signal.aborted || lastRun !== run) {
              run.results[idx].status = 'failed';
              run.results[idx].error = run.results[idx].error || 'Cancelled';
              return;
            }
            run.results[idx].status = 'working';
            await syncPanelNow(ctx);
            let trackedChild: TChild | null = null;
            const result = await runModel({
              model: entries[idx].model,
              thinking: entries[idx].thinking,
              prompt,
              cwd,
              signal: controller.signal,
              onChild: (ch) => {
                if (trackedChild) liveChildren.delete(trackedChild);
                trackedChild = ch;
                if (ch) liveChildren.add(ch);
              },
              onProgress: (partial) => {
                if (controller.signal.aborted || lastRun !== run) return;
                run.results[idx] = { ...run.results[idx], ...partial, status: 'working' };
                schedulePanelSync(ctx);
              },
            });
            if (trackedChild) liveChildren.delete(trackedChild);
            if (lastRun !== run) return;
            run.results[idx] = result;
            reportChildUsage(pi, ctx, {
              kind: 'model-compare',
              modelSpec: entries[idx].model,
              inputTokens: result.inputTokens,
              outputTokens: result.outputTokens,
              totalTokens: result.totalTokens,
              note: `slot=${idx + 1}`,
            });
            await syncPanelNow(ctx);
          };

          if (parallel) {
            await Promise.all(entries.map((_, idx) => runIndex(idx)));
          } else {
            for (let i = 0; i < entries.length; i += 1) {
              if (controller.signal.aborted) {
                run.results[i].status = 'failed';
                run.results[i].error = run.results[i].error || 'Cancelled';
                continue;
              }
              await runIndex(i);
            }
          }

          run.running = false;
          await syncPanelNow(ctx);
          if (!pichamber?.panel) {
            ctx?.ui?.notify?.(formatCliSummary(run), 'info');
          }
        } finally {
          if (activeAbort === controller) activeAbort = null;
          run.running = false;
          activeRuns = Math.max(0, activeRuns - 1);
        }
      },
    });

    pi.registerCommand('compare-cancel', {
      description: 'Cancel an active /compare run and terminate child model processes',
      handler: async (_args, ctx) => {
        activeCtx = ctx || activeCtx;
        if (activeRuns === 0 && !lastRun.running) {
          ctx?.ui?.notify?.('No running model comparison to cancel.', 'info');
          return;
        }
        await cancelActiveRun('Cancelled');
        await syncPanelNow(activeCtx);
        ctx?.ui?.notify?.('Cancelled active model comparison.', 'info');
      },
    });

    pi.registerCommand('compare-reveal', {
      description: 'Reveal Blind A/B model names and optionally mark a winning candidate index',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        if (!lastRun.results.length) {
          ctx?.ui?.notify?.('No comparison results to reveal.', 'info');
          return;
        }
        const trimmed = String(args || '').trim();
        if (trimmed !== '') {
          const idx = Number(trimmed);
          if (Number.isInteger(idx) && idx >= 0 && idx < lastRun.results.length) {
            lastRun.winnerIndex = idx;
          }
        }
        lastRun.revealed = true;
        await syncPanelNow(activeCtx);
        const winner = typeof lastRun.winnerIndex === 'number' && Number.isInteger(lastRun.winnerIndex)
          ? lastRun.results[lastRun.winnerIndex]
          : null;
        if (winner) {
          ctx?.ui?.notify?.(`Blind A/B revealed — Winner: ${winner.model}`, 'info');
        }
      },
    });

    pi.registerCommand('compare-load-composer', {
      description: 'Load a compared response into the session composer input',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const idx = Number(String(args || '').trim());
        const item = Number.isInteger(idx) ? lastRun.results[idx] : null;
        if (!item?.text) {
          ctx?.ui?.notify?.('No response text available to load.', 'warning');
          return;
        }
        if (typeof activeCtx?.ui?.setEditorText === 'function') {
          activeCtx.ui.setEditorText(item.text);
          activeCtx.ui?.notify?.('Loaded response into composer.', 'info');
        } else {
          activeCtx?.ui?.notify?.(item.text, 'info');
        }
      },
    });

    pi.registerCommand('compare-judge', {
      description: 'Run a brief judge summary comparing completed /compare responses',
      handler: async (_args, ctx) => {
        activeCtx = ctx || activeCtx;
        const done = lastRun.results.filter((r) => r.status === 'done');
        if (done.length < 2) {
          ctx?.ui?.notify?.('Need at least 2 completed model responses before running a judge summary.', 'warning');
          return;
        }
        if (lastRun.judge?.status === 'working') return;

        const runSnapshot = lastRun;
        const judgeModel = (ctx?.model?.provider && ctx?.model?.id)
          ? `${ctx.model.provider}/${ctx.model.id}`
          : done[0].model;
        runSnapshot.judge = { status: 'working', model: judgeModel, text: '', error: '' };
        await syncPanelNow(activeCtx);

        const controller = new AbortController();
        judgeAbort = controller;
        let judgeChild: TChild | null = null;
        let res: CompareVariantResult;
        try {
          res = await runModel({
            model: judgeModel,
            thinking: 'default',
            prompt: buildCompareJudgePrompt(runSnapshot),
            cwd: activeCtx?.cwd || process.cwd(),
            signal: controller.signal,
            onChild: (ch) => {
              if (judgeChild) liveChildren.delete(judgeChild);
              judgeChild = ch;
              if (ch) liveChildren.add(ch);
            },
          });
        } finally {
          if (judgeAbort === controller) judgeAbort = null;
          if (judgeChild) liveChildren.delete(judgeChild);
        }

        reportChildUsage(pi, activeCtx, {
          kind: 'model-compare-judge',
          modelSpec: judgeModel,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          totalTokens: res.totalTokens,
        });

        if (lastRun !== runSnapshot) return;
        runSnapshot.judge = res.status === 'done'
          ? { status: 'done', model: judgeModel, text: res.text || '(empty verdict)', error: '' }
          : { status: 'failed', model: judgeModel, text: '', error: res.error || 'Judge failed' };
        await syncPanelNow(activeCtx);
        if (!getPiChamber()?.panel) {
          activeCtx?.ui?.notify?.(runSnapshot.judge.text || runSnapshot.judge.error, 'info');
        }
      },
    });

    pi.registerCommand('compare-use-model', {
      description: 'Switch the current session to a chosen model from /compare',
      handler: async (args, ctx) => {
        const spec = String(args || '').trim();
        if (!spec) return;
        const matched = findRegistryModel(ctx, spec);
        if (matched && typeof pi?.setModel === 'function') {
          try {
            const switched = await pi.setModel(matched);
            const displaySpec = matched.provider ? `${matched.provider}/${matched.id}` : String(matched.id);
            if (switched === false) {
              ctx?.ui?.notify?.(
                `Could not switch to ${displaySpec} (missing provider auth/API key). Check credentials or run /model ${spec}.`,
                'warning',
              );
              return;
            }
            ctx?.ui?.notify?.(`Switched active session model to ${displaySpec}.`, 'info');
            return;
          } catch (error) {
            ctx?.ui?.notify?.(`Failed to switch model to ${spec}: ${getErrorMessage(error)}`, 'warning');
            return;
          }
        }
        ctx?.ui?.notify?.(`Run /model ${spec} to continue with this model in the active session.`, 'info');
      },
    });
  };
}

export default createModelCompareExtension();
