/**
 * pi-worktree-bakeoff — Parallel two-model full-tool coding bakeoff in isolated
 * temporary detached git worktrees for PiChamber and plain Pi CLI.
 *
 * - Zero default prompt token overhead (no LLM tools, no system-prompt hooks).
 * - Runs two full-tool coding models (`pi --mode json -p --no-session --no-extensions`)
 *   against the same task in isolated temp worktrees under `os.tmpdir()/pi-bakeoff`.
 * - Auto-selects Parallel when the two models use separate providers, and
 *   Sequential when they share a provider (avoiding single-GPU VRAM thrashing).
 * - Guarantees temp worktree & Windows process-tree cleanup on Apply, Discard,
 *   Cancel, Timeout, and `session_shutdown`.
 * - Registers active runs with PiChamber's session liveness registry
 *   (`Symbol.for('@agegr/pi-web/session-liveness/v1')`).
 */

import * as crypto from 'node:crypto';
import {
  applyBakeoffJsonEvent,
  buildBakeoffPrompt,
  createContenderState,
  extractProvider,
  finalizeContenderMetrics,
  formatCliBakeoffSummary,
  resolveExecutionMode,
  slugifyTask,
} from './lib/bakeoff.js';
import { BAKEOFF_PANEL_HTML, compactBakeoffPanelData } from './lib/panel-html.js';
import { CHILD_RECURSION_ENV_KEY, getModelExtensionArgs, killProcessTree, runShellVerify, spawnPiChild } from './lib/spawn.js';
import {
  applyWinnerAsBranch,
  applyWinnerAsPatch,
  captureWorktreeDiff,
  createTempWorktree,
  evaluateRepoReadiness,
  inspectGitRepo,
  removeWorktreeSafe,
} from './lib/worktree.js';

export const PANEL_ID = 'worktree-bakeoff';
export const STATUS_KEY = 'worktree-bakeoff';
export const DEFAULT_CONTENDER_TIMEOUT_SEC = 300;
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;

function getPiChamber() {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

function getActiveModelSpec(ctx) {
  const m = ctx?.model;
  if (!m) return '';
  if (m.provider && m.id) return `${m.provider}/${m.id}`;
  return String(m.id || '');
}

function suggestSecondModel(ctx, primarySpec) {
  const primaryProvider = extractProvider(primarySpec);
  const candidates = [];
  try {
    const list = typeof ctx?.modelRegistry?.getAvailable === 'function'
      ? ctx.modelRegistry.getAvailable()
      : (typeof ctx?.modelRegistry?.getAll === 'function' ? ctx.modelRegistry.getAll() : []);
    for (const m of list || []) {
      if (m?.provider && m?.id) candidates.push(`${m.provider}/${m.id}`);
    }
  } catch {}
  if (candidates.length === 0 && Array.isArray(ctx?.scopedModels)) {
    for (const sm of ctx.scopedModels) {
      const m = sm?.model || sm;
      if (m?.provider && m?.id) candidates.push(`${m.provider}/${m.id}`);
    }
  }
  const unique = [...new Set(candidates)];
  return unique.find((s) => {
    const p = extractProvider(s);
    return s !== primarySpec && p && primaryProvider && p !== primaryProvider;
  }) || unique.find((s) => s !== primarySpec) || '';
}

function defaultRunContenderAgent({
  model,
  prompt,
  cwd,
  signal,
  timeoutMs,
  onEvent,
  onChild = () => {},
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const args = [
      '--mode', 'json',
      '-p',
      '--no-session',
      '--no-extensions',
      ...getModelExtensionArgs(model),
      '--model', model,
    ];

    let child;
    try {
      ({ child } = spawnPiChild({ args, cwd }));
    } catch (error) {
      resolve({ status: 'failed', error: error?.message || 'Failed to spawn pi', totalMs: 0 });
      return;
    }

    onChild(child);
    let stdoutBuffer = '';
    let stderrText = '';
    let settled = false;

    const finish = (status, extraError = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      onChild(null);
      resolve({
        status,
        error: extraError,
        totalMs: Math.max(0, Date.now() - startedAt),
      });
    };

    const onAbort = () => {
      void killProcessTree(child).finally(() => finish('cancelled', 'Cancelled by user'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      void killProcessTree(child).finally(() => {
        finish('timeout', `Timed out after ${Math.round(timeoutMs / 1000)}s (worktree cleaned up)`);
      });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, nl);
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        onEvent?.(line, Date.now() - startedAt);
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrText.length < 2000) stderrText += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      finish('failed', err?.message || 'Failed to execute pi');
    });

    child.on('close', (code) => {
      if (stdoutBuffer.trim()) {
        onEvent?.(stdoutBuffer, Date.now() - startedAt);
      }
      if (code === 0) {
        finish('done', '');
      } else {
        finish('failed', stderrText.trim() || `pi exited with code ${code}`);
      }
    });

    try {
      child.stdin.on('error', () => {});
      child.stdin.end(prompt, 'utf8');
    } catch (err) {
      void killProcessTree(child).finally(() => finish('failed', err?.message || 'Failed to write prompt to stdin'));
    }
  });
}

async function confirmAction(ctx, title, message) {
  if (typeof ctx?.ui?.confirm === 'function') {
    return Boolean(await ctx.ui.confirm(title, message));
  }
  return true;
}

/**
 * Factory supporting dependency injection for unit & integration tests.
 */
export function createWorktreeBakeoffExtension({
  gitOps = {
    inspectGitRepo,
    createTempWorktree,
    captureWorktreeDiff,
    applyWinnerAsBranch,
    applyWinnerAsPatch,
    removeWorktreeSafe,
  },
  runContenderAgent = defaultRunContenderAgent,
  runVerify = runShellVerify,
  verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  panelThrottleMs = 200,
} = {}) {
  return function worktreeBakeoffExtension(pi) {
    if (process.env[CHILD_RECURSION_ENV_KEY] === '1') return;
    let activeCtx = null;
    let sessionGen = 0;
    let releaseLiveness = () => {};
    let panelMounted = false;
    let currentRun = null;
    let activeAbort = null;
    const liveChildren = new Set();
    let syncTimer = null;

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

      // Keep CLI status line updated while active.
      try {
        if (currentRun && currentRun.status === 'running') {
          const working = currentRun.contenders.filter((c) => c.status === 'working' || c.status === 'verifying').length;
          targetCtx.ui?.setStatus?.(STATUS_KEY, `Bakeoff: ${working} running (${currentRun.parallel ? 'parallel' : 'sequential'})`);
        } else {
          targetCtx.ui?.setStatus?.(STATUS_KEY, undefined);
        }
      } catch {}

      const pichamber = getPiChamber();
      if (!pichamber?.panel) return;

      let badge = null;
      let attention = null;
      if (currentRun) {
        if (currentRun.status === 'running') {
          const working = currentRun.contenders.filter((c) => c.status === 'working' || c.status === 'verifying').length;
          badge = `${working} running`;
        } else if (currentRun.status === 'done') {
          const activeWt = currentRun.contenders.some((c) => c.worktreeActive);
          badge = activeWt ? 'Ready' : 'Done';
        } else if (currentRun.status === 'cancelled') {
          badge = 'Cancelled';
        } else if (currentRun.status === 'failed') {
          badge = 'Failed';
          attention = 'warning';
        }
      }

      const data = compactBakeoffPanelData(currentRun);
      const patch = {
        id: PANEL_ID,
        badge,
        attention,
      };
      if (initial || !panelMounted) {
        patch.title = 'Worktree Bakeoff';
        patch.icon = 'git-branch';
        patch.body = { html: BAKEOFF_PANEL_HTML, data };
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

    const killAllChildren = async () => {
      const toKill = [...liveChildren];
      liveChildren.clear();
      await Promise.all(toKill.map((ch) => killProcessTree(ch)));
    };

    const cleanupContenderWorktree = async (run, contender) => {
      if (!run || !contender || !contender.worktreePath || !contender.worktreeActive) return;
      const wtPath = contender.worktreePath;
      contender.worktreeActive = false;
      try {
        await gitOps.removeWorktreeSafe(run.repoRoot, wtPath);
      } catch {
        // Best effort; worktreeActive already marked false.
      }
    };

    const cleanupAllWorktrees = async (run = currentRun) => {
      if (!run) return;
      await killAllChildren();
      await Promise.all((run.contenders || []).map((c) => cleanupContenderWorktree(run, c)));
    };

    const cancelActiveRace = async (reason = 'Cancelled') => {
      if (activeAbort) {
        try { activeAbort.abort(new Error(reason)); } catch {}
        activeAbort = null;
      }
      await cleanupAllWorktrees(currentRun);
      if (currentRun && currentRun.status === 'running') {
        currentRun.status = 'cancelled';
        currentRun.outcomeNotice = `${reason}. All temporary worktrees removed.`;
        currentRun.outcomeTone = 'warning';
        for (const c of currentRun.contenders) {
          if (c.status === 'waiting' || c.status === 'working' || c.status === 'verifying') {
            c.status = 'cancelled';
          }
        }
      }
    };

    const runSingleContender = async (run, contender, { prompt, signal, timeoutMs, ctx }) => {
      if (signal.aborted) {
        contender.status = 'cancelled';
        return;
      }

      const startedAt = Date.now();
      contender.status = 'working';
      await syncPanelNow(ctx);

      let trackedChild = null;
      const outcome = await runContenderAgent({
        model: contender.model,
        prompt,
        cwd: contender.worktreePath,
        signal,
        timeoutMs,
        onChild: (ch) => {
          if (trackedChild) liveChildren.delete(trackedChild);
          trackedChild = ch;
          if (ch) liveChildren.add(ch);
        },
        onEvent: (line, elapsedMs) => {
          applyBakeoffJsonEvent(contender, line, elapsedMs);
          contender.totalMs = elapsedMs;
          schedulePanelSync(ctx);
        },
      });

      finalizeContenderMetrics(contender, outcome.totalMs || (Date.now() - startedAt));

      if (outcome.status === 'cancelled' || signal.aborted) {
        contender.status = 'cancelled';
        contender.error = contender.error || outcome.error || 'Cancelled';
        await cleanupContenderWorktree(run, contender);
        await syncPanelNow(ctx);
        return;
      }

      if (outcome.status === 'timeout') {
        contender.status = 'timeout';
        contender.error = outcome.error || 'Timed out';
        // Capture any partial diff before enforcing guaranteed worktree removal on timeout.
        try {
          contender.diff = await gitOps.captureWorktreeDiff({
            wtPath: contender.worktreePath,
            baseCommit: run.baseCommit,
          });
        } catch {}
        await cleanupContenderWorktree(run, contender);
        await syncPanelNow(ctx);
        return;
      }

      if (outcome.status === 'failed' || contender.error) {
        contender.status = 'failed';
        contender.error = contender.error || outcome.error || 'Contender failed';
        try {
          contender.diff = await gitOps.captureWorktreeDiff({
            wtPath: contender.worktreePath,
            baseCommit: run.baseCommit,
          });
        } catch {}
        if (!contender.diff?.hasChanges) {
          await cleanupContenderWorktree(run, contender);
        }
        await syncPanelNow(ctx);
        return;
      }

      // Optional verification/test command inside the isolated worktree.
      if (run.verifyCmd && !signal.aborted) {
        contender.status = 'verifying';
        await syncPanelNow(ctx);
        let verifyChild = null;
        contender.verify = await runVerify({
          command: run.verifyCmd,
          cwd: contender.worktreePath,
          signal,
          timeoutMs: verifyTimeoutMs,
          onChild: (ch) => {
            if (verifyChild) liveChildren.delete(verifyChild);
            verifyChild = ch;
            if (ch) liveChildren.add(ch);
          },
        });
      }

      if (signal.aborted) {
        contender.status = 'cancelled';
        await cleanupContenderWorktree(run, contender);
        await syncPanelNow(ctx);
        return;
      }

      try {
        contender.diff = await gitOps.captureWorktreeDiff({
          wtPath: contender.worktreePath,
          baseCommit: run.baseCommit,
        });
      } catch (err) {
        contender.error = `Diff capture failed: ${err?.message || err}`;
      }

      contender.status = 'done';
      // If a finished contender made zero file changes, clean up its empty worktree right away.
      if (!contender.diff?.hasChanges) {
        await cleanupContenderWorktree(run, contender);
      }
      await syncPanelNow(ctx);
    };

    const startBakeoffFlow = async (ctx, initialTask = '') => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;

      if (currentRun && currentRun.status === 'running') {
        targetCtx.ui?.notify?.('A worktree bakeoff is already running. Cancel it first with /bakeoff-cancel.', 'warning');
        return;
      }

      const cwd = targetCtx.cwd || process.cwd();
      const repo = await gitOps.inspectGitRepo(cwd);
      const readiness = evaluateRepoReadiness({
        isGitRepo: repo.isGitRepo,
        hasHead: repo.hasHead,
        dirtyCount: repo.dirtyCount,
        untrackedCount: repo.untrackedCount,
        allowDirty: false,
      });

      if (!readiness.ready && !readiness.needsConfirm) {
        targetCtx.ui?.notify?.(readiness.message, 'error');
        return;
      }

      if (readiness.needsConfirm) {
        const proceedDirty = await confirmAction(
          targetCtx,
          'Dirty working tree detected',
          `${readiness.message}\n\nProceed using clean HEAD snapshots for both worktrees?`,
        );
        if (!proceedDirty) return;
      }

      // If previous bakeoff worktrees are still live, confirm and clean them up before starting a new run.
      if (currentRun && currentRun.contenders.some((c) => c.worktreeActive)) {
        const discardPrev = await confirmAction(
          targetCtx,
          'Replace active bakeoff worktrees?',
          'Previous bakeoff worktrees have not been applied or discarded yet. Discard and remove them to start a new bakeoff?',
        );
        if (!discardPrev) return;
        await cleanupAllWorktrees(currentRun);
      }

      const pichamber = getPiChamber();
      const defaultA = getActiveModelSpec(targetCtx);
      const defaultB = suggestSecondModel(targetCtx, defaultA);

      let modelA = '';
      let modelB = '';
      let task = String(initialTask || '').trim();
      let verifyCmd = '';
      let executionMode = 'auto';
      let timeoutSec = DEFAULT_CONTENDER_TIMEOUT_SEC;

      if (pichamber?.form) {
        const values = await pichamber.form(targetCtx, 'Worktree Bakeoff', [
          { id: 'modelA', label: 'Model A (provider/model-id)', type: 'text', required: true, placeholder: 'provider-a/model-1', initial: defaultA },
          { id: 'modelB', label: 'Model B (provider/model-id)', type: 'text', required: true, placeholder: 'provider-b/model-2', initial: defaultB },
          { id: 'task', label: 'Coding task prompt', type: 'textarea', required: true, initial: task },
          { id: 'verifyCmd', label: 'Optional test/verify command (run in each worktree)', type: 'text', placeholder: 'e.g. npm test or node --test' },
          { id: 'executionMode', label: 'Execution mode (auto = parallel on different providers, sequential on same)', type: 'select', options: ['auto', 'parallel', 'sequential'], initial: 'auto' },
          { id: 'timeoutSec', label: 'Per-model timeout (seconds)', type: 'number', min: 30, max: 1800, initial: String(DEFAULT_CONTENDER_TIMEOUT_SEC) },
        ]);
        if (!values) return;
        modelA = String(values.modelA || '').trim();
        modelB = String(values.modelB || '').trim();
        task = String(values.task || '').trim();
        verifyCmd = String(values.verifyCmd || '').trim();
        executionMode = String(values.executionMode || 'auto').trim();
        timeoutSec = Math.min(1800, Math.max(30, Math.round(Number(values.timeoutSec) || DEFAULT_CONTENDER_TIMEOUT_SEC)));
      } else {
        modelA = String((await targetCtx.ui?.input?.('Model A (provider/model-id)', defaultA)) || '').trim();
        if (!modelA) return;
        modelB = String((await targetCtx.ui?.input?.('Model B (provider/model-id)', defaultB)) || '').trim();
        if (!modelB) return;
        if (!task) {
          task = String((await targetCtx.ui?.input?.('Coding task prompt', '')) || '').trim();
        }
        if (!task) return;
        verifyCmd = String((await targetCtx.ui?.input?.('Optional test/verify command (leave blank to skip)', '')) || '').trim();
        const pickedMode = await targetCtx.ui?.select?.('Execution mode', ['auto', 'parallel', 'sequential']);
        if (pickedMode) executionMode = pickedMode;
      }

      if (!modelA || !modelB || !task) {
        targetCtx.ui?.notify?.('Model A, Model B, and task prompt are required.', 'warning');
        return;
      }

      const mode = resolveExecutionMode({ modelA, modelB, requested: executionMode });
      const runId = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
      const slug = slugifyTask(task);
      const mySessionGen = sessionGen;

      let wtA = '';
      let wtB = '';
      try {
        wtA = await gitOps.createTempWorktree({ repoRoot: repo.repoRoot, baseCommit: repo.baseCommit, runId, slot: 'a' });
        wtB = await gitOps.createTempWorktree({ repoRoot: repo.repoRoot, baseCommit: repo.baseCommit, runId, slot: 'b' });
      } catch (error) {
        if (wtA) await gitOps.removeWorktreeSafe(repo.repoRoot, wtA).catch(() => {});
        if (wtB) await gitOps.removeWorktreeSafe(repo.repoRoot, wtB).catch(() => {});
        targetCtx.ui?.notify?.(`Failed to create isolated git worktrees: ${error?.message || error}`, 'error');
        return;
      }

      if (mySessionGen !== sessionGen) {
        await gitOps.removeWorktreeSafe(repo.repoRoot, wtA).catch(() => {});
        await gitOps.removeWorktreeSafe(repo.repoRoot, wtB).catch(() => {});
        return;
      }

      const run = {
        runId,
        slug,
        repoRoot: repo.repoRoot,
        baseCommit: repo.baseCommit,
        baseBranch: repo.baseBranch,
        task,
        verifyCmd,
        parallel: mode.parallel,
        modeReason: mode.reason,
        status: 'running',
        outcomeNotice: '',
        outcomeTone: 'info',
        actionBusy: false,
        contenders: [
          createContenderState({ slot: 'a', model: modelA, worktreePath: wtA }),
          createContenderState({ slot: 'b', model: modelB, worktreePath: wtB }),
        ],
      };

      currentRun = run;
      const controller = new AbortController();
      activeAbort = controller;
      const prompt = buildBakeoffPrompt(task, verifyCmd);
      const timeoutMs = timeoutSec * 1000;

      await syncPanelNow(targetCtx, { initial: true });

      try {
        if (mode.parallel) {
          await Promise.all(run.contenders.map((c) => runSingleContender(run, c, {
            prompt,
            signal: controller.signal,
            timeoutMs,
            ctx: targetCtx,
          })));
        } else {
          for (const c of run.contenders) {
            if (controller.signal.aborted) break;
            await runSingleContender(run, c, {
              prompt,
              signal: controller.signal,
              timeoutMs,
              ctx: targetCtx,
            });
          }
        }
      } finally {
        if (activeAbort === controller) activeAbort = null;
      }

      if (currentRun !== run) return;

      if (controller.signal.aborted) {
        run.status = 'cancelled';
        await cleanupAllWorktrees(run);
      } else {
        const anyDone = run.contenders.some((c) => c.status === 'done');
        run.status = anyDone ? 'done' : 'failed';
        if (!anyDone) {
          await cleanupAllWorktrees(run);
          run.outcomeNotice = 'Neither contender completed cleanly. All temporary worktrees were removed.';
          run.outcomeTone = 'error';
        }
      }

      await syncPanelNow(targetCtx);
      if (!pichamber?.panel) {
        targetCtx.ui?.notify?.(formatCliBakeoffSummary(run), 'info');
      }
    };

    const getContenderForAction = (slotArg, ctx) => {
      const slot = String(slotArg || '').trim().toLowerCase();
      if (!currentRun || currentRun.status === 'running') {
        ctx?.ui?.notify?.('No completed bakeoff run available.', 'warning');
        return null;
      }
      const contender = currentRun.contenders.find((c) => c.slot === slot);
      if (!contender) {
        ctx?.ui?.notify?.('Specify contender slot `a` or `b`.', 'warning');
        return null;
      }
      if (!contender.worktreeActive) {
        ctx?.ui?.notify?.(`${contender.label} worktree has already been cleaned up.`, 'warning');
        return null;
      }
      if (!contender.diff?.hasChanges) {
        ctx?.ui?.notify?.(`${contender.label} produced no file changes to apply.`, 'warning');
        return null;
      }
      return contender;
    };

    const handleCancelCommand = async (ctx) => {
      activeCtx = ctx || activeCtx;
      if (!currentRun || currentRun.status !== 'running') {
        activeCtx?.ui?.notify?.('No running bakeoff to cancel.', 'info');
        return;
      }
      const ok = await confirmAction(
        activeCtx,
        'Cancel running bakeoff?',
        'Abort both running models and remove temporary git worktrees?',
      );
      if (!ok) return;
      await cancelActiveRace('Cancelled by user');
      await syncPanelNow(activeCtx);
    };

    const handleDiscardCommand = async (ctx) => {
      activeCtx = ctx || activeCtx;
      if (!currentRun) {
        activeCtx?.ui?.notify?.('No bakeoff run to discard.', 'info');
        return;
      }
      const runSnapshot = currentRun;
      const ok = await confirmAction(
        activeCtx,
        'Discard bakeoff & remove worktrees?',
        'Delete temporary git worktrees for both contenders without applying changes?',
      );
      if (!ok || currentRun !== runSnapshot) return;
      currentRun.actionBusy = true;
      await syncPanelNow(activeCtx);
      try {
        await cleanupAllWorktrees(currentRun);
        currentRun.outcomeNotice = 'Discarded bakeoff results and removed all temporary worktrees.';
        currentRun.outcomeTone = 'warning';
        activeCtx?.ui?.notify?.(currentRun.outcomeNotice, 'info');
      } finally {
        currentRun.actionBusy = false;
        await syncPanelNow(activeCtx);
      }
    };

    // --- Pi lifecycle hooks ---

    pi.on('session_start', (_event, ctx) => {
      sessionGen += 1;
      activeCtx = ctx;
      panelMounted = false;
      releaseLiveness();
      const registry = globalThis[Symbol.for('@agegr/pi-web/session-liveness/v1')];
      if (registry?.version === 1 && typeof registry.register === 'function') {
        releaseLiveness = registry.register({
          name: 'pi-worktree-bakeoff',
          sessionId: ctx?.sessionManager?.getSessionId?.() || 'unknown',
          sessionFile: ctx?.sessionManager?.getSessionFile?.(),
          isActive: () => Boolean(currentRun && currentRun.status === 'running'),
        });
      }
      void syncPanelNow(ctx, { initial: true });
    });

    pi.on('session_shutdown', async () => {
      sessionGen += 1;
      clearSyncTimer();
      await cancelActiveRace('Session shutting down');
      releaseLiveness();
      releaseLiveness = () => {};
      if (activeCtx) {
        try { activeCtx.ui?.setStatus?.(STATUS_KEY, undefined); } catch {}
      }
      activeCtx = null;
      panelMounted = false;
    });

    // --- Slash commands ---

    pi.registerCommand('bakeoff', {
      description: 'Run two full-tool coding models in isolated git worktrees (/bakeoff [task | status | cancel | discard])',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const raw = String(args || '').trim();
        const lower = raw.toLowerCase();
        if (lower === 'status') {
          activeCtx.ui?.notify?.(formatCliBakeoffSummary(currentRun), 'info');
          return;
        }
        if (lower === 'cancel') {
          await handleCancelCommand(activeCtx);
          return;
        }
        if (lower === 'discard') {
          await handleDiscardCommand(activeCtx);
          return;
        }
        await startBakeoffFlow(activeCtx, raw);
      },
    });

    pi.registerCommand('bakeoff-new', {
      description: 'Open the Worktree Bakeoff configuration dialog',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        await startBakeoffFlow(activeCtx, String(args || '').trim());
      },
    });

    pi.registerCommand('bakeoff-apply-branch', {
      description: 'Commit bakeoff winner (a|b) to a named branch bakeoff/<slug>-a|b and clean up worktrees',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const contender = getContenderForAction(args, activeCtx);
        if (!contender || currentRun.actionBusy) return;
        const runSnapshot = currentRun;

        const targetHint = `bakeoff/${currentRun.slug}-${contender.slot}`;
        const ok = await confirmAction(
          activeCtx,
          `Create branch from ${contender.label}?`,
          `Commit ${contender.label} (${contender.model}) changes (+${contender.diff.insertions}/-${contender.diff.deletions}) to branch "${targetHint}" and remove both temporary worktrees? Your primary working tree will not be modified.`,
        );
        if (!ok || currentRun !== runSnapshot) return;

        currentRun.actionBusy = true;
        await syncPanelNow(activeCtx);
        try {
          const { branchName, commitSha } = await gitOps.applyWinnerAsBranch({
            repoRoot: currentRun.repoRoot,
            wtPath: contender.worktreePath,
            baseCommit: currentRun.baseCommit,
            slug: currentRun.slug,
            slot: contender.slot,
            model: contender.model,
            task: currentRun.task,
          });
          await cleanupAllWorktrees(currentRun);
          currentRun.outcomeNotice = `Created branch ${branchName} (${commitSha.slice(0, 10)}) from ${contender.label} (${contender.model}) and removed temporary worktrees.`;
          currentRun.outcomeTone = 'success';
          activeCtx.ui?.notify?.(currentRun.outcomeNotice, 'info');
        } catch (error) {
          currentRun.outcomeNotice = `Create branch failed: ${error?.message || error}`;
          currentRun.outcomeTone = 'error';
          activeCtx.ui?.notify?.(currentRun.outcomeNotice, 'error');
        } finally {
          currentRun.actionBusy = false;
          await syncPanelNow(activeCtx);
        }
      },
    });

    pi.registerCommand('bakeoff-apply-patch', {
      description: 'Apply bakeoff winner (a|b) diff patch onto the primary working tree and clean up worktrees',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const contender = getContenderForAction(args, activeCtx);
        if (!contender || currentRun.actionBusy) return;
        const runSnapshot = currentRun;

        const ok = await confirmAction(
          activeCtx,
          `Apply ${contender.label} patch to primary working tree?`,
          `Apply ${contender.label} (${contender.model}) diff (+${contender.diff.insertions}/-${contender.diff.deletions}) onto the primary working tree (verified with git apply --check first) and remove both temporary worktrees?`,
        );
        if (!ok || currentRun !== runSnapshot) return;

        currentRun.actionBusy = true;
        await syncPanelNow(activeCtx);
        try {
          await gitOps.applyWinnerAsPatch({
            repoRoot: currentRun.repoRoot,
            wtPath: contender.worktreePath,
            baseCommit: currentRun.baseCommit,
          });
          await cleanupAllWorktrees(currentRun);
          currentRun.outcomeNotice = `Applied ${contender.label} (${contender.model}) patch cleanly to primary working tree and removed temporary worktrees.`;
          currentRun.outcomeTone = 'success';
          activeCtx.ui?.notify?.(currentRun.outcomeNotice, 'info');
        } catch (error) {
          currentRun.outcomeNotice = `Patch apply failed (primary tree untouched; you can still Create branch): ${error?.message || error}`;
          currentRun.outcomeTone = 'error';
          activeCtx.ui?.notify?.(currentRun.outcomeNotice, 'error');
        } finally {
          currentRun.actionBusy = false;
          await syncPanelNow(activeCtx);
        }
      },
    });

    pi.registerCommand('bakeoff-cancel', {
      description: 'Cancel a running worktree bakeoff and remove temporary worktrees',
      handler: async (_args, ctx) => {
        await handleCancelCommand(ctx);
      },
    });

    pi.registerCommand('bakeoff-discard', {
      description: 'Discard bakeoff results and remove all temporary git worktrees',
      handler: async (_args, ctx) => {
        await handleDiscardCommand(ctx);
      },
    });
  };
}

export default createWorktreeBakeoffExtension();
