/**
 * pi-model-compare — PiChamber & Pi CLI extension.
 *
 * Zero default prompt token overhead (no LLM tools, no system-prompt hooks).
 * Spawns child `pi --mode json -p --no-session --no-tools --model <m>` processes:
 * - Sequential by default (prevents single-GPU VRAM model-swap thrashing).
 * - Optional parallel opt-in for separate LAN endpoints.
 * - Registers with PiChamber's session liveness registry so runs survive 5 idle minutes.
 * - Cleans up active child processes on `/compare-cancel` and `session_shutdown`.
 * - Renders a live sandboxed HTML panel inside PiChamber using theme CSS vars.
 */

import {
  applyPiJsonEvent,
  finalizeVariantResult,
  formatCliSummary,
  parseModelList,
} from './lib/compare.js';
import { COMPARE_PANEL_HTML, compactComparePanelData } from './lib/panel-html.js';
import {
  CHILD_RECURSION_ENV_KEY,
  getModelExtensionArgs,
  killProcessTree,
  spawnPiChild,
} from './lib/spawn.js';

export const PANEL_ID = 'model-compare';
const RUN_TIMEOUT_MS = 180_000;
const DEFAULT_PANEL_THROTTLE_MS = 200;

function getPiChamber() {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

function findRegistryModel(ctx, spec) {
  const target = String(spec || '').trim();
  if (!target) return null;
  const targetLower = target.toLowerCase();
  const candidates = [];
  const seen = new Set();

  const addList = (list) => {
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
  // Prefer exact match first, then case-insensitive match.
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

function defaultRunSingleModel({ model, prompt, cwd, signal, onProgress, onChild = () => {} }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const state = {
      id: model.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 64),
      model,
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

    const finish = (status, extraError = '') => {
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
      '--no-skills',
      '--no-mcp',
      '--no-prompt-templates',
      '--no-tools',
      '--model', model,
    ];

    let child;
    try {
      ({ child } = spawnPiChild({ args: cliArgs, cwd }));
    } catch (error) {
      finish('failed', error?.message || 'Failed to spawn pi');
      return;
    }

    onChild(child);

    const onAbort = () => {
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

    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, nl);
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        applyPiJsonEvent(state, line, Date.now() - startedAt);
      }
      onProgress?.({ ...state, totalMs: Date.now() - startedAt });
    });

    child.stderr.on('data', (chunk) => {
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
      child.stdin.on('error', () => {});
      child.stdin.end(prompt, 'utf8');
    } catch (error) {
      void killProcessTree(child).finally(() => {
        finish('failed', error?.message || 'Failed to write prompt to stdin');
      });
    }
  });
}

export function createModelCompareExtension({
  runModel = defaultRunSingleModel,
  panelThrottleMs = DEFAULT_PANEL_THROTTLE_MS,
  killChild = killProcessTree,
} = {}) {
  return function modelCompareExtension(pi) {
    if (process.env[CHILD_RECURSION_ENV_KEY] === '1') return;

    let activeCtx = null;
    let sessionGen = 0;
    let activeRuns = 0;
    let activeAbort = null;
    let releaseLiveness = () => {};
    let panelMounted = false;
    let syncTimer = null;
    const liveChildren = new Set();
    let lastRun = { prompt: '', parallel: false, running: false, results: [] };

    const clearSyncTimer = () => {
      if (syncTimer) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
    };

    const syncPanelNow = async (ctx, { initial = false } = {}) => {
      clearSyncTimer();
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;
      const pichamber = getPiChamber();
      if (!pichamber?.panel) return;
      const working = lastRun.results.filter((r) => r.status === 'working' || r.status === 'waiting').length;
      const data = compactComparePanelData(lastRun);
      const patch = {
        id: PANEL_ID,
        badge: working > 0 ? `${working} running` : (lastRun.results.length > 0 ? `${lastRun.results.length} done` : null),
      };
      if (initial || !panelMounted) {
        patch.title = 'Model Compare';
        patch.icon = 'scales';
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

    const schedulePanelSync = (ctx) => {
      if (syncTimer) return;
      syncTimer = setTimeout(() => {
        syncTimer = null;
        void syncPanelNow(ctx);
      }, panelThrottleMs);
      if (typeof syncTimer.unref === 'function') syncTimer.unref();
    };

    const cancelActiveRun = async (reason = 'Cancelled') => {
      clearSyncTimer();
      const childrenBeforeAbort = [...liveChildren];
      if (activeAbort) {
        try { activeAbort.abort(new Error(reason)); } catch {}
        activeAbort = null;
      }
      const toKill = new Set([...childrenBeforeAbort, ...liveChildren]);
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
      const registry = globalThis[Symbol.for('@agegr/pi-web/session-liveness/v1')];
      if (registry?.version === 1 && typeof registry.register === 'function') {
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
      description: 'Compare 2-4 local models on one prompt (sequential & no-tools by default)',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        if (activeRuns > 0) {
          ctx?.ui?.notify?.('A model comparison is already running. Cancel it first with /compare-cancel.', 'warning');
          return;
        }

        const mySessionGen = sessionGen;
        const pichamber = getPiChamber();
        let prompt = String(args || '').trim();
        let models = [];
        let parallel = false;

        if (pichamber?.form) {
          const defaultModel = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : '';
          const values = await pichamber.form(ctx, 'Compare models', [
            { id: 'prompt', label: 'Prompt', type: 'textarea', required: true, initial: prompt },
            { id: 'models', label: 'Models (comma-separated, 2–4)', required: true, placeholder: 'provider/model-a, provider/model-b', initial: defaultModel },
            { id: 'parallel', label: 'Run in parallel (only for separate GPUs/hosts)', type: 'checkbox', initial: 'false' },
          ]);
          if (!values) return;
          prompt = String(values.prompt || '').trim();
          models = parseModelList(values.models);
          parallel = values.parallel === 'true';
        } else {
          const rawModels = (await ctx?.ui?.input?.('Models (comma-separated, 2–4)', '')) || '';
          models = parseModelList(rawModels);
          if (!prompt) {
            prompt = ((await ctx?.ui?.input?.('Prompt', '')) || '').trim();
          }
        }

        if (mySessionGen !== sessionGen) return;
        if (!prompt || models.length === 0) {
          ctx?.ui?.notify?.('Provide a prompt and at least one model.', 'warning');
          return;
        }

        const cwd = ctx?.cwd || process.cwd();
        const run = {
          prompt,
          parallel,
          running: true,
          results: models.map((model) => ({
            id: model.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 64),
            model,
            status: 'waiting',
            text: '',
            error: '',
            totalMs: 0,
            ttftMs: null,
            outputTokens: 0,
            tokPerSec: null,
          })),
        };
        lastRun = run;

        const controller = new AbortController();
        activeAbort = controller;
        activeRuns += 1;
        await syncPanelNow(ctx, { initial: true });

        try {
          const runIndex = async (idx) => {
            if (controller.signal.aborted || lastRun !== run) {
              run.results[idx].status = 'failed';
              run.results[idx].error = run.results[idx].error || 'Cancelled';
              return;
            }
            run.results[idx].status = 'working';
            await syncPanelNow(ctx);
            let trackedChild = null;
            const result = await runModel({
              model: models[idx],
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
            await syncPanelNow(ctx);
          };

          if (parallel) {
            await Promise.all(models.map((_, idx) => runIndex(idx)));
          } else {
            for (let i = 0; i < models.length; i += 1) {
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
            ctx?.ui?.notify?.(`Failed to switch model to ${spec}: ${error?.message || error}`, 'warning');
            return;
          }
        }
        ctx?.ui?.notify?.(`Run /model ${spec} to continue with this model in the active session.`, 'info');
      },
    });
  };
}

export default createModelCompareExtension();
