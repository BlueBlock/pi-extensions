/**
 * pi-model-compare — PiChamber & Pi CLI extension.
 *
 * Zero default prompt token overhead (no LLM tools, no system-prompt hooks).
 * Spawns child `pi --mode json -p --no-session --no-tools --model <m>` processes:
 * - Sequential by default (prevents single-GPU VRAM model-swap thrashing).
 * - Optional parallel opt-in for separate LAN endpoints.
 * - Registers with PiChamber's session liveness registry so runs survive 5 idle minutes.
 * - Renders a live sandboxed HTML panel inside PiChamber using theme CSS vars.
 */

import {
  applyPiJsonEvent,
  finalizeVariantResult,
  formatCliSummary,
  parseModelList,
} from './lib/compare.js';
import { COMPARE_PANEL_HTML } from './lib/panel-html.js';
import { killProcessTree, spawnPiChild } from './lib/spawn.js';

export const PANEL_ID = 'model-compare';
const RUN_TIMEOUT_MS = 180_000;

function getPiChamber() {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

function runSingleModel({ model, prompt, cwd, signal, onProgress }) {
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

    const onAbort = () => {
      void killProcessTree(child);
      finish('failed', 'Cancelled');
    };

    const timer = setTimeout(() => {
      void killProcessTree(child);
      finish('failed', `Timed out after ${Math.round(RUN_TIMEOUT_MS / 1000)}s`);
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
      void killProcessTree(child);
      finish('failed', error?.message || 'Failed to write prompt to stdin');
    }
  });
}

export default function modelCompareExtension(pi) {
  let activeRuns = 0;
  let releaseLiveness = () => {};
  let lastRun = { prompt: '', parallel: false, results: [] };

  const syncPanel = async (ctx, { initial = false } = {}) => {
    const pichamber = getPiChamber();
    if (!pichamber?.panel) return;
    const working = lastRun.results.filter((r) => r.status === 'working').length;
    try {
      await pichamber.panel(ctx, initial
        ? {
          id: PANEL_ID,
          title: 'Model Compare',
          icon: 'scales',
          body: { html: COMPARE_PANEL_HTML, data: lastRun },
        }
        : {
          id: PANEL_ID,
          badge: working > 0 ? `${working} running` : (lastRun.results.length > 0 ? `${lastRun.results.length} done` : null),
          body: { data: lastRun },
        });
    } catch {
      // Ignore transient host rejections.
    }
  };

  pi.on('session_start', (_event, ctx) => {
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
    void syncPanel(ctx, { initial: true });
  });

  pi.on('session_shutdown', () => {
    releaseLiveness();
  });

  pi.registerCommand('compare', {
    description: 'Compare 2-4 local models on one prompt (sequential & no-tools by default)',
    handler: async (args, ctx) => {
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

      if (!prompt || models.length === 0) {
        ctx?.ui?.notify?.('Provide a prompt and at least one model.', 'warning');
        return;
      }

      const cwd = ctx?.cwd || process.cwd();
      lastRun = {
        prompt,
        parallel,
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

      activeRuns += 1;
      await syncPanel(ctx, { initial: true });

      try {
        const runIndex = async (idx) => {
          lastRun.results[idx].status = 'working';
          await syncPanel(ctx);
          const result = await runSingleModel({
            model: models[idx],
            prompt,
            cwd,
            onProgress: (partial) => {
              lastRun.results[idx] = { ...lastRun.results[idx], ...partial, status: 'working' };
              void syncPanel(ctx);
            },
          });
          lastRun.results[idx] = result;
          await syncPanel(ctx);
        };

        if (parallel) {
          await Promise.all(models.map((_, idx) => runIndex(idx)));
        } else {
          for (let i = 0; i < models.length; i += 1) {
            await runIndex(i);
          }
        }

        if (!pichamber?.panel) {
          ctx?.ui?.notify?.(formatCliSummary(lastRun), 'info');
        }
      } finally {
        activeRuns = Math.max(0, activeRuns - 1);
      }
    },
  });

  pi.registerCommand('compare-use-model', {
    description: 'Switch the current session to a chosen model from /compare',
    handler: async (args, ctx) => {
      const spec = String(args || '').trim();
      if (!spec) return;
      ctx?.ui?.notify?.(`Run /model ${spec} to continue with this model in the active session.`, 'info');
    },
  });
}
