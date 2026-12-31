/**
 * pi-live-reviewer — Async over-the-shoulder shadow code reviewer for PiChamber
 * and plain Pi CLI.
 *
 * - Zero default prompt token overhead: no LLM tools registered, no system-prompt hooks.
 * - Auto-enabled on new sessions by default (`defaultEnabled: true`) whenever a
 *   reviewer model is configured or a separate-provider model is available, with
 *   1-click pause in the composer menu (`pichamber.control`, `kind: 'menu'`),
 *   `/live-review` settings (`pichamber.form`), and a Critical-only chat card
 *   (`pichamber.card`) with a 1-click "Open Live Reviewer" panel button.
 * - Single-flight / cancel-superseded background execution of read-only child
 *   `pi --mode json -p --no-session --no-extensions ...` so GPU 1 never stalls.
 * - Registers active background runs with PiChamber's session liveness registry
 *   (`Symbol.for('@agegr/pi-web/session-liveness/v1')`) and cleans up children on
 *   `session_shutdown`.
 * - Autonomous Critical self-improvement by default (`autoSend: 'critical_only'`)
 *   with fingerprint dedupe, diff-hash dedupe, cooldown, and consecutive-steer
 *   circuit breaker; human-in-the-loop (`autoSend: 'off'`) remains selectable.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectWorkspaceDiff, normalizeRepoPath, sliceUtf8Bytes } from './lib/diff.js';
import {
  LANGUAGE_RULE_PACKS,
  detectMatchingLanguagePacks,
  formatEnabledLanguageSummary,
  normalizeLanguageRules,
  parseLanguageRuleArgs,
} from './lib/languages.js';
import { LIVE_REVIEWER_PANEL_HTML, compactPanelData } from './lib/panel-html.js';
import {
  AutoSteerGuard,
  DEFAULT_AUTO_STEER_COOLDOWN_MS,
  DEFAULT_MAX_CONSECUTIVE_AUTO_STEERS,
  SingleFlightReviewQueue,
} from './lib/queue.js';
import {
  applyPiJsonEvent,
  buildReviewPrompt,
  countBySeverity,
  formatCliStatus,
  formatFindingsForCoder,
  parseReviewResponse,
} from './lib/reviewer.js';
import { CHILD_RECURSION_ENV_KEY, getModelExtensionArgs, killProcessTree, spawnPiChild } from './lib/spawn.js';

export const PANEL_ID = 'live-reviewer';
export const CONTROL_ID = 'live-review';
export const STATUS_KEY = 'live-reviewer';
export const DEFAULT_RUN_TIMEOUT_MS = 120_000;
export const DEFAULT_DEBOUNCE_SEC = 6;
export const MAX_PROJECT_RULES_BYTES = 4 * 1024;
export const PROJECT_RULES_REL_PATH = path.join('.pi', 'live-reviewer-rules.md');

const MUTATING_TOOLS = new Set(['edit', 'write', 'bash', 'powershell']);
const FILE_EDIT_TOOLS = new Set(['edit', 'write']);

function getPiChamber() {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

export function extractProvider(modelSpec) {
  const s = String(modelSpec || '').trim();
  const idx = s.indexOf('/');
  return idx > 0 ? s.slice(0, idx).toLowerCase() : '';
}

function getActiveModelSpec(ctx) {
  const m = ctx?.model;
  if (!m) return '';
  if (m.provider && m.id) return `${m.provider}/${m.id}`;
  return String(m.id || '');
}

/**
 * Discover a sensible alternate-provider model from Pi's configured models
 * (never hardcoding LAN IPs, hostnames, or provider names).
 */
export function suggestReviewerModel(ctx, { requireDifferentProvider = false } = {}) {
  const activeSpec = getActiveModelSpec(ctx);
  const activeProvider = extractProvider(activeSpec);
  const candidates = [];

  try {
    const available = typeof ctx?.modelRegistry?.getAvailable === 'function'
      ? ctx.modelRegistry.getAvailable()
      : (typeof ctx?.modelRegistry?.getAll === 'function' ? ctx.modelRegistry.getAll() : []);
    for (const m of available || []) {
      if (m?.provider && m?.id) candidates.push(`${m.provider}/${m.id}`);
    }
  } catch {
    // Ignore registry errors.
  }

  if (candidates.length === 0 && Array.isArray(ctx?.scopedModels)) {
    for (const sm of ctx.scopedModels) {
      const m = sm?.model || sm;
      if (m?.provider && m?.id) candidates.push(`${m.provider}/${m.id}`);
    }
  }

  const unique = [...new Set(candidates)];
  const diffProvider = unique.find((spec) => {
    const p = extractProvider(spec);
    return p && activeProvider && p !== activeProvider;
  });
  if (requireDifferentProvider) return diffProvider || '';
  return diffProvider || unique.find((spec) => spec !== activeSpec) || '';
}

function getDefaultConfigPath() {
  const agentDir = String(process.env.PI_CODING_AGENT_DIR || '').trim() || path.join(os.homedir(), '.pi', 'agent');
  return path.join(agentDir, 'live-reviewer-config.json');
}

async function loadSavedPreferences(configPath) {
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const autoSend = (parsed.autoSend === 'critical_only' || parsed.autoSend === 'off')
      ? parsed.autoSend
      : undefined;
    return {
      defaultEnabled: typeof parsed.defaultEnabled === 'boolean' ? parsed.defaultEnabled : undefined,
      reviewerModel: typeof parsed.reviewerModel === 'string' ? parsed.reviewerModel.trim() : '',
      triggerMode: parsed.triggerMode === 'edit_debounced' ? 'edit_debounced' : 'turn_end',
      debounceSec: Number.isFinite(Number(parsed.debounceSec))
        ? Math.min(60, Math.max(2, Math.round(Number(parsed.debounceSec))))
        : DEFAULT_DEBOUNCE_SEC,
      toolMode: parsed.toolMode === 'read_only_tools' ? 'read_only_tools' : 'diff_only',
      autoSend,
      languageRules: normalizeLanguageRules(parsed.languageRules),
    };
  } catch {
    return {};
  }
}

async function savePreferences(configPath, prefs) {
  try {
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    const clean = {
      defaultEnabled: prefs.defaultEnabled !== false,
      reviewerModel: String(prefs.reviewerModel || '').trim(),
      triggerMode: prefs.triggerMode === 'edit_debounced' ? 'edit_debounced' : 'turn_end',
      debounceSec: Math.min(60, Math.max(2, Math.round(Number(prefs.debounceSec) || DEFAULT_DEBOUNCE_SEC))),
      toolMode: prefs.toolMode === 'read_only_tools' ? 'read_only_tools' : 'diff_only',
      autoSend: prefs.autoSend === 'off' ? 'off' : 'critical_only',
      languageRules: normalizeLanguageRules(prefs.languageRules),
    };
    await fs.writeFile(configPath, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  } catch {
    // Preference persistence is best-effort.
  }
}

async function loadProjectRules(rootDirs = []) {
  const seen = new Set();
  for (const dir of rootDirs) {
    const cleanDir = String(dir || '').trim();
    if (!cleanDir || seen.has(cleanDir)) continue;
    seen.add(cleanDir);
    try {
      const raw = await fs.readFile(path.join(cleanDir, PROJECT_RULES_REL_PATH), 'utf8');
      const trimmed = String(raw || '').trim();
      if (!trimmed) continue;
      if (Buffer.byteLength(trimmed, 'utf8') <= MAX_PROJECT_RULES_BYTES) return trimmed;
      return `${sliceUtf8Bytes(trimmed, MAX_PROJECT_RULES_BYTES)}\n... [project rules truncated at ${MAX_PROJECT_RULES_BYTES} bytes]`;
    } catch {
      // Optional file — silently ignore when absent.
    }
  }
  return '';
}

function defaultRunReviewerProcess({
  reviewerModel,
  prompt,
  cwd,
  toolMode = 'diff_only',
  signal,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  onChild = () => {},
}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const state = {
      text: '',
      error: '',
      ttftMs: null,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };

    const cliArgs = [
      '--mode', 'json',
      '-p',
      '--no-session',
      '--no-extensions',
      ...getModelExtensionArgs(reviewerModel),
      '--no-skills',
      '--no-mcp',
      '--no-prompt-templates',
      ...(toolMode === 'read_only_tools' ? ['--tools', 'read,grep,find,ls'] : ['--no-tools']),
      '--model', reviewerModel,
    ];

    let child;
    try {
      ({ child } = spawnPiChild({ args: cliArgs, cwd }));
    } catch (error) {
      reject(error);
      return;
    }

    onChild(child);

    let stdoutBuffer = '';
    let stderrText = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      onChild(null);
    };

    const settleResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      void killProcessTree(child).finally(() => {
        settleReject(Object.assign(new Error('Review aborted'), { aborted: true }));
      });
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
        settleReject(new Error(`Reviewer timed out after ${Math.round(timeoutMs / 1000)}s`));
      });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, nl);
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        applyPiJsonEvent(state, line, Date.now() - startedAt);
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrText.length < 2000) stderrText += chunk.toString('utf8');
    });

    child.on('error', (error) => {
      settleReject(error);
    });

    child.on('close', (code) => {
      if (stdoutBuffer.trim()) {
        applyPiJsonEvent(state, stdoutBuffer, Date.now() - startedAt);
      }
      const durationMs = Math.max(0, Date.now() - startedAt);
      const tokPerSec = state.outputTokens > 0 && durationMs > 0
        ? Number((state.outputTokens / (durationMs / 1000)).toFixed(1))
        : null;

      if (code === 0 && !state.error) {
        settleResolve({
          text: state.text,
          durationMs,
          ttftMs: state.ttftMs,
          inputTokens: state.inputTokens,
          outputTokens: state.outputTokens,
          totalTokens: state.totalTokens,
          tokPerSec,
        });
      } else {
        settleReject(new Error(state.error || stderrText.trim() || `pi reviewer exited with code ${code}`));
      }
    });

    try {
      child.stdin.on('error', () => {});
      child.stdin.end(prompt, 'utf8');
    } catch (error) {
      void killProcessTree(child);
      settleReject(error);
    }
  });
}

/**
 * Factory allowing dependency injection for unit testing without spawning real
 * processes or touching ~/.pi/agent.
 */
export function createLiveReviewerExtension({
  collectDiff = collectWorkspaceDiff,
  runReviewer = defaultRunReviewerProcess,
  configPath = getDefaultConfigPath(),
  autoSteerCooldownMs = DEFAULT_AUTO_STEER_COOLDOWN_MS,
  maxConsecutiveAutoSteers = DEFAULT_MAX_CONSECUTIVE_AUTO_STEERS,
  runTimeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  return function liveReviewerExtension(pi) {
    if (process.env[CHILD_RECURSION_ENV_KEY] === '1') return;
    let activeCtx = null;
    let releaseLiveness = () => {};
    let activeChild = null;
    let panelMounted = false;
    let cardSeq = 0;
    let activeCardId = null;
    let lastCardSignature = '';
    let debounceTimer = null;
    let turnHadMutation = false;
    let lastReviewedDiffHash = '';
    let reviewerModelAutoPicked = false;
    let userPausedThisSession = false;
    const touchedFiles = new Set();
    const dismissedFingerprints = new Set();

    const autoGuard = new AutoSteerGuard({
      cooldownMs: autoSteerCooldownMs,
      maxConsecutive: maxConsecutiveAutoSteers,
      now,
    });

    const state = {
      enabled: false,
      defaultEnabled: true,
      status: 'idle', // 'idle' | 'reviewing' | 'error'
      reviewerModel: '',
      activeModel: '',
      sameProviderWarning: false,
      triggerMode: 'turn_end', // 'turn_end' | 'edit_debounced'
      debounceSec: DEFAULT_DEBOUNCE_SEC,
      toolMode: 'diff_only', // 'diff_only' | 'read_only_tools'
      autoSend: 'critical_only', // 'critical_only' | 'off'
      languageRules: normalizeLanguageRules(),
      rulesSummary: formatEnabledLanguageSummary(normalizeLanguageRules(), { short: true }),
      hasProjectRules: false,
      lastMatchedLanguages: [],
      autoPausedByCap: false,
      autoConsecutiveCount: 0,
      maxConsecutiveAuto: maxConsecutiveAutoSteers,
      summary: '',
      lastError: '',
      lastReviewedAt: null,
      lastDurationMs: null,
      lastTtftMs: null,
      lastOutputTokens: 0,
      lastTokPerSec: null,
      diffFilesCount: 0,
      diffBytes: 0,
      diffTruncated: false,
      supersededCount: 0,
      reviewCount: 0,
      findings: [],
    };

    const updateDerivedModelFlags = (ctx) => {
      const targetCtx = ctx || activeCtx;
      state.activeModel = getActiveModelSpec(targetCtx);
      const revProv = extractProvider(state.reviewerModel);
      const actProv = extractProvider(state.activeModel);
      state.sameProviderWarning = Boolean(state.enabled && revProv && actProv && revProv === actProv);
      state.autoPausedByCap = autoGuard.pausedByCap;
      state.autoConsecutiveCount = autoGuard.consecutiveCount;
      state.rulesSummary = formatEnabledLanguageSummary(state.languageRules, { short: true });
    };

    const syncUi = async (ctx, { initial = false } = {}) => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;
      updateDerivedModelFlags(targetCtx);

      const pichamber = getPiChamber();
      const counts = countBySeverity(state.findings);

      // Always keep CLI status line up to date when enabled (or clear when disabled).
      try {
        targetCtx.ui?.setStatus?.(STATUS_KEY, state.enabled ? formatCliStatus(state) : undefined);
      } catch {
        // Non-fatal.
      }

      if (!pichamber) return;

      if (typeof pichamber.control === 'function') {
        const label = state.status === 'reviewing'
          ? 'Reviewing…'
          : (!state.enabled
            ? 'Live Review'
            : (counts.critical > 0
              ? `Live Review (${counts.critical} crit)`
              : (counts.warning > 0 ? `Live Review (${counts.warning} warn)` : 'Live Review: On')));

        const menuItems = [
          {
            id: 'toggle',
            label: state.enabled ? 'Pause Live Review' : 'Enable Live Review',
            description: state.enabled
              ? 'Stop automatic shadow reviews for this session'
              : (state.reviewerModel ? `Review diffs with ${state.reviewerModel}` : 'Choose a reviewer model and enable'),
            command: 'live-review-toggle',
          },
          state.status === 'reviewing'
            ? {
              id: 'cancel',
              label: 'Cancel active review',
              description: 'Abort the in-flight reviewer run',
              command: 'live-review-cancel',
            }
            : {
              id: 'review-now',
              label: 'Review now',
              description: state.reviewerModel
                ? 'Review the current working diff immediately'
                : 'Configure a reviewer model first',
              command: 'live-review-now',
              disabled: !state.reviewerModel,
            },
          {
            id: 'configure',
            label: 'Configure…',
            description: state.reviewerModel
              ? `Current: ${state.reviewerModel}`
              : 'Select reviewer model, trigger, and delivery mode',
            command: 'live-review-config',
          },
          {
            id: 'rules',
            label: 'Review rules…',
            description: `Languages: ${state.rulesSummary}`,
            command: 'live-review-rules',
          },
        ];

        if (counts.total > 0) {
          menuItems.push({ separator: true });
          if (counts.critical > 0) {
            menuItems.push({
              id: 'send-critical',
              label: `Send all Critical (${counts.critical})`,
              description: 'Inject critical findings into the coding session',
              command: 'live-review-send all-critical',
            });
          }
          menuItems.push({
            id: 'dismiss-all',
            label: `Dismiss all findings (${counts.total})`,
            description: 'Hide current findings for this diff',
            command: 'live-review-dismiss all',
          });
        }

        try {
          await pichamber.control(targetCtx, {
            id: CONTROL_ID,
            kind: 'menu',
            label,
            icon: 'eye',
            description: state.reviewerModel
              ? `Shadow reviewer: ${state.reviewerModel} (${state.enabled ? state.triggerMode : 'paused'})`
              : 'Configure and control async shadow code reviewer',
            items: menuItems,
          });
        } catch {
          // Ignore transient host rejections.
        }
      }

      if (typeof pichamber.panel === 'function') {
        let badge = 'Off';
        let attention = null;
        let count = null;
        if (state.status === 'reviewing') {
          badge = 'Reviewing';
        } else if (!state.enabled) {
          badge = 'Off';
        } else if (state.status === 'error') {
          badge = 'Error';
          attention = 'warning';
        } else if (counts.critical > 0) {
          badge = `${counts.critical} crit`;
          attention = 'error';
          count = counts.total;
        } else if (counts.warning > 0) {
          badge = `${counts.warning} warn`;
          attention = 'warning';
          count = counts.total;
        } else if (state.reviewCount > 0) {
          badge = 'Clean';
          count = counts.total > 0 ? counts.total : null;
        } else {
          badge = 'On';
        }

        const data = compactPanelData(state);
        const patch = {
          id: PANEL_ID,
          badge,
          count,
          attention,
        };
        if (initial || !panelMounted) {
          patch.title = 'Live Reviewer';
          patch.icon = 'eye';
          patch.body = { html: LIVE_REVIEWER_PANEL_HTML, data };
          panelMounted = true;
        } else {
          patch.body = { data };
        }
        try {
          await pichamber.panel(targetCtx, patch);
        } catch {
          panelMounted = false;
        }
      }

      if (typeof pichamber.card === 'function') {
        const activeCriticals = state.findings.filter((f) => !f.dismissed && f.severity === 'critical');
        const unsentCriticals = activeCriticals.filter((f) => !f.sent);

        if (activeCriticals.length > 0 && (activeCardId || unsentCriticals.length > 0)) {
          const targetCardId = activeCardId || `live-reviewer-critical-${Math.max(0, Math.floor(now())).toString(36)}-${cardSeq + 1}`;
          const cardPayload = {
            id: targetCardId,
            title: unsentCriticals.length > 0
              ? `Live Reviewer: ${activeCriticals.length} Critical finding${activeCriticals.length === 1 ? '' : 's'}`
              : `Live Reviewer: ${activeCriticals.length} Critical finding${activeCriticals.length === 1 ? '' : 's'} sent to coder`,
            component: 'list',
            props: {
              items: activeCriticals.slice(0, 6).map((f) => ({
                label: f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'Critical',
                value: f.sent ? `${f.title} (${f.autoSent ? 'Auto-sent' : 'Sent'})` : f.title,
                tone: f.sent ? 'success' : 'error',
              })),
            },
            actions: [
              { label: 'Open Live Reviewer', open: { panel: PANEL_ID }, icon: 'eye' },
              ...(unsentCriticals.length > 0
                ? [
                  {
                    label: `Send all Critical (${activeCriticals.length})`,
                    command: 'live-review-send',
                    args: 'all-critical',
                    variant: 'outline',
                  },
                  {
                    label: 'Dismiss Critical',
                    command: 'live-review-dismiss',
                    args: 'all-critical',
                    variant: 'ghost',
                  },
                ]
                : []),
            ],
          };
          const sig = JSON.stringify(cardPayload);
          if (sig !== lastCardSignature) {
            try {
              await pichamber.card(targetCtx, cardPayload);
              if (!activeCardId) {
                cardSeq += 1;
                activeCardId = targetCardId;
              }
              lastCardSignature = sig;
            } catch {
              // Ignore transient host rejections.
            }
          }
        } else if (activeCriticals.length === 0 && activeCardId) {
          const clearedPayload = {
            id: activeCardId,
            title: 'Live Reviewer: Critical findings cleared',
            component: 'kv',
            props: {
              rows: [
                {
                  label: 'Status',
                  value: state.summary || 'No active Critical findings remaining.',
                  tone: 'success',
                },
              ],
            },
            actions: [
              { label: 'Open Live Reviewer', open: { panel: PANEL_ID }, variant: 'outline', icon: 'eye' },
            ],
          };
          try {
            await pichamber.card(targetCtx, clearedPayload);
            activeCardId = null;
            lastCardSignature = '';
          } catch {
            // Ignore transient host rejections.
          }
        }
      }
    };

    const sendFindingsToCoder = (ctx, findingsToSend, { autoSent = false, diffHash = '' } = {}) => {
      const items = (findingsToSend || []).filter((f) => f && !f.dismissed);
      if (items.length === 0) return false;
      const content = formatFindingsForCoder(items, {
        reviewerModel: state.reviewerModel,
        autoSent,
      });
      if (!content) return false;

      const isIdle = typeof ctx?.isIdle === 'function' ? ctx.isIdle() : true;
      // Omit `deliverAs` when idle: Pi's sendCustomMessage queues `nextTurn`
      // without starting a run even when `triggerTurn: true`.
      const sendOptions = isIdle
        ? { triggerTurn: true }
        : { triggerTurn: true, deliverAs: autoSent ? 'steer' : 'followUp' };
      try {
        pi.sendMessage({
          customType: 'pi-live-reviewer',
          content,
          display: true,
          details: {
            findingIds: items.map((f) => f.id),
            fingerprints: items.map((f) => f.fingerprint),
            autoSent,
            diffHash,
            reviewerModel: state.reviewerModel,
          },
        }, sendOptions);
      } catch (error) {
        ctx?.ui?.notify?.(`Failed to send review feedback: ${error?.message || error}`, 'error');
        return false;
      }

      for (const f of items) {
        f.sent = true;
        if (autoSent) f.autoSent = true;
      }
      if (autoSent) {
        autoGuard.recordSent({ diffHash, findings: items });
      } else {
        autoGuard.markDismissedOrSent(items.map((f) => f.fingerprint));
      }
      return true;
    };

    const queue = new SingleFlightReviewQueue({
      executor: async (job, signal) => {
        const prompt = buildReviewPrompt({
          diffText: job.diff.diffText,
          branch: job.diff.branch,
          touchedFiles: job.touchedFiles,
          includedFiles: job.diff.includedFiles,
          languageRules: job.languageRules,
          projectRules: job.projectRules,
          triggerReason: job.reason,
          truncated: job.diff.truncated,
        });
        return runReviewer({
          reviewerModel: job.reviewerModel,
          prompt,
          cwd: job.cwd,
          toolMode: job.toolMode,
          signal,
          timeoutMs: runTimeoutMs,
          onChild: (child) => { activeChild = child; },
        });
      },
      onStart: (job) => {
        state.status = 'reviewing';
        state.lastError = '';
        state.diffFilesCount = job.diff.includedFiles.length;
        state.diffBytes = job.diff.byteLength;
        state.diffTruncated = job.diff.truncated;
        state.hasProjectRules = Boolean(job.projectRules);
        state.lastMatchedLanguages = job.matchedLanguages || [];
        void syncUi(activeCtx);
      },
      onSuperseded: () => {
        state.supersededCount += 1;
      },
      onComplete: (result, job) => {
        const parsed = parseReviewResponse(result.text);
        const mapped = parsed.findings.map((f) => ({
          ...f,
          dismissed: dismissedFingerprints.has(f.fingerprint),
          sent: autoGuard.sentFingerprints.has(f.fingerprint),
          autoSent: autoGuard.autoSentFingerprints.has(f.fingerprint),
        }));

        state.status = 'idle';
        state.lastError = '';
        state.summary = parsed.summary;
        state.findings = mapped;
        state.lastReviewedAt = now();
        state.lastDurationMs = result.durationMs;
        state.lastTtftMs = result.ttftMs;
        state.lastOutputTokens = result.outputTokens || 0;
        state.lastTokPerSec = result.tokPerSec;
        state.reviewCount += 1;
        lastReviewedDiffHash = job.diffHash;

        const targetCtx = activeCtx;
        const counts = countBySeverity(state.findings);

        // Auto-send Critical (default: critical_only, guarded against ping-pong).
        if (targetCtx && state.enabled && state.autoSend === 'critical_only') {
          const decision = autoGuard.evaluate({
            mode: state.autoSend,
            diffHash: job.diffHash,
            findings: state.findings,
          });
          if (decision.allow && decision.findings.length > 0) {
            sendFindingsToCoder(targetCtx, decision.findings, {
              autoSent: true,
              diffHash: job.diffHash,
            });
          }
        }

        // Plain Pi CLI notification when criticals appear and PiChamber panel is absent.
        if (targetCtx && !getPiChamber()?.panel && counts.critical > 0) {
          const lines = state.findings
            .filter((f) => !f.dismissed && f.severity === 'critical')
            .map((f) => `- ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}: ` : ''}${f.title}`);
          targetCtx.ui?.notify?.(
            `Live Reviewer found ${counts.critical} Critical issue(s):\n${lines.join('\n')}\nRun /live-review-send all-critical to forward to coder.`,
            'warning',
          );
        }

        void syncUi(targetCtx);
      },
      onError: (error) => {
        state.status = 'error';
        state.lastError = String(error?.message || error || 'Review failed');
        void syncUi(activeCtx);
      },
    });

    const clearDebounce = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    };

    const triggerReview = async (ctx, { reason = 'turn_end', force = false } = {}) => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return 'no_ctx';
      if (!force && !state.enabled) return 'disabled';
      if (!state.reviewerModel) {
        if (force) {
          targetCtx.ui?.notify?.('Configure a reviewer model first with /live-review.', 'warning');
        }
        return 'unconfigured';
      }

      const cwd = targetCtx.cwd || process.cwd();
      const diff = await collectDiff({
        cwd,
        touchedFiles: [...touchedFiles],
      });

      // Re-check liveness/enabled after async git diff in case the user paused or shut down.
      if (!activeCtx || (!force && !state.enabled)) {
        return 'cancelled_before_enqueue';
      }

      const onlySkippedFiles = Array.isArray(diff.includedFiles)
        && diff.includedFiles.length === 0
        && Array.isArray(diff.skippedFiles)
        && diff.skippedFiles.length > 0;

      if (!diff.diffText || !diff.diffHash || onlySkippedFiles) {
        if (force) {
          state.summary = onlySkippedFiles
            ? 'Only skipped/sensitive files changed — nothing sent to reviewer.'
            : 'Working tree is clean — nothing to review.';
          state.findings = [];
          state.diffFilesCount = 0;
          state.diffBytes = 0;
          state.diffTruncated = false;
          await syncUi(targetCtx);
          if (!getPiChamber()?.panel) {
            targetCtx.ui?.notify?.(`Live Reviewer: ${state.summary}`, 'info');
          }
        }
        return 'empty_diff';
      }

      if (!force && diff.diffHash === lastReviewedDiffHash) {
        return 'unchanged_diff';
      }

      const languageRules = normalizeLanguageRules(state.languageRules);
      const matchedLanguages = detectMatchingLanguagePacks({
        files: diff.includedFiles,
        diffText: diff.diffText,
        languageRules,
      }).map((p) => p.shortLabel);
      const projectRules = await loadProjectRules([diff.gitRoot, cwd]);
      if (!activeCtx || (!force && !state.enabled)) {
        return 'cancelled_before_enqueue';
      }

      return queue.enqueue({
        diffHash: diff.diffHash,
        diff,
        cwd,
        reason,
        force,
        reviewerModel: state.reviewerModel,
        toolMode: state.toolMode,
        languageRules,
        projectRules,
        matchedLanguages,
        touchedFiles: [...touchedFiles],
      });
    };

    const openConfigForm = async (ctx, { enableAfterSave = false } = {}) => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return false;
      const pichamber = getPiChamber();
      const suggested = state.reviewerModel || suggestReviewerModel(targetCtx);

      if (pichamber?.form) {
        const values = await pichamber.form(targetCtx, 'Live Reviewer Settings', [
          {
            id: 'enabled',
            label: 'Enable live review for this session',
            type: 'checkbox',
            initial: (enableAfterSave || state.enabled) ? 'true' : 'false',
          },
          {
            id: 'defaultEnabled',
            label: 'Auto-enable on new sessions',
            type: 'checkbox',
            initial: state.defaultEnabled ? 'true' : 'false',
          },
          {
            id: 'reviewerModel',
            label: 'Reviewer model ID (prefer separate GPU/provider)',
            type: 'text',
            required: true,
            placeholder: 'provider/model-id',
            initial: suggested,
          },
          {
            id: 'triggerMode',
            label: 'Review trigger',
            type: 'select',
            options: ['turn_end', 'edit_debounced'],
            initial: state.triggerMode,
          },
          {
            id: 'debounceSec',
            label: 'Edit/write debounce (seconds, for edit_debounced)',
            type: 'number',
            min: 2,
            max: 60,
            initial: String(state.debounceSec),
          },
          {
            id: 'toolMode',
            label: 'Reviewer inspection mode (always read-only)',
            type: 'select',
            options: ['diff_only', 'read_only_tools'],
            initial: state.toolMode,
          },
          {
            id: 'autoSend',
            label: 'Feedback delivery (critical_only = auto-send Criticals)',
            type: 'select',
            options: ['critical_only', 'off'],
            initial: state.autoSend,
          },
        ]);
        if (!values) return false;

        state.reviewerModel = String(values.reviewerModel || '').trim();
        state.defaultEnabled = values.defaultEnabled !== 'false';
        state.triggerMode = values.triggerMode === 'edit_debounced' ? 'edit_debounced' : 'turn_end';
        state.debounceSec = Math.min(60, Math.max(2, Math.round(Number(values.debounceSec) || DEFAULT_DEBOUNCE_SEC)));
        state.toolMode = values.toolMode === 'read_only_tools' ? 'read_only_tools' : 'diff_only';
        state.autoSend = values.autoSend === 'off' ? 'off' : 'critical_only';
        state.enabled = values.enabled === 'true' && Boolean(state.reviewerModel);
        reviewerModelAutoPicked = false;
        userPausedThisSession = !state.enabled;
      } else {
        const enteredModel = await targetCtx.ui?.input?.('Reviewer model ID (provider/model-id)', suggested);
        if (enteredModel === undefined) return false;
        const model = String(enteredModel || '').trim();
        if (!model) {
          targetCtx.ui?.notify?.('Reviewer model ID is required.', 'warning');
          return false;
        }
        const chosenTrigger = await targetCtx.ui?.select?.('Review trigger mode', ['turn_end', 'edit_debounced']);
        if (chosenTrigger) state.triggerMode = chosenTrigger === 'edit_debounced' ? 'edit_debounced' : 'turn_end';
        const chosenAuto = await targetCtx.ui?.select?.('Feedback delivery', ['critical_only', 'off']);
        if (chosenAuto) state.autoSend = chosenAuto === 'off' ? 'off' : 'critical_only';
        state.reviewerModel = model;
        state.enabled = enableAfterSave ? true : state.enabled;
        reviewerModelAutoPicked = false;
        userPausedThisSession = !state.enabled;
      }

      await savePreferences(configPath, state);
      if (!state.enabled) {
        clearDebounce();
        queue.cancelAll('disabled');
        state.status = 'idle';
      }
      await syncUi(targetCtx);
      if (!pichamber?.panel) {
        targetCtx.ui?.notify?.(
          `Live Reviewer configured: ${state.reviewerModel} (${state.triggerMode}, autoSend=${state.autoSend}, ${state.enabled ? 'ON' : 'OFF'}).`,
          'info',
        );
      }
      return true;
    };

    const openRulesForm = async (ctx, rawArgs = '') => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return false;

      const argText = String(rawArgs || '').trim();
      if (argText) {
        const parsed = parseLanguageRuleArgs(argText, state.languageRules);
        if (parsed.error) {
          targetCtx.ui?.notify?.(parsed.error, 'warning');
          return false;
        }
        state.languageRules = parsed.updated;
        await savePreferences(configPath, {
          ...state,
          reviewerModel: reviewerModelAutoPicked ? '' : state.reviewerModel,
        });
        await syncUi(targetCtx);
        if (!getPiChamber()?.panel) {
          targetCtx.ui?.notify?.(
            `Live Reviewer language rules: ${formatEnabledLanguageSummary(state.languageRules)}`,
            'info',
          );
        }
        return true;
      }

      const pichamber = getPiChamber();
      if (pichamber?.form) {
        const fields = LANGUAGE_RULE_PACKS.map((pack) => ({
          id: pack.id,
          label: pack.formLabel,
          type: 'checkbox',
          initial: state.languageRules[pack.id] ? 'true' : 'false',
        }));
        const values = await pichamber.form(targetCtx, 'Live Reviewer — Language Rules', fields);
        if (!values) return false;

        const next = {};
        for (const pack of LANGUAGE_RULE_PACKS) {
          next[pack.id] = values[pack.id] === 'true';
        }
        state.languageRules = normalizeLanguageRules(next);
      } else {
        const options = LANGUAGE_RULE_PACKS.map((pack) => `${pack.id}: ${state.languageRules[pack.id] ? 'ON -> turn OFF' : 'OFF -> turn ON'} (${pack.label})`);
        const picked = await targetCtx.ui?.select?.('Toggle a language best-practice checklist', options);
        if (!picked) return false;
        const langId = String(picked).split(':')[0].trim();
        if (!(langId in state.languageRules)) return false;
        state.languageRules = normalizeLanguageRules({
          ...state.languageRules,
          [langId]: !state.languageRules[langId],
        });
      }

      await savePreferences(configPath, {
        ...state,
        reviewerModel: reviewerModelAutoPicked ? '' : state.reviewerModel,
      });
      await syncUi(targetCtx);
      if (!pichamber?.panel) {
        targetCtx.ui?.notify?.(
          `Live Reviewer language rules: ${formatEnabledLanguageSummary(state.languageRules)}`,
          'info',
        );
      }
      return true;
    };

    const shutdownCleanly = () => {
      clearDebounce();
      const childToKill = activeChild;
      queue.cancelAll('session_shutdown');
      if (childToKill) {
        void killProcessTree(childToKill);
      }
      if (activeChild && activeChild !== childToKill) {
        void killProcessTree(activeChild);
      }
      activeChild = null;
      releaseLiveness();
      releaseLiveness = () => {};
      if (activeCtx) {
        try { activeCtx.ui?.setStatus?.(STATUS_KEY, undefined); } catch {}
      }
      activeCtx = null;
      panelMounted = false;
      cardSeq = 0;
      activeCardId = null;
      lastCardSignature = '';
    };

    const applyAutoPickIfNeeded = (ctx) => {
      if (!state.defaultEnabled || userPausedThisSession) return;
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;

      if (!state.reviewerModel) {
        const alt = suggestReviewerModel(targetCtx, { requireDifferentProvider: true });
        if (alt) {
          state.reviewerModel = alt;
          reviewerModelAutoPicked = true;
          state.enabled = true;
        }
        return;
      }

      if (reviewerModelAutoPicked) {
        const activeProv = extractProvider(getActiveModelSpec(targetCtx));
        const revProv = extractProvider(state.reviewerModel);
        if (activeProv && revProv && activeProv === revProv) {
          const alt = suggestReviewerModel(targetCtx, { requireDifferentProvider: true });
          if (alt) {
            state.reviewerModel = alt;
          }
        }
      }
    };

    // --- Pi lifecycle hooks (zero LLM tools, zero system prompt hooks) ---

    pi.on('session_start', async (_event, ctx) => {
      shutdownCleanly();
      activeCtx = ctx;
      touchedFiles.clear();
      dismissedFingerprints.clear();
      turnHadMutation = false;
      lastReviewedDiffHash = '';
      reviewerModelAutoPicked = false;
      userPausedThisSession = false;
      autoGuard.resetSession();

      state.enabled = false;
      state.status = 'idle';
      state.summary = '';
      state.lastError = '';
      state.findings = [];
      state.reviewCount = 0;
      state.supersededCount = 0;
      state.hasProjectRules = false;
      state.lastMatchedLanguages = [];

      const saved = await loadSavedPreferences(configPath);
      state.defaultEnabled = typeof saved.defaultEnabled === 'boolean' ? saved.defaultEnabled : true;
      state.triggerMode = saved.triggerMode || 'turn_end';
      state.debounceSec = saved.debounceSec || DEFAULT_DEBOUNCE_SEC;
      state.toolMode = saved.toolMode || 'diff_only';
      state.autoSend = saved.autoSend ?? 'critical_only';
      state.languageRules = normalizeLanguageRules(saved.languageRules);

      if (saved.reviewerModel) {
        state.reviewerModel = saved.reviewerModel;
        reviewerModelAutoPicked = false;
        state.enabled = state.defaultEnabled;
      } else {
        state.reviewerModel = '';
        state.enabled = false;
        applyAutoPickIfNeeded(ctx);
      }

      const registry = globalThis[Symbol.for('@agegr/pi-web/session-liveness/v1')];
      if (registry?.version === 1 && typeof registry.register === 'function') {
        releaseLiveness = registry.register({
          name: 'pi-live-reviewer',
          sessionId: ctx?.sessionManager?.getSessionId?.() || 'unknown',
          sessionFile: ctx?.sessionManager?.getSessionFile?.(),
          isActive: () => queue.isRunning,
        });
      }

      await syncUi(ctx, { initial: true });
    });

    pi.on('session_shutdown', () => {
      shutdownCleanly();
    });

    pi.on('model_select', (_event, ctx) => {
      activeCtx = ctx || activeCtx;
      applyAutoPickIfNeeded(activeCtx);
      void syncUi(activeCtx);
    });

    pi.on('input', (event) => {
      if (event && event.source !== 'extension') {
        autoGuard.noteHumanInput();
        if (state.autoPausedByCap) {
          state.autoPausedByCap = false;
          void syncUi(activeCtx);
        }
      }
    });

    pi.on('tool_result', (event, ctx) => {
      activeCtx = ctx || activeCtx;
      if (!event || event.isError) return;
      const toolName = String(event.toolName || '').toLowerCase();
      if (!MUTATING_TOOLS.has(toolName)) return;

      turnHadMutation = true;
      const inputPath = event.input?.path || event.input?.file_path || event.input?.filePath;
      if (typeof inputPath === 'string' && inputPath.trim()) {
        const rel = normalizeRepoPath(inputPath, ctx?.cwd || process.cwd());
        if (rel) touchedFiles.add(rel);
      }

      if (state.enabled && state.triggerMode === 'edit_debounced' && FILE_EDIT_TOOLS.has(toolName)) {
        clearDebounce();
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void triggerReview(activeCtx, { reason: 'edit_debounced' });
        }, state.debounceSec * 1000);
        if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
      }
    });

    pi.on('turn_end', (_event, ctx) => {
      activeCtx = ctx || activeCtx;
      const shouldCheck = turnHadMutation;
      turnHadMutation = false;
      if (!state.enabled) return;
      if (state.triggerMode === 'turn_end' && shouldCheck) {
        void triggerReview(activeCtx, { reason: 'turn_end' });
      } else if (state.triggerMode === 'edit_debounced' && debounceTimer) {
        clearDebounce();
        void triggerReview(activeCtx, { reason: 'edit_debounced' });
      }
    });

    // --- Slash commands (for CLI and PiChamber panel/control buttons) ---

    pi.registerCommand('live-review', {
      description: 'Configure or control async shadow reviewer (/live-review [on|off|now|rules|status|clear])',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const raw = String(args || '').trim();
        const spaceIdx = raw.indexOf(' ');
        const sub = (spaceIdx >= 0 ? raw.slice(0, spaceIdx) : raw).toLowerCase();
        const rest = spaceIdx >= 0 ? raw.slice(spaceIdx + 1).trim() : '';
        if (sub === 'rules') {
          await openRulesForm(activeCtx, rest);
          return;
        }
        if (sub === 'on') {
          if (!state.reviewerModel) {
            await openConfigForm(activeCtx, { enableAfterSave: true });
            return;
          }
          state.enabled = true;
          userPausedThisSession = false;
          await syncUi(activeCtx);
          if (!getPiChamber()?.panel) activeCtx.ui?.notify?.(`Live Reviewer enabled (${state.reviewerModel}).`, 'info');
          return;
        }
        if (sub === 'off') {
          state.enabled = false;
          userPausedThisSession = true;
          clearDebounce();
          queue.cancelAll('disabled');
          state.status = 'idle';
          await syncUi(activeCtx);
          if (!getPiChamber()?.panel) activeCtx.ui?.notify?.('Live Reviewer disabled.', 'info');
          return;
        }
        if (sub === 'now') {
          await triggerReview(activeCtx, { reason: 'manual', force: true });
          return;
        }
        if (sub === 'clear') {
          state.findings = [];
          state.summary = '';
          state.lastError = '';
          await syncUi(activeCtx);
          return;
        }
        if (sub === 'status') {
          const counts = countBySeverity(state.findings);
          const lines = [
            formatCliStatus(state),
            `Reviewer: ${state.reviewerModel || '(not set)'} | Trigger: ${state.triggerMode} | Auto-send: ${state.autoSend} | Rules: ${formatEnabledLanguageSummary(state.languageRules, { short: true })}`,
            state.summary ? `Summary: ${state.summary}` : '',
            counts.total > 0
              ? state.findings.filter((f) => !f.dismissed).map((f) => `- [${f.severity.toUpperCase()}] (${f.id}) ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} — ` : ''}${f.title}`).join('\n')
              : '',
          ].filter(Boolean);
          activeCtx.ui?.notify?.(lines.join('\n'), 'info');
          return;
        }
        await openConfigForm(activeCtx);
      },
    });

    pi.registerCommand('live-review-toggle', {
      description: 'Toggle live shadow code reviewer on/off for this session',
      handler: async (_args, ctx) => {
        activeCtx = ctx || activeCtx;
        if (!state.enabled) {
          if (!state.reviewerModel) {
            await openConfigForm(activeCtx, { enableAfterSave: true });
            return;
          }
          state.enabled = true;
          userPausedThisSession = false;
          await syncUi(activeCtx);
        } else {
          state.enabled = false;
          userPausedThisSession = true;
          clearDebounce();
          queue.cancelAll('disabled');
          state.status = 'idle';
          await syncUi(activeCtx);
        }
        if (!getPiChamber()?.panel) {
          activeCtx.ui?.notify?.(formatCliStatus(state), 'info');
        }
      },
    });

    pi.registerCommand('live-review-config', {
      description: 'Open Live Reviewer configuration dialog',
      handler: async (_args, ctx) => {
        activeCtx = ctx || activeCtx;
        await openConfigForm(activeCtx);
      },
    });

    pi.registerCommand('live-review-rules', {
      description: 'Enable or disable per-language best-practice checklists (/live-review-rules [csharp=on|off ...])',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        await openRulesForm(activeCtx, args);
      },
    });

    pi.registerCommand('live-review-now', {
      description: 'Run an immediate shadow review of the current working diff',
      handler: async (_args, ctx) => {
        activeCtx = ctx || activeCtx;
        await triggerReview(activeCtx, { reason: 'manual', force: true });
      },
    });

    pi.registerCommand('live-review-cancel', {
      description: 'Cancel an in-flight shadow review',
      handler: async (_args, ctx) => {
        activeCtx = ctx || activeCtx;
        clearDebounce();
        queue.cancelAll('cancelled');
        state.status = 'idle';
        await syncUi(activeCtx);
      },
    });

    pi.registerCommand('live-review-send', {
      description: 'Inject a reviewer finding (or all-critical) into the coding session',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const target = String(args || '').trim();
        let selected = [];
        if (target === 'all-critical') {
          selected = state.findings.filter((f) => !f.dismissed && f.severity === 'critical');
        } else if (target === 'all') {
          selected = state.findings.filter((f) => !f.dismissed);
        } else if (target) {
          selected = state.findings.filter((f) => !f.dismissed && f.id === target);
        }

        if (selected.length === 0) {
          activeCtx.ui?.notify?.('No matching active reviewer finding to send.', 'warning');
          return;
        }
        const ok = sendFindingsToCoder(activeCtx, selected, {
          autoSent: false,
          diffHash: lastReviewedDiffHash,
        });
        if (ok) {
          await syncUi(activeCtx);
        }
      },
    });

    pi.registerCommand('live-review-dismiss', {
      description: 'Dismiss a reviewer finding (or all / all-critical)',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const target = String(args || '').trim();
        if (target === 'all') {
          for (const f of state.findings) {
            f.dismissed = true;
            if (f.fingerprint) dismissedFingerprints.add(f.fingerprint);
          }
        } else if (target === 'all-critical') {
          for (const f of state.findings) {
            if (f.severity === 'critical') {
              f.dismissed = true;
              if (f.fingerprint) dismissedFingerprints.add(f.fingerprint);
            }
          }
        } else if (target) {
          for (const f of state.findings) {
            if (f.id === target) {
              f.dismissed = true;
              if (f.fingerprint) dismissedFingerprints.add(f.fingerprint);
            }
          }
        }
        await syncUi(activeCtx);
      },
    });
  };
}

export default createLiveReviewerExtension();
