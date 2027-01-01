/**
 * pi-worktree-bakeoff — Parallel two-model full-tool coding bakeoff in isolated
 * temporary detached git worktrees for PiChamber and plain Pi CLI.
 *
 * - Zero default prompt token overhead (no LLM tools, no system-prompt hooks).
 * - Supports dependency junction/symlink bootstrap (`link-deps`), `.pi/bakeoff.json`,
 *   dirty working-tree snapshots (`git stash create`), same-model `--thinking`
 *   bakeoffs, per-file diff tabs, list-then-detail (`a`/`b`), Judge A vs B,
 *   Capture Winner as ADR (`pi.events`), persisted chat summary cards, dead-PID
 *   orphan worktree cleanup, and `reportChildUsage`.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import {
  VALID_HARNESS_PROFILES,
  applyBakeoffJsonEvent,
  buildBakeoffPrompt,
  buildJudgePrompt,
  buildWinnerAdrPayload,
  createContenderState,
  extractProvider,
  finalizeContenderMetrics,
  formatCliBakeoffSummary,
  getHarnessProfileArgs,
  resolveExecutionMode,
  slugifyTask,
} from './lib/bakeoff.ts';
import type {
  BakeoffRun,
  ContenderState,
  HarnessProfile,
} from './lib/bakeoff.ts';
import { BAKEOFF_PANEL_HTML, compactBakeoffPanelData } from './lib/panel-html.ts';
import {
  CHILD_RECURSION_ENV_KEY,
  VALID_THINKING_LEVELS,
  getModelExtensionArgs,
  getThinkingArgs,
  killProcessTree,
  normalizeThinkingLevel,
  reportChildUsage,
  runShellVerify,
  spawnPiChild,
} from './lib/spawn.ts';
import type { ShellVerifyOptions, ShellVerifyResult, ThinkingLevel } from './lib/spawn.ts';
import {
  applyWinnerAsBranch,
  applyWinnerAsPatch,
  bootstrapWorktreeDeps,
  captureWorktreeDiff,
  createDirtySnapshotCommit,
  createTempWorktree,
  evaluateRepoReadiness,
  inspectGitRepo,
  loadBakeoffProjectConfig,
  removeWorktreeSafe,
  sweepOrphanWorktrees,
} from './lib/worktree.ts';

export const PANEL_ID = 'worktree-bakeoff';
export const STATUS_KEY = 'worktree-bakeoff';
export const DEFAULT_CONTENDER_TIMEOUT_SEC = 300;
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
export const DEFAULT_JUDGE_TIMEOUT_MS = 120_000;

const SESSION_LIVENESS_SYMBOL = Symbol.for('@agegr/pi-web/session-liveness/v1');

export interface RunContenderAgentOptions {
  model: string;
  thinking?: ThinkingLevel | string;
  harnessProfile?: HarnessProfile | string;
  extraPrompt?: string;
  prompt: string;
  cwd: string;
  signal?: AbortSignal;
  timeoutMs: number;
  noTools?: boolean;
  onEvent?: (line: string, elapsedMs: number) => void;
  onChild?: (child: ChildProcess | null) => void;
}

export interface RunContenderAgentResult {
  status: 'done' | 'failed' | 'timeout' | 'cancelled';
  error: string;
  totalMs: number;
}

export interface WorktreeBakeoffGitOps {
  inspectGitRepo: typeof inspectGitRepo;
  loadBakeoffProjectConfig?: typeof loadBakeoffProjectConfig;
  createDirtySnapshotCommit?: typeof createDirtySnapshotCommit;
  createTempWorktree: typeof createTempWorktree;
  bootstrapWorktreeDeps?: typeof bootstrapWorktreeDeps;
  captureWorktreeDiff: typeof captureWorktreeDiff;
  applyWinnerAsBranch: typeof applyWinnerAsBranch;
  applyWinnerAsPatch: typeof applyWinnerAsPatch;
  removeWorktreeSafe: typeof removeWorktreeSafe;
  sweepOrphanWorktrees?: typeof sweepOrphanWorktrees;
}

export interface CreateWorktreeBakeoffOptions {
  gitOps?: WorktreeBakeoffGitOps;
  runContenderAgent?: (opts: RunContenderAgentOptions) => Promise<RunContenderAgentResult>;
  runVerify?: (opts?: ShellVerifyOptions) => Promise<ShellVerifyResult>;
  verifyTimeoutMs?: number;
  judgeTimeoutMs?: number;
  panelThrottleMs?: number;
}

function getErrorMessage(error: unknown, fallback = ''): string {
  if (error instanceof Error && error.message) return error.message;
  if (
    error
    && typeof error === 'object'
    && 'message' in error
    && typeof (error as { message?: unknown }).message === 'string'
  ) {
    return (error as { message: string }).message;
  }
  const text = String(error ?? '').trim();
  return text || fallback;
}

function getSessionLivenessRegistry(): PiSessionLivenessRegistry | undefined {
  return (globalThis as unknown as Record<symbol, unknown>)[SESSION_LIVENESS_SYMBOL] as PiSessionLivenessRegistry | undefined;
}

function getPiChamber(): PiChamberAPI | null {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

function getActiveModelSpec(ctx: PiContext | null | undefined): string {
  const m = ctx?.model;
  if (!m) return '';
  if (m.provider && m.id) return `${m.provider}/${m.id}`;
  return String(m.id || '');
}

function collectAvailableModels(ctx: PiContext | null | undefined): string[] {
  const candidates: string[] = [];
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
  return [...new Set(candidates)];
}

function suggestSecondModel(ctx: PiContext | null | undefined, primarySpec: string): string {
  const primaryProvider = extractProvider(primarySpec);
  const unique = collectAvailableModels(ctx);
  return unique.find((s) => {
    const p = extractProvider(s);
    return s !== primarySpec && p && primaryProvider && p !== primaryProvider;
  }) || unique.find((s) => s !== primarySpec) || '';
}

async function readSavedReviewerModelFallback(): Promise<string> {
  try {
    const agentDir = String(process.env.PI_CODING_AGENT_DIR || '').trim() || path.join(os.homedir(), '.pi', 'agent');
    const raw = await fs.readFile(path.join(agentDir, 'live-reviewer-config.json'), 'utf8');
    const parsed = JSON.parse(raw) as { reviewerModel?: unknown } | null;
    const model = typeof parsed?.reviewerModel === 'string' ? parsed.reviewerModel.trim() : '';
    return model && model.toLowerCase() !== 'auto' ? model : '';
  } catch {
    return '';
  }
}

function defaultRunContenderAgent({
  model,
  thinking = 'default',
  harnessProfile = 'same',
  extraPrompt = '',
  prompt,
  cwd,
  signal,
  timeoutMs,
  noTools = false,
  onEvent,
  onChild = () => {},
}: RunContenderAgentOptions): Promise<RunContenderAgentResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const args = [
      '--mode', 'json',
      '-p',
      '--no-session',
      '--no-extensions',
      ...getModelExtensionArgs(model),
      ...getThinkingArgs(thinking),
      ...(noTools
        ? ['--no-tools', '--no-skills', '--no-mcp', '--no-prompt-templates']
        : getHarnessProfileArgs(harnessProfile, extraPrompt)),
      '--model', model,
    ];

    let child: ChildProcess;
    try {
      ({ child } = spawnPiChild({ args, cwd }));
    } catch (error) {
      resolve({ status: 'failed', error: getErrorMessage(error, 'Failed to spawn pi'), totalMs: 0 });
      return;
    }

    onChild(child);
    let stdoutBuffer = '';
    let stderrText = '';
    let settled = false;

    const finish = (status: RunContenderAgentResult['status'], extraError = '') => {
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

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBuffer += chunk.toString('utf8');
      let nl: number;
      while ((nl = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, nl);
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        onEvent?.(line, Date.now() - startedAt);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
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
      child.stdin?.on('error', () => {});
      child.stdin?.end(prompt, 'utf8');
    } catch (err) {
      void killProcessTree(child).finally(() => finish('failed', getErrorMessage(err, 'Failed to write prompt to stdin')));
    }
  });
}

async function confirmAction(ctx: PiContext | null | undefined, title: string, message: string): Promise<boolean> {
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
    loadBakeoffProjectConfig,
    createDirtySnapshotCommit,
    createTempWorktree,
    bootstrapWorktreeDeps,
    captureWorktreeDiff,
    applyWinnerAsBranch,
    applyWinnerAsPatch,
    removeWorktreeSafe,
    sweepOrphanWorktrees,
  },
  runContenderAgent = defaultRunContenderAgent,
  runVerify = runShellVerify,
  verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  judgeTimeoutMs = DEFAULT_JUDGE_TIMEOUT_MS,
  panelThrottleMs = 200,
}: CreateWorktreeBakeoffOptions = {}): (pi: PiExtensionAPI) => void {
  return function worktreeBakeoffExtension(pi: PiExtensionAPI): void {
    if (process.env[CHILD_RECURSION_ENV_KEY] === '1') return;

    let activeCtx: PiContext | null = null;
    let sessionGen = 0;
    let releaseLiveness: () => void = () => {};
    let panelMounted = false;
    let currentRun: BakeoffRun | null = null;
    let activeAbort: AbortController | null = null;
    let judgeAbort: AbortController | null = null;
    let knownReviewerModel = '';
    const liveChildren = new Set<ChildProcess>();
    let syncTimer: ReturnType<typeof setTimeout> | null = null;

    try {
      pi?.events?.on?.('pi-live-reviewer:model', (payload) => {
        if (payload?.reviewerModel) knownReviewerModel = String(payload.reviewerModel).trim();
      });
    } catch {}

    const clearSyncTimer = () => {
      if (syncTimer) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
    };

    const publishSummaryCard = async (ctx: PiContext | null, run: BakeoffRun | null): Promise<void> => {
      const pichamber = getPiChamber();
      if (!pichamber?.card || !run || !ctx) return;
      const items = (run.contenders || []).map((c) => {
        const diffMeta = c.diff?.hasChanges
          ? `${c.diff.files.length}f +${c.diff.insertions}/-${c.diff.deletions}`
          : 'no diff';
        const verifyStr = c.verify?.status && c.verify.status !== 'skipped'
          ? ` · verify:${c.verify.status}`
          : '';
        const statusState = c.status === 'done'
          ? 'done'
          : (c.status === 'failed' || c.status === 'timeout' ? 'failed' : (c.status === 'cancelled' ? 'stopped' : 'working'));
        const tone = c.verify?.status === 'passed'
          ? 'success'
          : (c.status === 'failed' || c.status === 'timeout' || c.verify?.status === 'failed' ? 'error' : 'info');
        return {
          id: c.slot,
          title: `${c.label}: ${c.model}${c.thinking && c.thinking !== 'default' ? ` (${c.thinking})` : ''}`.slice(0, 80),
          description: (c.error || `${diffMeta}${verifyStr} · ${(c.totalMs / 1000).toFixed(1)}s · ${c.toolCallCount} tools`).slice(0, 200),
          meta: diffMeta.slice(0, 40),
          status: {
            label: (c.verify?.status && c.verify.status !== 'skipped' ? `${c.status}/${c.verify.status}` : c.status).slice(0, 24),
            tone,
            state: statusState,
          },
        };
      });

      const titlePrefix = run.outcomeNotice
        ? `Bakeoff: ${run.slug}`
        : `Bakeoff (${run.status}): ${run.slug}`;

      const cardPayload: PiChamberCardConfig = {
        id: `bakeoff-${String(run.runId || 'run').toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`.slice(0, 64),
        title: titlePrefix.slice(0, 80),
        blocks: [
          { component: 'items', props: { layout: 'list', items } },
          ...(run.outcomeNotice
            ? [{ component: 'kv', props: { rows: [{ label: 'Outcome', value: run.outcomeNotice.slice(0, 200), tone: run.outcomeTone === 'success' ? 'success' : (run.outcomeTone === 'error' ? 'error' : 'info') }] } }]
            : []),
        ],
        actions: [
          { label: 'Open Bakeoff', open: { panel: PANEL_ID }, icon: 'git-branch' },
          ...(run.status === 'done'
            ? [{ label: 'Judge A vs B', command: 'bakeoff-judge', variant: 'outline' as const }]
            : []),
        ],
      };

      try {
        await pichamber.card(ctx, cardPayload);
      } catch {
        // Non-fatal in minimal hosts.
      }
    };

    const syncPanelNow = async (ctx: PiContext | null, { initial = false }: { initial?: boolean } = {}): Promise<void> => {
      clearSyncTimer();
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;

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

      let badge: string | null = null;
      let attention: 'warning' | 'error' | null = null;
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
      const patch: PiChamberPanelPatch = {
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

    const schedulePanelSync = (ctx: PiContext | null): void => {
      if (syncTimer) return;
      syncTimer = setTimeout(() => {
        syncTimer = null;
        void syncPanelNow(ctx);
      }, panelThrottleMs);
      if (typeof syncTimer.unref === 'function') syncTimer.unref();
    };

    const killAllChildren = async (snapshot: ChildProcess[] = []): Promise<void> => {
      const toKill = new Set([...snapshot, ...liveChildren]);
      liveChildren.clear();
      await Promise.all([...toKill].map((ch) => killProcessTree(ch)));
    };

    const cleanupContenderWorktree = async (run: BakeoffRun | null, contender: ContenderState | null): Promise<void> => {
      if (!run || !contender || !contender.worktreePath || !contender.worktreeActive) return;
      const wtPath = contender.worktreePath;
      contender.worktreeActive = false;
      try {
        await gitOps.removeWorktreeSafe(run.repoRoot, wtPath, { linkedDeps: contender.linkedDeps || [] });
      } catch {
        // Best effort; worktreeActive already marked false.
      }
    };

    const cleanupAllWorktrees = async (
      run: BakeoffRun | null = currentRun,
      childrenSnapshot: ChildProcess[] = [],
    ): Promise<void> => {
      if (!run) return;
      await killAllChildren(childrenSnapshot);
      await Promise.all((run.contenders || []).map((c) => cleanupContenderWorktree(run, c)));
    };

    const cancelActiveRace = async (reason = 'Cancelled'): Promise<void> => {
      const snapshot = [...liveChildren];
      if (activeAbort) {
        try { activeAbort.abort(new Error(reason)); } catch {}
        activeAbort = null;
      }
      if (judgeAbort) {
        try { judgeAbort.abort(new Error(reason)); } catch {}
        judgeAbort = null;
      }
      await cleanupAllWorktrees(currentRun, snapshot);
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

    const resolveJudgeModel = async (ctx: PiContext | null, run: BakeoffRun | null): Promise<string> => {
      try {
        pi?.events?.emit?.('pi-live-reviewer:query-model', {
          respond: (info) => {
            if (info?.reviewerModel) knownReviewerModel = String(info.reviewerModel).trim();
          },
        });
      } catch {}
      if (knownReviewerModel) return knownReviewerModel;

      const savedRev = await readSavedReviewerModelFallback();
      if (savedRev) return savedRev;

      const used = new Set((run?.contenders || []).map((c) => c.model));
      const available = collectAvailableModels(ctx);
      const third = available.find((m) => !used.has(m));
      if (third) return third;
      return getActiveModelSpec(ctx) || run?.contenders?.[0]?.model || '';
    };

    const runSingleContender = async (
      run: BakeoffRun,
      contender: ContenderState,
      { prompt, signal, timeoutMs, ctx }: { prompt: string; signal: AbortSignal; timeoutMs: number; ctx: PiContext },
    ): Promise<void> => {
      if (signal.aborted) {
        contender.status = 'cancelled';
        return;
      }

      const startedAt = Date.now();
      contender.status = 'working';
      await syncPanelNow(ctx);

      // Optional project setupCmd before agent starts (only when confirmed by user).
      if (run.setupCmd && !signal.aborted) {
        let setupChild: ChildProcess | null = null;
        await runVerify({
          command: run.setupCmd,
          cwd: contender.worktreePath,
          signal,
          timeoutMs: verifyTimeoutMs,
          onChild: (ch) => {
            if (setupChild) liveChildren.delete(setupChild);
            setupChild = ch;
            if (ch) liveChildren.add(ch);
          },
        });
      }

      let trackedChild: ChildProcess | null = null;
      const outcome = await runContenderAgent({
        model: contender.model,
        thinking: contender.thinking,
        harnessProfile: contender.harnessProfile,
        extraPrompt: contender.extraPrompt,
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
      reportChildUsage(pi, ctx, {
        kind: 'worktree-bakeoff',
        modelSpec: contender.model,
        inputTokens: contender.inputTokens,
        outputTokens: contender.outputTokens,
        totalTokens: contender.totalTokens,
        note: `slot=${contender.slot}`,
      });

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
        try {
          contender.diff = await gitOps.captureWorktreeDiff({
            wtPath: contender.worktreePath,
            baseCommit: run.baseCommit,
            linkedDeps: contender.linkedDeps || [],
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
            linkedDeps: contender.linkedDeps || [],
          });
        } catch {}
        if (!contender.diff?.hasChanges) {
          await cleanupContenderWorktree(run, contender);
        }
        await syncPanelNow(ctx);
        return;
      }

      if (run.verifyCmd && !signal.aborted) {
        contender.status = 'verifying';
        await syncPanelNow(ctx);
        let verifyChild: ChildProcess | null = null;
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
          linkedDeps: contender.linkedDeps || [],
        });
      } catch (err) {
        contender.error = `Diff capture failed: ${getErrorMessage(err)}`;
      }

      contender.status = 'done';
      if (!contender.diff?.hasChanges) {
        await cleanupContenderWorktree(run, contender);
      }
      await syncPanelNow(ctx);
    };

    const startBakeoffFlow = async (ctx: PiContext | null, initialTask = ''): Promise<void> => {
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

      let effectiveBaseCommit = repo.baseCommit;
      let usedDirtySnapshot = false;
      const pichamber = getPiChamber();

      if (readiness.needsConfirm) {
        if (typeof pichamber?.choose === 'function') {
          const picked = await pichamber.choose(
            targetCtx,
            'Dirty working tree detected',
            [
              { id: 'snapshot', label: 'Include uncommitted edits as base', description: 'Branch worktrees from anonymous git stash create snapshot (working tree untouched)' },
              { id: 'head', label: 'Use clean HEAD', description: 'Ignore uncommitted edits and branch from HEAD' },
              { id: 'cancel', label: 'Cancel', description: 'Do not start bakeoff' },
            ],
            { message: readiness.message },
          );
          if (!picked || picked.id === 'cancel') return;
          if (picked.id === 'snapshot' && typeof gitOps.createDirtySnapshotCommit === 'function') {
            const snap = await gitOps.createDirtySnapshotCommit(repo.repoRoot);
            if (snap?.commitSha) {
              effectiveBaseCommit = snap.commitSha;
              usedDirtySnapshot = true;
            }
          }
        } else {
          const proceedDirty = await confirmAction(
            targetCtx,
            'Dirty working tree detected',
            `${readiness.message}\n\nProceed using clean HEAD snapshots for both worktrees?`,
          );
          if (!proceedDirty) return;
        }
      }

      if (currentRun && currentRun.contenders.some((c) => c.worktreeActive)) {
        const discardPrev = await confirmAction(
          targetCtx,
          'Replace active bakeoff worktrees?',
          'Previous bakeoff worktrees have not been applied or discarded yet. Discard and remove them to start a new bakeoff?',
        );
        if (!discardPrev) return;
        await cleanupAllWorktrees(currentRun);
      }

      const projectCfg = typeof gitOps.loadBakeoffProjectConfig === 'function'
        ? await gitOps.loadBakeoffProjectConfig(repo.repoRoot)
        : {};
      const availableModels = collectAvailableModels(targetCtx);
      const defaultA = getActiveModelSpec(targetCtx) || availableModels[0] || '';
      const defaultB = suggestSecondModel(targetCtx, defaultA) || defaultA;

      let modelA = '';
      let modelB = '';
      let thinkingA: ThinkingLevel = 'default';
      let thinkingB: ThinkingLevel = 'default';
      let profileB: HarnessProfile = 'same';
      let extraPromptB = '';
      let task = String(initialTask || '').trim();
      let verifyCmd = projectCfg.verifyCmd || '';
      let setupCmd = projectCfg.setupCmd || '';
      let bootstrapMode = projectCfg.bootstrap || 'none';
      let executionMode = 'auto';
      let timeoutSec = DEFAULT_CONTENDER_TIMEOUT_SEC;

      if (pichamber?.form) {
        const modelAField: PiChamberFormField = availableModels.length > 0
          ? { id: 'modelA', label: 'Model A', type: 'select', options: availableModels, required: true, initial: availableModels.includes(defaultA) ? defaultA : availableModels[0] }
          : { id: 'modelA', label: 'Model A (provider/model-id)', type: 'text', required: true, placeholder: 'provider-a/model-1', initial: defaultA };
        const modelBField: PiChamberFormField = availableModels.length > 0
          ? { id: 'modelB', label: 'Model B', type: 'select', options: availableModels, required: true, initial: availableModels.includes(defaultB) ? defaultB : availableModels[0] }
          : { id: 'modelB', label: 'Model B (provider/model-id)', type: 'text', required: true, placeholder: 'provider-b/model-2', initial: defaultB };

        const values = await pichamber.form(targetCtx, 'Worktree Bakeoff', [
          modelAField,
          modelBField,
          { id: 'thinkingA', label: 'Model A thinking (--thinking)', type: 'select', options: [...VALID_THINKING_LEVELS], initial: 'default' },
          { id: 'thinkingB', label: 'Model B thinking (--thinking)', type: 'select', options: [...VALID_THINKING_LEVELS], initial: 'default' },
          { id: 'task', label: 'Coding task prompt', type: 'textarea', required: true, initial: task },
          { id: 'verifyCmd', label: 'Optional test/verify command (run in each worktree)', type: 'text', placeholder: 'e.g. npm test or node --test', initial: verifyCmd },
          { id: 'bootstrap', label: 'Bootstrap worktree deps (link node_modules/.venv)', type: 'select', options: ['none', 'link-deps'], initial: bootstrapMode || 'none' },
          { id: 'executionMode', label: 'Execution mode (auto = parallel on different providers)', type: 'select', options: ['auto', 'parallel', 'sequential'], initial: 'auto' },
          { id: 'timeoutSec', label: 'Per-model timeout (seconds)', type: 'number', min: 30, max: 1800, initial: String(DEFAULT_CONTENDER_TIMEOUT_SEC) },
          { id: 'profileB', label: 'Model B harness flags (optional Config A/B)', type: 'select', options: [...VALID_HARNESS_PROFILES], initial: 'same' },
          { id: 'extraPromptB', label: 'Model B extra prompt / AGENTS file (optional Config A/B)', type: 'text', placeholder: 'path/to/AGENTS.md or inline rule', initial: '' },
        ]);
        if (!values) return;
        modelA = String(values.modelA || '').trim();
        modelB = String(values.modelB || '').trim();
        thinkingA = normalizeThinkingLevel(values.thinkingA);
        thinkingB = normalizeThinkingLevel(values.thinkingB);
        const rawProfileB = String(values.profileB || '').trim();
        profileB = (VALID_HARNESS_PROFILES as readonly string[]).includes(rawProfileB)
          ? (rawProfileB as HarnessProfile)
          : 'same';
        extraPromptB = String(values.extraPromptB || '').trim();
        task = String(values.task || '').trim();
        verifyCmd = String(values.verifyCmd || '').trim();
        bootstrapMode = values.bootstrap === 'link-deps' ? 'link-deps' : 'none';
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
        verifyCmd = String((await targetCtx.ui?.input?.('Optional test/verify command (leave blank to skip)', verifyCmd)) || '').trim();
        const pickedMode = await targetCtx.ui?.select?.('Execution mode', ['auto', 'parallel', 'sequential']);
        if (pickedMode) executionMode = pickedMode;
      }

      if (!modelA || !modelB || !task) {
        targetCtx.ui?.notify?.('Model A, Model B, and task prompt are required.', 'warning');
        return;
      }

      if (setupCmd) {
        const allowSetup = await confirmAction(
          targetCtx,
          'Run .pi/bakeoff.json setupCmd?',
          `Repository .pi/bakeoff.json specifies a setup command:\n${setupCmd}\n\nRun it in each isolated worktree before starting?`,
        );
        if (!allowSetup) setupCmd = '';
      }

      const mode = resolveExecutionMode({ modelA, modelB, requested: executionMode });
      const runId = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
      const slug = slugifyTask(task);
      const mySessionGen = sessionGen;

      let wtA = '';
      let wtB = '';
      try {
        wtA = await gitOps.createTempWorktree({ repoRoot: repo.repoRoot, baseCommit: effectiveBaseCommit, runId, slot: 'a' });
        wtB = await gitOps.createTempWorktree({ repoRoot: repo.repoRoot, baseCommit: effectiveBaseCommit, runId, slot: 'b' });
      } catch (error) {
        if (wtA) await gitOps.removeWorktreeSafe(repo.repoRoot, wtA).catch(() => {});
        if (wtB) await gitOps.removeWorktreeSafe(repo.repoRoot, wtB).catch(() => {});
        targetCtx.ui?.notify?.(`Failed to create isolated git worktrees: ${getErrorMessage(error)}`, 'error');
        return;
      }

      if (mySessionGen !== sessionGen) {
        await gitOps.removeWorktreeSafe(repo.repoRoot, wtA).catch(() => {});
        await gitOps.removeWorktreeSafe(repo.repoRoot, wtB).catch(() => {});
        return;
      }

      const contenderA = createContenderState({ slot: 'a', model: modelA, thinking: thinkingA, worktreePath: wtA });
      const contenderB = createContenderState({ slot: 'b', model: modelB, thinking: thinkingB, harnessProfile: profileB, extraPrompt: extraPromptB, worktreePath: wtB });

      if (bootstrapMode === 'link-deps' && typeof gitOps.bootstrapWorktreeDeps === 'function') {
        const linkDirs = projectCfg.linkDirs && projectCfg.linkDirs.length > 0 ? projectCfg.linkDirs : undefined;
        contenderA.linkedDeps = await gitOps.bootstrapWorktreeDeps({ repoRoot: repo.repoRoot, wtPath: wtA, linkDirs });
        contenderB.linkedDeps = await gitOps.bootstrapWorktreeDeps({ repoRoot: repo.repoRoot, wtPath: wtB, linkDirs });
      }

      const run: BakeoffRun = {
        runId,
        slug,
        repoRoot: repo.repoRoot,
        baseCommit: effectiveBaseCommit,
        baseBranch: repo.baseBranch,
        usedDirtySnapshot,
        bootstrapMode,
        setupCmd,
        task,
        verifyCmd,
        parallel: mode.parallel,
        modeReason: mode.reason,
        status: 'running',
        outcomeNotice: '',
        outcomeTone: 'info',
        actionBusy: false,
        judge: null,
        contenders: [contenderA, contenderB],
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
      await publishSummaryCard(targetCtx, run);
      if (!pichamber?.panel) {
        targetCtx.ui?.notify?.(formatCliBakeoffSummary(run), 'info');
      }
    };

    const getContenderForAction = (slotArg: unknown, ctx: PiContext | null): ContenderState | null => {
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

    const handleCancelCommand = async (ctx: PiContext | null): Promise<void> => {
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

    const handleDiscardCommand = async (ctx: PiContext | null): Promise<void> => {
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
      runSnapshot.actionBusy = true;
      await syncPanelNow(activeCtx);
      try {
        await cleanupAllWorktrees(runSnapshot);
        runSnapshot.outcomeNotice = 'Discarded bakeoff results and removed all temporary worktrees.';
        runSnapshot.outcomeTone = 'warning';
        activeCtx?.ui?.notify?.(runSnapshot.outcomeNotice, 'info');
      } finally {
        runSnapshot.actionBusy = false;
        await syncPanelNow(activeCtx);
        await publishSummaryCard(activeCtx, runSnapshot);
      }
    };

    const handleJudgeCommand = async (ctx: PiContext | null): Promise<void> => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;
      activeCtx = targetCtx;
      if (!currentRun || currentRun.status === 'running') {
        targetCtx.ui?.notify?.('Wait for a bakeoff run to finish before judging.', 'warning');
        return;
      }
      if (currentRun.judge?.status === 'working') return;

      const runSnapshot = currentRun;
      const judgeModel = await resolveJudgeModel(targetCtx, runSnapshot);
      if (!judgeModel) {
        targetCtx.ui?.notify?.('No judge model available.', 'warning');
        return;
      }

      runSnapshot.judge = { status: 'working', model: judgeModel, text: '', error: '' };
      await syncPanelNow(targetCtx);

      const judgeState = createContenderState({ slot: 'a', model: judgeModel });
      const controller = new AbortController();
      judgeAbort = controller;
      let judgeChild: ChildProcess | null = null;
      let outcome: RunContenderAgentResult;
      try {
        outcome = await runContenderAgent({
          model: judgeModel,
          prompt: buildJudgePrompt(runSnapshot),
          cwd: runSnapshot.repoRoot || targetCtx.cwd || process.cwd(),
          signal: controller.signal,
          timeoutMs: judgeTimeoutMs,
          noTools: true,
          onChild: (ch) => {
            if (judgeChild) liveChildren.delete(judgeChild);
            judgeChild = ch;
            if (ch) liveChildren.add(ch);
          },
          onEvent: (line, elapsedMs) => {
            applyBakeoffJsonEvent(judgeState, line, elapsedMs);
          },
        });
      } finally {
        if (judgeAbort === controller) judgeAbort = null;
        if (judgeChild) liveChildren.delete(judgeChild);
      }

      reportChildUsage(pi, targetCtx, {
        kind: 'worktree-bakeoff-judge',
        modelSpec: judgeModel,
        inputTokens: judgeState.inputTokens,
        outputTokens: judgeState.outputTokens,
        totalTokens: judgeState.totalTokens,
        note: `run=${runSnapshot.slug}`,
      });

      if (currentRun !== runSnapshot) return;
      if (outcome.status === 'done' && !judgeState.error) {
        runSnapshot.judge = { status: 'done', model: judgeModel, text: judgeState.text || '(empty verdict)', error: '' };
      } else {
        runSnapshot.judge = { status: 'failed', model: judgeModel, text: '', error: judgeState.error || outcome.error || 'Judge failed' };
      }
      await syncPanelNow(targetCtx);
      if (!getPiChamber()?.panel) {
        targetCtx.ui?.notify?.(runSnapshot.judge.text || runSnapshot.judge.error, 'info');
      }
    };

    // --- Pi lifecycle hooks ---

    pi.on('session_start', (_event, ctx) => {
      sessionGen += 1;
      activeCtx = ctx;
      panelMounted = false;
      releaseLiveness();
      const registry = getSessionLivenessRegistry();
      if (registry?.version === 1 && typeof registry.register === 'function') {
        releaseLiveness = registry.register({
          name: 'pi-worktree-bakeoff',
          sessionId: ctx?.sessionManager?.getSessionId?.() || 'unknown',
          sessionFile: ctx?.sessionManager?.getSessionFile?.(),
          isActive: () => Boolean(currentRun && currentRun.status === 'running'),
        });
      }
      if (typeof gitOps.sweepOrphanWorktrees === 'function') {
        void gitOps.sweepOrphanWorktrees().catch(() => {});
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
      description: 'Run two full-tool coding models in isolated git worktrees (/bakeoff [task | status | judge | cancel | discard | cleanup])',
      handler: async (args, ctx) => {
        const targetCtx = ctx || activeCtx;
        activeCtx = targetCtx;
        const raw = String(args || '').trim();
        const lower = raw.toLowerCase();
        if (lower === 'status') {
          targetCtx?.ui?.notify?.(formatCliBakeoffSummary(currentRun), 'info');
          return;
        }
        if (lower === 'cancel') {
          await handleCancelCommand(targetCtx);
          return;
        }
        if (lower === 'discard') {
          await handleDiscardCommand(targetCtx);
          return;
        }
        if (lower === 'judge') {
          await handleJudgeCommand(targetCtx);
          return;
        }
        if (lower === 'cleanup') {
          const swept = typeof gitOps.sweepOrphanWorktrees === 'function'
            ? await gitOps.sweepOrphanWorktrees()
            : { sweptCount: 0, sweptPaths: [] };
          targetCtx?.ui?.notify?.(`Swept ${swept.sweptCount} orphan bakeoff worktree(s).`, 'info');
          return;
        }
        await startBakeoffFlow(targetCtx, raw);
      },
    });

    pi.registerCommand('bakeoff-new', {
      description: 'Open the Worktree Bakeoff configuration dialog',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        await startBakeoffFlow(activeCtx, String(args || '').trim());
      },
    });

    pi.registerCommand('bakeoff-judge', {
      description: 'Run a 3rd judge model to compare Model A vs Model B bakeoff diffs and test results',
      handler: async (_args, ctx) => {
        await handleJudgeCommand(ctx);
      },
    });

    pi.registerCommand('bakeoff-capture-adr', {
      description: 'Open pi-decision-capture pre-filled with the chosen bakeoff winner (a|b)',
      handler: async (args, ctx) => {
        const targetCtx = ctx || activeCtx;
        activeCtx = targetCtx;
        if (!currentRun || !targetCtx) {
          targetCtx?.ui?.notify?.('No bakeoff run available to capture as an ADR.', 'warning');
          return;
        }
        const slot = String(args || 'a').trim().toLowerCase() === 'b' ? 'b' : 'a';
        const payload = buildWinnerAdrPayload(currentRun, slot);
        let handled = false;
        try {
          pi?.events?.emit?.('pi-decision-capture:open', {
            ctx: targetCtx,
            prefill: payload,
            ack: () => { handled = true; },
          });
        } catch {}
        if (!handled) {
          const fallback = `# ${payload.title}\n- **Why:** ${payload.why}\n- **Alternative:** ${payload.alternative}\n- **Revisit trigger:** ${payload.revisitTrigger}`;
          if (typeof targetCtx.ui?.setEditorText === 'function') {
            targetCtx.ui.setEditorText(`/capture ${payload.title}`);
          }
          targetCtx.ui?.notify?.(`pi-decision-capture listener unavailable; summary:\n${fallback}`, 'info');
        }
      },
    });

    pi.registerCommand('bakeoff-apply-branch', {
      description: 'Commit bakeoff winner (a|b) to a named branch bakeoff/<slug>-a|b and clean up worktrees',
      handler: async (args, ctx) => {
        const targetCtx = ctx || activeCtx;
        activeCtx = targetCtx;
        const contender = getContenderForAction(args, targetCtx);
        if (!contender || !currentRun || currentRun.actionBusy) return;
        const runSnapshot = currentRun;

        const targetHint = `bakeoff/${runSnapshot.slug}-${contender.slot}`;
        const ok = await confirmAction(
          targetCtx,
          `Create branch from ${contender.label}?`,
          `Commit ${contender.label} (${contender.model}) changes (+${contender.diff.insertions}/-${contender.diff.deletions}) to branch "${targetHint}" and remove both temporary worktrees? Your primary working tree will not be modified.`,
        );
        if (!ok || currentRun !== runSnapshot) return;

        runSnapshot.actionBusy = true;
        await syncPanelNow(targetCtx);
        try {
          const { branchName, commitSha } = await gitOps.applyWinnerAsBranch({
            repoRoot: runSnapshot.repoRoot,
            wtPath: contender.worktreePath,
            baseCommit: runSnapshot.baseCommit,
            slug: runSnapshot.slug,
            slot: contender.slot,
            model: contender.model,
            task: runSnapshot.task,
            linkedDeps: contender.linkedDeps || [],
          });
          await cleanupAllWorktrees(runSnapshot);
          runSnapshot.outcomeNotice = `Created branch ${branchName} (${commitSha.slice(0, 10)}) from ${contender.label} (${contender.model}) and removed temporary worktrees.`;
          runSnapshot.outcomeTone = 'success';
          targetCtx?.ui?.notify?.(runSnapshot.outcomeNotice, 'info');
        } catch (error) {
          runSnapshot.outcomeNotice = `Create branch failed: ${getErrorMessage(error)}`;
          runSnapshot.outcomeTone = 'error';
          targetCtx?.ui?.notify?.(runSnapshot.outcomeNotice, 'error');
        } finally {
          runSnapshot.actionBusy = false;
          await syncPanelNow(targetCtx);
          await publishSummaryCard(targetCtx, runSnapshot);
        }
      },
    });

    pi.registerCommand('bakeoff-apply-patch', {
      description: 'Apply bakeoff winner (a|b) diff patch onto the primary working tree and clean up worktrees',
      handler: async (args, ctx) => {
        const targetCtx = ctx || activeCtx;
        activeCtx = targetCtx;
        const contender = getContenderForAction(args, targetCtx);
        if (!contender || !currentRun || currentRun.actionBusy) return;
        const runSnapshot = currentRun;

        const ok = await confirmAction(
          targetCtx,
          `Apply ${contender.label} patch to primary working tree?`,
          `Apply ${contender.label} (${contender.model}) diff (+${contender.diff.insertions}/-${contender.diff.deletions}) onto the primary working tree (verified with git apply --check first) and remove both temporary worktrees?`,
        );
        if (!ok || currentRun !== runSnapshot) return;

        runSnapshot.actionBusy = true;
        await syncPanelNow(targetCtx);
        try {
          await gitOps.applyWinnerAsPatch({
            repoRoot: runSnapshot.repoRoot,
            wtPath: contender.worktreePath,
            baseCommit: runSnapshot.baseCommit,
            linkedDeps: contender.linkedDeps || [],
          });
          await cleanupAllWorktrees(runSnapshot);
          runSnapshot.outcomeNotice = `Applied ${contender.label} (${contender.model}) patch cleanly to primary working tree and removed temporary worktrees.`;
          runSnapshot.outcomeTone = 'success';
          targetCtx?.ui?.notify?.(runSnapshot.outcomeNotice, 'info');
        } catch (error) {
          runSnapshot.outcomeNotice = `Patch apply failed (primary tree untouched; you can still Create branch): ${getErrorMessage(error)}`;
          runSnapshot.outcomeTone = 'error';
          targetCtx?.ui?.notify?.(runSnapshot.outcomeNotice, 'error');
        } finally {
          runSnapshot.actionBusy = false;
          await syncPanelNow(targetCtx);
          await publishSummaryCard(targetCtx, runSnapshot);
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
