/**
 * pi-live-reviewer — Async over-the-shoulder shadow + Pre-PR code reviewer for
 * PiChamber and plain Pi CLI.
 *
 * - Zero default prompt token overhead: no LLM tools registered, no system-prompt hooks.
 * - Supports `working`, `staged`, and `branch` (Pre-PR vs base) review scopes,
 *   model dropdowns with separate-provider priority, and `--thinking` control.
 * - Clickable Critical chat cards (`blocks: [{ component: 'items' }]`) open the
 *   Live Reviewer panel directly at the finding's detail view with diff hunks,
 *   delta status (`New` / `Still open` / `Resolved`), Draft-in-composer, and
 *   Suppress-in-repo-rules actions.
 * - Streams live `read_only_tools` inspection telemetry, registers a native
 *   `pi-live-reviewer` message renderer, reports child token usage to Pi's
 *   session ledger, and broadcasts reviewer config over `pi.events`.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import {
  VALID_REVIEW_SCOPES,
  collectWorkspaceDiff,
  computePerFileDiffHashes,
  extractDiffHunk,
  hashText,
  narrowDiffToChangedFiles,
  normalizeRepoPath,
  normalizeReviewScope,
  sliceUtf8Bytes,
} from './lib/diff.ts';
import type { CappedDiffResult, CollectWorkspaceDiffOptions, ReviewScope } from './lib/diff.ts';
import {
  LANGUAGE_RULE_PACKS,
  detectMatchingLanguagePacks,
  formatEnabledLanguageSummary,
  normalizeLanguageRules,
  parseLanguageRuleArgs,
} from './lib/languages.ts';
import type { LanguagePackId, LanguageRulesMap } from './lib/languages.ts';
import {
  appendReviewLedgerEntry,
  buildLedgerRecord,
  formatLedgerStatsMarkdown,
  getDefaultMetricsPath,
  readReviewLedgerSummary,
} from './lib/metrics.ts';
import { LIVE_REVIEWER_PANEL_HTML, compactPanelData } from './lib/panel-html.ts';
import {
  AutoSteerGuard,
  DEFAULT_AUTO_STEER_COOLDOWN_MS,
  DEFAULT_MAX_CONSECUTIVE_AUTO_STEERS,
  SingleFlightReviewQueue,
} from './lib/queue.ts';
import type { AutoSendMode, EnqueueOutcome } from './lib/queue.ts';
import {
  applyPiJsonEvent,
  buildReviewPrompt,
  countBySeverity,
  createLiveReviewerMessageRenderer,
  formatCliStatus,
  formatFindingsForCoder,
  parseReviewResponse,
} from './lib/reviewer.ts';
import type { FindingSeverity, ReviewFinding, ToolExecutionStep } from './lib/reviewer.ts';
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

export const PANEL_ID = 'live-reviewer';
export const CONTROL_ID = 'live-review';
export const STATUS_KEY = 'live-reviewer';
export const DEFAULT_RUN_TIMEOUT_MS = 120_000;
export const DEFAULT_DEBOUNCE_SEC = 6;
export const MAX_PROJECT_RULES_BYTES = 4 * 1024;
export const PROJECT_RULES_REL_PATH = path.join('.pi', 'live-reviewer-rules.md');
const AUTO_MODEL_OPTION = 'Auto (separate provider / family)';
const CUSTOM_MODEL_OPTION = 'Custom (enter below)';
const SEPARATE_PROVIDER_SUFFIX = ' (separate provider)';
const LIVENESS_REGISTRY_SYMBOL = Symbol.for('@agegr/pi-web/session-liveness/v1');

const MUTATING_TOOLS = new Set(['edit', 'write', 'bash', 'powershell']);
const FILE_EDIT_TOOLS = new Set(['edit', 'write']);
const MODEL_PREFIX_NOISE = new Set(['swift', 'fast', 'local', 'chat', 'code', 'auto', 'open', 'the', 'hf']);

export type TriggerMode = 'turn_end' | 'edit_debounced';
export type ToolMode = 'diff_only' | 'read_only_tools';
export type ReviewerStatus = 'idle' | 'reviewing' | 'error';

export interface LiveReviewerFinding extends ReviewFinding {
  hunk: string;
  delta: 'new' | 'persisting';
  dismissed: boolean;
  sent: boolean;
  autoSent: boolean;
}

export interface ResolvedFindingSummary {
  severity: FindingSeverity;
  file: string;
  line: number | null;
  title: string;
}

export interface ReviewerProgressUpdate {
  currentTool: string;
  toolCallCount: number;
  steps: ToolExecutionStep[];
}

export interface RunReviewerProcessOptions {
  reviewerModel: string;
  thinkingLevel?: ThinkingLevel;
  prompt: string;
  cwd?: string;
  toolMode?: ToolMode;
  signal?: AbortSignal;
  timeoutMs?: number;
  onChild?: (child: ChildProcess | null) => void;
  onProgress?: (progress: ReviewerProgressUpdate) => void;
}

export interface RunReviewerProcessResult {
  text: string;
  durationMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokPerSec: number | null;
  steps?: ToolExecutionStep[];
}

export interface CollectedDiff extends CappedDiffResult {
  isGitRepo: boolean;
  branch: string;
  baseRef?: string;
  scope?: ReviewScope;
  gitRoot?: string;
}

export interface LiveReviewerExtensionOptions {
  collectDiff?: (opts?: CollectWorkspaceDiffOptions) => Promise<CollectedDiff>;
  runReviewer?: (opts: RunReviewerProcessOptions) => Promise<RunReviewerProcessResult>;
  configPath?: string;
  metricsPath?: string;
  autoSteerCooldownMs?: number;
  maxConsecutiveAutoSteers?: number;
  runTimeoutMs?: number;
  panelThrottleMs?: number;
  now?: () => number;
}

export interface ModelSelectOptionsResult {
  options: string[];
  initialOption: string;
  customInitial: string;
}

interface SavedPreferences {
  defaultEnabled?: boolean;
  reviewerModel?: string;
  thinkingLevel?: ThinkingLevel;
  scope?: ReviewScope;
  triggerMode?: TriggerMode;
  debounceSec?: number;
  toolMode?: ToolMode;
  autoSend?: AutoSendMode;
  languageRules?: LanguageRulesMap;
}

interface ReviewJob {
  diffHash: string;
  diff: CollectedDiff;
  promptDiffText: string;
  promptFiles: string[];
  unchangedFiles: string[];
  narrowed: boolean;
  nextFileHashes: Map<string, string>;
  configSig: string;
  scope: ReviewScope;
  cwd: string;
  reason: string;
  force: boolean;
  reviewerModel: string;
  thinkingLevel: ThinkingLevel;
  toolMode: ToolMode;
  languageRules: LanguageRulesMap;
  projectRules: string;
  matchedLanguages: string[];
  touchedFiles: string[];
}

interface LiveReviewerState {
  enabled: boolean;
  defaultEnabled: boolean;
  status: ReviewerStatus;
  reviewerModel: string;
  thinkingLevel: ThinkingLevel;
  scope: ReviewScope;
  lastBaseRef: string;
  activeModel: string;
  sameProviderWarning: boolean;
  triggerMode: TriggerMode;
  debounceSec: number;
  toolMode: ToolMode;
  autoSend: AutoSendMode;
  languageRules: LanguageRulesMap;
  rulesSummary: string;
  hasProjectRules: boolean;
  lastMatchedLanguages: string[];
  autoPausedByCap: boolean;
  autoConsecutiveCount: number;
  maxConsecutiveAuto: number;
  summary: string;
  lastError: string;
  lastReviewedAt: number | null;
  lastDurationMs: number | null;
  lastTtftMs: number | null;
  lastOutputTokens: number;
  lastTokPerSec: number | null;
  diffFilesCount: number;
  diffBytes: number;
  diffTruncated: boolean;
  supersededCount: number;
  reviewCount: number;
  currentTool: string;
  liveSteps: ToolExecutionStep[];
  resolvedSinceLastReview: ResolvedFindingSummary[];
  findings: LiveReviewerFinding[];
}

type TriggerReviewOutcome =
  | EnqueueOutcome
  | 'no_ctx'
  | 'disabled'
  | 'unconfigured'
  | 'cancelled_before_enqueue'
  | 'empty_diff'
  | 'unchanged_diff';

function getErrorMessage(error: unknown, fallback = 'Unknown error'): string {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string' && msg) return msg;
  }
  const text = String(error ?? '');
  return text || fallback;
}

function getPiChamber(): PiChamberAPI | null {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

export function extractProvider(modelSpec: unknown): string {
  const s = String(modelSpec || '').trim();
  const idx = s.indexOf('/');
  return idx > 0 ? s.slice(0, idx).toLowerCase() : '';
}

/**
 * Extract a normalized model family key (e.g. `gpu-a/qwen-coder-32b` -> `qwen`,
 * `gpu-b/llama-3.3-70b` -> `llama`) so reviewer auto-selection can prefer
 * cross-family diversity across model rotations.
 */
export function extractModelFamily(modelSpec: unknown): string {
  const s = String(modelSpec || '').trim().toLowerCase();
  const idx = s.indexOf('/');
  const modelPart = idx > 0 ? s.slice(idx + 1) : s;
  const tokens = modelPart.split(/[^a-z]+/).filter(Boolean);
  for (const tok of tokens) {
    if (MODEL_PREFIX_NOISE.has(tok) || tok.length < 2) continue;
    return tok;
  }
  return tokens[0] || '';
}

function getActiveModelSpec(ctx: PiContext | null | undefined): string {
  const m = ctx?.model;
  if (!m) return '';
  if (m.provider && m.id) return `${m.provider}/${m.id}`;
  return String(m.id || '');
}

function collectAvailableModelSpecs(ctx: PiContext | null | undefined): string[] {
  const candidates: string[] = [];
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
  return [...new Set(candidates)];
}

export function buildModelSelectOptions(
  ctx: PiContext | null | undefined,
  currentModel = '',
): ModelSelectOptionsResult {
  const activeSpec = getActiveModelSpec(ctx);
  const activeProvider = extractProvider(activeSpec);
  const unique = collectAvailableModelSpecs(ctx);
  if (unique.length === 0) return { options: [], initialOption: '', customInitial: currentModel };

  const separate: string[] = [];
  const same: string[] = [];
  for (const spec of unique) {
    const p = extractProvider(spec);
    if (p && activeProvider && p !== activeProvider) {
      separate.push(`${spec}${SEPARATE_PROVIDER_SUFFIX}`);
    } else {
      same.push(spec);
    }
  }
  const options = [...separate, ...same, AUTO_MODEL_OPTION, CUSTOM_MODEL_OPTION];
  if (currentModel === 'auto') {
    return { options, initialOption: AUTO_MODEL_OPTION, customInitial: '' };
  }
  const matchedOption = currentModel
    ? options.find((opt) => stripModelOptionLabel(opt) === currentModel)
    : '';
  if (matchedOption) {
    return { options, initialOption: matchedOption, customInitial: '' };
  }
  if (currentModel) {
    return { options, initialOption: CUSTOM_MODEL_OPTION, customInitial: currentModel };
  }
  return { options, initialOption: options[0] || CUSTOM_MODEL_OPTION, customInitial: '' };
}

export function stripModelOptionLabel(option: unknown): string {
  const clean = String(option || '').trim();
  if (clean === AUTO_MODEL_OPTION) return 'auto';
  if (clean === CUSTOM_MODEL_OPTION) return '';
  if (clean.endsWith(SEPARATE_PROVIDER_SUFFIX)) {
    return clean.slice(0, -SEPARATE_PROVIDER_SUFFIX.length).trim();
  }
  return clean;
}

/**
 * Discover a sensible alternate-provider model from Pi's configured models
 * (never hardcoding LAN IPs, hostnames, or provider names).
 * Prioritizes separate provider + different model family for cross-family
 * defect diversity and zero VRAM contention.
 */
export function suggestReviewerModel(
  ctx: PiContext | null | undefined,
  { requireDifferentProvider = false }: { requireDifferentProvider?: boolean } = {},
): string {
  const activeSpec = getActiveModelSpec(ctx);
  const activeProvider = extractProvider(activeSpec);
  const activeFamily = extractModelFamily(activeSpec);
  const unique = collectAvailableModelSpecs(ctx);

  const diffProvider = unique.filter((spec) => {
    const p = extractProvider(spec);
    return Boolean(p && activeProvider && p !== activeProvider);
  });
  const diffProviderAndFamily = diffProvider.find((spec) => {
    const fam = extractModelFamily(spec);
    return Boolean(fam && activeFamily && fam !== activeFamily);
  });
  if (diffProviderAndFamily) return diffProviderAndFamily;
  if (diffProvider.length > 0) return diffProvider[0];
  if (requireDifferentProvider) return '';

  const diffModelDiffFamily = unique.find((spec) => {
    const fam = extractModelFamily(spec);
    return Boolean(spec !== activeSpec && fam && activeFamily && fam !== activeFamily);
  });
  return diffModelDiffFamily || unique.find((spec) => spec !== activeSpec) || '';
}

function getDefaultConfigPath(): string {
  const agentDir = String(process.env.PI_CODING_AGENT_DIR || '').trim() || path.join(os.homedir(), '.pi', 'agent');
  return path.join(agentDir, 'live-reviewer-config.json');
}

async function loadSavedPreferences(configPath: string): Promise<SavedPreferences> {
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return {};
    const autoSend: AutoSendMode | undefined = (
      parsed.autoSend === 'critical_only'
      || parsed.autoSend === 'critical_and_warning'
      || parsed.autoSend === 'off'
    )
      ? parsed.autoSend
      : undefined;
    return {
      defaultEnabled: typeof parsed.defaultEnabled === 'boolean' ? parsed.defaultEnabled : undefined,
      reviewerModel: typeof parsed.reviewerModel === 'string' ? parsed.reviewerModel.trim() : '',
      thinkingLevel: normalizeThinkingLevel(parsed.thinkingLevel),
      scope: normalizeReviewScope(parsed.scope),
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

async function savePreferences(configPath: string, prefs: SavedPreferences): Promise<void> {
  try {
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    const clean = {
      defaultEnabled: prefs.defaultEnabled !== false,
      reviewerModel: String(prefs.reviewerModel || '').trim(),
      thinkingLevel: normalizeThinkingLevel(prefs.thinkingLevel),
      scope: normalizeReviewScope(prefs.scope),
      triggerMode: prefs.triggerMode === 'edit_debounced' ? 'edit_debounced' : 'turn_end',
      debounceSec: Math.min(60, Math.max(2, Math.round(Number(prefs.debounceSec) || DEFAULT_DEBOUNCE_SEC))),
      toolMode: prefs.toolMode === 'read_only_tools' ? 'read_only_tools' : 'diff_only',
      autoSend: (prefs.autoSend === 'off' || prefs.autoSend === 'critical_and_warning') ? prefs.autoSend : 'critical_only',
      languageRules: normalizeLanguageRules(prefs.languageRules),
    };
    await fs.writeFile(configPath, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  } catch {
    // Preference persistence is best-effort.
  }
}

async function loadProjectRules(rootDirs: readonly (string | undefined)[] = []): Promise<string> {
  const seen = new Set<string>();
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
  thinkingLevel = 'default',
  prompt,
  cwd,
  toolMode = 'diff_only',
  signal,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  onChild = () => {},
  onProgress = () => {},
}: RunReviewerProcessOptions): Promise<RunReviewerProcessResult> {
  return new Promise<RunReviewerProcessResult>((resolve, reject) => {
    const startedAt = Date.now();
    const state: {
      text: string;
      error: string;
      ttftMs: number | null;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      toolCallCount: number;
      currentTool: string;
      steps: ToolExecutionStep[];
    } = {
      text: '',
      error: '',
      ttftMs: null,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      toolCallCount: 0,
      currentTool: '',
      steps: [],
    };

    const cliArgs = [
      '--mode', 'json',
      '-p',
      '--no-session',
      '--no-extensions',
      ...getModelExtensionArgs(reviewerModel),
      ...getThinkingArgs(thinkingLevel),
      '--no-skills',
      '--no-mcp',
      '--no-prompt-templates',
      ...(toolMode === 'read_only_tools' ? ['--tools', 'read,grep,find,ls'] : ['--no-tools']),
      '--model', reviewerModel,
    ];

    let child: ChildProcess;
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

    const cleanup = (): void => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      onChild(null);
    };

    const settleResolve = (val: RunReviewerProcessResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const settleReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = (): void => {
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

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      let nl: number;
      let sawToolUpdate = false;
      while ((nl = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, nl);
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        const prevCount = state.toolCallCount;
        const prevTool = state.currentTool;
        const prevSteps = state.steps.length;
        applyPiJsonEvent(state, line, Date.now() - startedAt);
        if (state.toolCallCount !== prevCount || state.currentTool !== prevTool || state.steps.length !== prevSteps) {
          sawToolUpdate = true;
        }
      }
      if (sawToolUpdate) {
        onProgress({
          currentTool: state.currentTool,
          toolCallCount: state.toolCallCount,
          steps: state.steps.map((s) => ({ ...s })),
        });
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 2000) stderrText += chunk.toString('utf8');
    });

    child.on('error', (error: Error) => {
      settleReject(error);
    });

    child.on('close', (code: number | null) => {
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
          steps: state.steps,
        });
      } else {
        settleReject(new Error(state.error || stderrText.trim() || `pi reviewer exited with code ${code}`));
      }
    });

    try {
      child.stdin?.on('error', () => {});
      child.stdin?.end(prompt, 'utf8');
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
  metricsPath = undefined,
  autoSteerCooldownMs = DEFAULT_AUTO_STEER_COOLDOWN_MS,
  maxConsecutiveAutoSteers = DEFAULT_MAX_CONSECUTIVE_AUTO_STEERS,
  runTimeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  panelThrottleMs = 200,
  now = () => Date.now(),
}: LiveReviewerExtensionOptions = {}): (pi: PiExtensionAPI) => void {
  const defaultCfgPath = getDefaultConfigPath();
  const effectiveMetricsPath = metricsPath !== undefined
    ? metricsPath
    : (configPath === defaultCfgPath ? getDefaultMetricsPath() : '');
  return function liveReviewerExtension(pi: PiExtensionAPI): void {
    if (process.env[CHILD_RECURSION_ENV_KEY] === '1') return;

    if (typeof pi?.registerMessageRenderer === 'function') {
      try {
        pi.registerMessageRenderer('pi-live-reviewer', createLiveReviewerMessageRenderer());
      } catch {
        // Non-fatal in headless environments.
      }
    }

    let activeCtx: PiContext | null = null;
    let releaseLiveness: () => void = () => {};
    let activeChild: ChildProcess | null = null;
    let panelMounted = false;
    let cardSeq = 0;
    let activeCardId: string | null = null;
    let lastCardSignature = '';
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let progressSyncTimer: ReturnType<typeof setTimeout> | null = null;
    let turnHadMutation = false;
    let lastReviewedDiffHash = '';
    let lastReviewedFileHashes = new Map<string, string>();
    let lastReviewedScope = '';
    let lastReviewedBranch = '';
    let lastReviewedGitRoot = '';
    let lastReviewedConfigSig = '';
    let lastGitRoot = '';
    let reviewerModelAutoPicked = false;
    let userPausedThisSession = false;
    let previousFindingsByFp = new Map<string, LiveReviewerFinding>();
    const touchedFiles = new Set<string>();
    const dismissedFingerprints = new Set<string>();

    const autoGuard = new AutoSteerGuard({
      cooldownMs: autoSteerCooldownMs,
      maxConsecutive: maxConsecutiveAutoSteers,
      now,
    });

    const state: LiveReviewerState = {
      enabled: false,
      defaultEnabled: true,
      status: 'idle',
      reviewerModel: '',
      thinkingLevel: 'default',
      scope: 'working',
      lastBaseRef: '',
      activeModel: '',
      sameProviderWarning: false,
      triggerMode: 'turn_end',
      debounceSec: DEFAULT_DEBOUNCE_SEC,
      toolMode: 'diff_only',
      autoSend: 'critical_only',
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
      currentTool: '',
      liveSteps: [],
      resolvedSinceLastReview: [],
      findings: [],
    };

    const broadcastReviewerModel = (): void => {
      try {
        pi?.events?.emit?.('pi-live-reviewer:model', {
          reviewerModel: state.reviewerModel,
          thinkingLevel: state.thinkingLevel,
        });
      } catch {}
    };

    try {
      pi?.events?.on?.('pi-live-reviewer:query-model', (payload: PiLiveReviewerQueryModelEvent) => {
        if (payload && typeof payload.respond === 'function') {
          payload.respond({
            reviewerModel: state.reviewerModel,
            thinkingLevel: state.thinkingLevel,
          });
        }
      });
    } catch {}

    const clearProgressSyncTimer = (): void => {
      if (progressSyncTimer) {
        clearTimeout(progressSyncTimer);
        progressSyncTimer = null;
      }
    };

    const updateDerivedModelFlags = (ctx: PiContext | null | undefined): void => {
      const targetCtx = ctx || activeCtx;
      state.activeModel = getActiveModelSpec(targetCtx);
      const revProv = extractProvider(state.reviewerModel);
      const actProv = extractProvider(state.activeModel);
      state.sameProviderWarning = Boolean(state.enabled && revProv && actProv && revProv === actProv);
      state.autoPausedByCap = autoGuard.pausedByCap;
      state.autoConsecutiveCount = autoGuard.consecutiveCount;
      state.rulesSummary = formatEnabledLanguageSummary(state.languageRules, { short: true });
    };

    const syncUi = async (ctx: PiContext | null | undefined, { initial = false }: { initial?: boolean } = {}): Promise<void> => {
      clearProgressSyncTimer();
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

        const menuItems: PiChamberControlMenuItem[] = [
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
                ? `Review current ${state.scope} diff immediately`
                : 'Configure a reviewer model first',
              command: 'live-review-now',
              disabled: !state.reviewerModel,
            },
          {
            id: 'review-branch',
            label: 'Review branch (Pre-PR)',
            description: state.reviewerModel
              ? 'Run full adversarial diff review against base branch'
              : 'Configure a reviewer model first',
            command: 'live-review-branch',
            disabled: !state.reviewerModel || state.status === 'reviewing',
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
              ? `Shadow reviewer: ${state.reviewerModel} (${state.enabled ? `${state.scope}/${state.triggerMode}` : 'paused'})`
              : 'Configure and control async shadow code reviewer',
            items: menuItems,
          });
        } catch {
          // Ignore transient host rejections.
        }
      }

      if (typeof pichamber.panel === 'function') {
        let badge = 'Off';
        let attention: 'warning' | 'error' | null = null;
        let count: number | null = null;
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
        const patch: PiChamberPanelPatch = {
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
          const cardPayload: PiChamberCardConfig = {
            id: targetCardId,
            title: unsentCriticals.length > 0
              ? `Live Reviewer: ${activeCriticals.length} Critical finding${activeCriticals.length === 1 ? '' : 's'}`
              : `Live Reviewer: ${activeCriticals.length} Critical finding${activeCriticals.length === 1 ? '' : 's'} sent to coder`,
            blocks: [
              {
                component: 'items',
                props: {
                  layout: 'list',
                  items: activeCriticals.slice(0, 6).map((f) => ({
                    id: String(f.id || 'finding').slice(0, 64),
                    title: String(f.title || 'Critical finding').slice(0, 80),
                    description: String(f.detail || f.fix || '').slice(0, 200),
                    meta: String(f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'Critical').slice(0, 40),
                    status: f.sent
                      ? { label: f.autoSent ? 'Auto-sent' : 'Sent', tone: 'success', state: 'done' }
                      : { label: 'Critical', tone: 'error', state: 'failed' },
                  })),
                },
              },
            ],
            actions: [
              { label: 'Open Live Reviewer', open: { panel: PANEL_ID }, icon: 'eye' },
              ...(unsentCriticals.length > 0
                ? [
                  {
                    label: `Send all Critical (${activeCriticals.length})`,
                    command: 'live-review-send',
                    args: 'all-critical',
                    variant: 'outline' as const,
                  },
                  {
                    label: 'Dismiss Critical',
                    command: 'live-review-dismiss',
                    args: 'all-critical',
                    variant: 'ghost' as const,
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
          const clearedPayload: PiChamberCardConfig = {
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

    const scheduleProgressSync = (ctx: PiContext | null | undefined): void => {
      if (progressSyncTimer) return;
      progressSyncTimer = setTimeout(() => {
        progressSyncTimer = null;
        void syncUi(ctx);
      }, panelThrottleMs);
      if (typeof progressSyncTimer.unref === 'function') progressSyncTimer.unref();
    };

    const sendFindingsToCoder = (
      ctx: PiContext | null | undefined,
      findingsToSend: readonly LiveReviewerFinding[],
      { autoSent = false, diffHash = '' }: { autoSent?: boolean; diffHash?: string } = {},
    ): boolean => {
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
      const sendOptions: PiSendMessageOptions = isIdle
        ? { triggerTurn: true }
        : { triggerTurn: true, deliverAs: autoSent ? 'steer' : 'followUp' };
      try {
        if (typeof pi.sendMessage !== 'function') {
          throw new Error('sendMessage is unavailable');
        }
        pi.sendMessage({
          customType: 'pi-live-reviewer',
          content,
          display: true,
          details: {
            findingIds: items.map((f) => f.id),
            fingerprints: items.map((f) => f.fingerprint),
            severities: items.map((f) => f.severity),
            autoSent,
            diffHash,
            reviewerModel: state.reviewerModel,
          },
        }, sendOptions);
      } catch (error) {
        ctx?.ui?.notify?.(`Failed to send review feedback: ${getErrorMessage(error)}`, 'error');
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

    const queue = new SingleFlightReviewQueue<ReviewJob, RunReviewerProcessResult>({
      executor: async (job, signal) => {
        const prompt = buildReviewPrompt({
          diffText: job.promptDiffText ?? job.diff.diffText,
          branch: job.diff.branch,
          baseRef: job.diff.baseRef,
          scope: job.scope,
          touchedFiles: job.touchedFiles,
          includedFiles: job.promptFiles || job.diff.includedFiles,
          unchangedFiles: job.unchangedFiles || [],
          languageRules: job.languageRules,
          projectRules: job.projectRules,
          triggerReason: job.reason,
          truncated: job.diff.truncated,
        });
        return runReviewer({
          reviewerModel: job.reviewerModel,
          thinkingLevel: job.thinkingLevel,
          prompt,
          cwd: job.cwd,
          toolMode: job.toolMode,
          signal,
          timeoutMs: runTimeoutMs,
          onChild: (child) => { activeChild = child; },
          onProgress: (prog) => {
            if (signal.aborted) return;
            state.currentTool = prog.currentTool || '';
            state.liveSteps = Array.isArray(prog.steps) ? prog.steps : [];
            scheduleProgressSync(activeCtx);
          },
        });
      },
      onStart: (job) => {
        state.status = 'reviewing';
        state.lastError = '';
        state.currentTool = '';
        state.liveSteps = [];
        state.lastBaseRef = job.diff.baseRef || state.lastBaseRef;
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
        const unchangedSet = new Set((job.unchangedFiles || []).map((f) => normalizeRepoPath(f).toLowerCase()));
        const newFpSet = new Set<string>();
        const freshMapped: LiveReviewerFinding[] = parsed.findings.map((f) => {
          newFpSet.add(f.fingerprint);
          return {
            ...f,
            hunk: extractDiffHunk(job.diff.diffText, f.file, f.line),
            delta: state.reviewCount > 0 && previousFindingsByFp.has(f.fingerprint) ? 'persisting' : 'new',
            dismissed: dismissedFingerprints.has(f.fingerprint),
            sent: autoGuard.sentFingerprints.has(f.fingerprint),
            autoSent: autoGuard.autoSentFingerprints.has(f.fingerprint),
          };
        });

        // On incremental follow-up reviews, preserve open findings from unchanged files
        // that were intentionally omitted from the follow-up prompt so they are not
        // falsely marked resolved.
        const carriedOver: LiveReviewerFinding[] = [];
        if (job.narrowed && unchangedSet.size > 0) {
          for (const [fp, prev] of previousFindingsByFp.entries()) {
            const normFile = normalizeRepoPath(prev.file || '').toLowerCase();
            if (normFile && unchangedSet.has(normFile) && !newFpSet.has(fp)) {
              newFpSet.add(fp);
              carriedOver.push({
                ...prev,
                delta: 'persisting',
                dismissed: dismissedFingerprints.has(fp),
                sent: autoGuard.sentFingerprints.has(fp),
                autoSent: autoGuard.autoSentFingerprints.has(fp),
              });
            }
          }
        }
        const mapped = [...freshMapped, ...carriedOver];

        const resolvedSinceLast: ResolvedFindingSummary[] = [];
        if (state.reviewCount > 0) {
          for (const [fp, prev] of previousFindingsByFp.entries()) {
            if (!newFpSet.has(fp) && !dismissedFingerprints.has(fp)) {
              resolvedSinceLast.push({
                severity: prev.severity,
                file: prev.file,
                line: prev.line,
                title: prev.title,
              });
            }
          }
        }
        previousFindingsByFp = new Map(mapped.map((f) => [f.fingerprint, f]));
        lastReviewedFileHashes = job.nextFileHashes instanceof Map
          ? job.nextFileHashes
          : computePerFileDiffHashes(job.diff.diffText);
        lastReviewedScope = job.scope || 'working';
        lastReviewedBranch = job.diff?.branch || '';
        lastReviewedGitRoot = job.diff?.gitRoot || '';
        lastReviewedConfigSig = job.configSig || '';

        state.status = 'idle';
        state.lastError = '';
        state.currentTool = '';
        state.liveSteps = [];
        const activeCarriedCount = carriedOver.filter((f) => !f.dismissed).length;
        state.summary = job.narrowed && activeCarriedCount > 0
          ? `${parsed.summary} (incremental: ${activeCarriedCount} persisting in unchanged file${activeCarriedCount === 1 ? '' : 's'})`
          : parsed.summary;
        state.findings = mapped;
        state.resolvedSinceLastReview = resolvedSinceLast;
        state.lastReviewedAt = now();
        state.lastDurationMs = result.durationMs;
        state.lastTtftMs = result.ttftMs;
        state.lastOutputTokens = result.outputTokens || 0;
        state.lastTokPerSec = result.tokPerSec;
        state.reviewCount += 1;
        lastReviewedDiffHash = job.diffHash;

        const targetCtx = activeCtx;
        reportChildUsage(pi, targetCtx, {
          kind: 'live-reviewer',
          modelSpec: job.reviewerModel,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          totalTokens: result.totalTokens,
          note: `scope=${job.scope || 'working'}`,
        });

        const counts = countBySeverity(state.findings);

        // Auto-send Critical (or Critical+Warning in strict mode, guarded against ping-pong).
        if (targetCtx && state.enabled && (state.autoSend === 'critical_only' || state.autoSend === 'critical_and_warning')) {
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

        if (effectiveMetricsPath) {
          void appendReviewLedgerEntry(effectiveMetricsPath, buildLedgerRecord({
            ts: state.lastReviewedAt,
            coderModel: getActiveModelSpec(targetCtx),
            reviewerModel: job.reviewerModel,
            scope: job.scope || 'working',
            matchedLanguages: job.matchedLanguages || [],
            durationMs: result.durationMs,
            ttftMs: result.ttftMs,
            resolvedCount: resolvedSinceLast.length,
            findings: state.findings,
          }));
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
        state.currentTool = '';
        state.liveSteps = [];
        state.lastError = getErrorMessage(error, 'Review failed');
        void syncUi(activeCtx);
      },
    });

    const clearDebounce = (): void => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    };

    const triggerReview = async (
      ctx: PiContext | null | undefined,
      { reason = 'turn_end', force = false, scopeOverride = '' }: { reason?: string; force?: boolean; scopeOverride?: string } = {},
    ): Promise<TriggerReviewOutcome> => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return 'no_ctx';
      if (!force && !state.enabled) return 'disabled';
      if (!state.reviewerModel) {
        if (force) {
          targetCtx.ui?.notify?.('Configure a reviewer model first with /live-review.', 'warning');
        }
        return 'unconfigured';
      }

      const effectiveScope = scopeOverride ? normalizeReviewScope(scopeOverride) : state.scope;
      const cwd = targetCtx.cwd || process.cwd();
      const diff = await collectDiff({
        cwd,
        touchedFiles: [...touchedFiles],
        scope: effectiveScope,
      });
      if (diff?.gitRoot) lastGitRoot = diff.gitRoot;
      if (diff?.baseRef) state.lastBaseRef = diff.baseRef;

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
            : (effectiveScope === 'staged'
              ? 'No staged changes — nothing to review.'
              : (effectiveScope === 'branch'
                ? (diff.baseRef ? `Branch has no diff vs ${diff.baseRef}.` : 'Could not detect a base branch (main/master/origin/HEAD) for branch review.')
                : 'Working tree is clean — nothing to review.'));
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

      const scopedHash = `${effectiveScope}:${diff.diffHash}`;
      if (!force && scopedHash === lastReviewedDiffHash) {
        return 'unchanged_diff';
      }

      const languageRules = normalizeLanguageRules(state.languageRules);
      const projectRules = await loadProjectRules([diff.gitRoot, cwd]);
      if (!activeCtx || (!force && !state.enabled)) {
        return 'cancelled_before_enqueue';
      }

      const configSig = hashText(JSON.stringify([
        state.reviewerModel,
        state.thinkingLevel,
        state.toolMode,
        languageRules,
        projectRules,
      ]));

      const canNarrow = !force
        && !diff.truncated
        && effectiveScope === 'working'
        && lastReviewedScope === 'working'
        && (diff.branch || '') === lastReviewedBranch
        && (diff.gitRoot || '') === lastReviewedGitRoot
        && configSig === lastReviewedConfigSig
        && state.reviewCount > 0
        && lastReviewedFileHashes.size > 0;
      const narrowedInfo = canNarrow
        ? narrowDiffToChangedFiles({ diffText: diff.diffText, previousFileHashes: lastReviewedFileHashes })
        : {
          diffText: diff.diffText,
          narrowed: false,
          changedFiles: diff.includedFiles,
          unchangedFiles: [],
          nextFileHashes: computePerFileDiffHashes(diff.diffText),
        };

      const matchedLanguages = detectMatchingLanguagePacks({
        files: narrowedInfo.changedFiles.length > 0 ? narrowedInfo.changedFiles : diff.includedFiles,
        diffText: narrowedInfo.diffText,
        languageRules,
      }).map((p) => p.shortLabel);

      return queue.enqueue({
        diffHash: scopedHash,
        diff,
        promptDiffText: narrowedInfo.diffText,
        promptFiles: narrowedInfo.changedFiles,
        unchangedFiles: narrowedInfo.unchangedFiles,
        narrowed: narrowedInfo.narrowed,
        nextFileHashes: narrowedInfo.nextFileHashes,
        configSig,
        scope: effectiveScope,
        cwd,
        reason,
        force,
        reviewerModel: state.reviewerModel,
        thinkingLevel: state.thinkingLevel,
        toolMode: state.toolMode,
        languageRules,
        projectRules,
        matchedLanguages,
        touchedFiles: [...touchedFiles],
      });
    };

    const openConfigForm = async (
      ctx: PiContext | null | undefined,
      { enableAfterSave = false }: { enableAfterSave?: boolean } = {},
    ): Promise<boolean> => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return false;
      const pichamber = getPiChamber();
      const suggested = state.reviewerModel || suggestReviewerModel(targetCtx);

      if (pichamber?.form) {
        const selectInfo = buildModelSelectOptions(targetCtx, reviewerModelAutoPicked ? 'auto' : suggested);
        const fields: PiChamberFormField[] = [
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
          ...(selectInfo.options.length > 0
            ? [
              {
                id: 'reviewerModel',
                label: 'Reviewer model (separate providers listed first)',
                type: 'select' as const,
                options: selectInfo.options,
                initial: selectInfo.initialOption,
              },
              {
                id: 'customReviewerModel',
                label: 'Custom reviewer model override (optional)',
                type: 'text' as const,
                placeholder: 'provider/model-id',
                initial: selectInfo.customInitial,
              },
            ]
            : [
              {
                id: 'reviewerModel',
                label: 'Reviewer model ID (prefer separate GPU/provider)',
                type: 'text' as const,
                required: true,
                placeholder: 'provider/model-id',
                initial: suggested,
              },
            ]),
          {
            id: 'thinkingLevel',
            label: 'Reviewer thinking level (--thinking)',
            type: 'select',
            options: [...VALID_THINKING_LEVELS],
            initial: state.thinkingLevel,
          },
          {
            id: 'scope',
            label: 'Default review scope',
            type: 'select',
            options: [...VALID_REVIEW_SCOPES],
            initial: state.scope,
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
            label: 'Feedback delivery (auto-send Critical or Crit+Warn)',
            type: 'select',
            options: ['critical_only', 'critical_and_warning', 'off'],
            initial: state.autoSend,
          },
        ];

        const values = await pichamber.form(targetCtx, 'Live Reviewer Settings', fields);
        if (!values) return false;

        const customSpec = String(values.customReviewerModel || '').trim();
        const selectedSpec = stripModelOptionLabel(values.reviewerModel);
        const chosenSpec = customSpec || selectedSpec;
        state.defaultEnabled = values.defaultEnabled !== 'false';
        state.thinkingLevel = normalizeThinkingLevel(values.thinkingLevel);
        state.scope = normalizeReviewScope(values.scope);
        state.triggerMode = values.triggerMode === 'edit_debounced' ? 'edit_debounced' : 'turn_end';
        state.debounceSec = Math.min(60, Math.max(2, Math.round(Number(values.debounceSec) || DEFAULT_DEBOUNCE_SEC)));
        state.toolMode = values.toolMode === 'read_only_tools' ? 'read_only_tools' : 'diff_only';
        state.autoSend = (values.autoSend === 'off' || values.autoSend === 'critical_and_warning') ? values.autoSend : 'critical_only';
        if (chosenSpec === 'auto') {
          reviewerModelAutoPicked = true;
          state.reviewerModel = suggestReviewerModel(targetCtx, { requireDifferentProvider: true })
            || suggestReviewerModel(targetCtx)
            || '';
          state.enabled = values.enabled === 'true' && Boolean(state.reviewerModel);
        } else {
          reviewerModelAutoPicked = false;
          state.reviewerModel = chosenSpec;
          state.enabled = values.enabled === 'true' && Boolean(state.reviewerModel);
        }
        userPausedThisSession = !state.enabled;
      } else {
        const enteredModel = await targetCtx.ui?.input?.('Reviewer model ID (provider/model-id or "auto")', reviewerModelAutoPicked ? 'auto' : suggested);
        if (enteredModel === undefined) return false;
        const model = String(enteredModel || '').trim();
        if (!model) {
          targetCtx.ui?.notify?.('Reviewer model ID is required.', 'warning');
          return false;
        }
        const chosenTrigger = await targetCtx.ui?.select?.('Review trigger mode', ['turn_end', 'edit_debounced']);
        if (chosenTrigger) state.triggerMode = chosenTrigger === 'edit_debounced' ? 'edit_debounced' : 'turn_end';
        const chosenAuto = await targetCtx.ui?.select?.('Feedback delivery', ['critical_only', 'critical_and_warning', 'off']);
        if (chosenAuto) state.autoSend = (chosenAuto === 'off' || chosenAuto === 'critical_and_warning') ? chosenAuto : 'critical_only';
        if (model.toLowerCase() === 'auto') {
          reviewerModelAutoPicked = true;
          state.reviewerModel = suggestReviewerModel(targetCtx, { requireDifferentProvider: true })
            || suggestReviewerModel(targetCtx)
            || '';
        } else {
          reviewerModelAutoPicked = false;
          state.reviewerModel = model;
        }
        state.enabled = enableAfterSave ? Boolean(state.reviewerModel) : state.enabled;
        userPausedThisSession = !state.enabled;
      }

      broadcastReviewerModel();
      await savePreferences(configPath, {
        ...state,
        reviewerModel: reviewerModelAutoPicked ? 'auto' : state.reviewerModel,
      });
      if (!state.enabled) {
        clearDebounce();
        queue.cancelAll('disabled');
        state.status = 'idle';
      }
      await syncUi(targetCtx);
      if (!pichamber?.panel) {
        targetCtx.ui?.notify?.(
          `Live Reviewer configured: ${state.reviewerModel} (scope=${state.scope}, thinking=${state.thinkingLevel}, ${state.triggerMode}, autoSend=${state.autoSend}, ${state.enabled ? 'ON' : 'OFF'}).`,
          'info',
        );
      }
      return true;
    };

    const openRulesForm = async (
      ctx: PiContext | null | undefined,
      rawArgs = '',
    ): Promise<boolean> => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return false;

      const argText = String(rawArgs || '').trim();
      if (argText) {
        const parsed = parseLanguageRuleArgs(argText, state.languageRules);
        if (parsed.error !== undefined) {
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
        const fields: PiChamberFormField[] = LANGUAGE_RULE_PACKS.map((pack) => ({
          id: pack.id,
          label: pack.formLabel,
          type: 'checkbox',
          initial: state.languageRules[pack.id] ? 'true' : 'false',
        }));
        const values = await pichamber.form(targetCtx, 'Live Reviewer — Language Rules', fields);
        if (!values) return false;

        const next: Partial<LanguageRulesMap> = {};
        for (const pack of LANGUAGE_RULE_PACKS) {
          next[pack.id] = values[pack.id] === 'true';
        }
        state.languageRules = normalizeLanguageRules(next);
      } else {
        const options = LANGUAGE_RULE_PACKS.map((pack) => `${pack.id}: ${state.languageRules[pack.id] ? 'ON -> turn OFF' : 'OFF -> turn ON'} (${pack.label})`);
        const picked = await targetCtx.ui?.select?.('Toggle a language best-practice checklist', options);
        if (!picked) return false;
        const langId = String(picked).split(':')[0].trim() as LanguagePackId;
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

    const shutdownCleanly = (): void => {
      clearDebounce();
      clearProgressSyncTimer();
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

    const applyAutoPickIfNeeded = (ctx: PiContext | null | undefined): void => {
      if (!state.defaultEnabled || userPausedThisSession) return;
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;

      if (!state.reviewerModel) {
        const alt = suggestReviewerModel(targetCtx, { requireDifferentProvider: true });
        if (alt) {
          state.reviewerModel = alt;
          reviewerModelAutoPicked = true;
          state.enabled = true;
          broadcastReviewerModel();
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
            broadcastReviewerModel();
          }
        }
      }
    };

    // --- Pi lifecycle hooks (zero LLM tools, zero system prompt hooks) ---

    pi.on('session_start', async (_event: unknown, ctx: PiContext) => {
      shutdownCleanly();
      activeCtx = ctx;
      touchedFiles.clear();
      dismissedFingerprints.clear();
      previousFindingsByFp = new Map();
      turnHadMutation = false;
      lastReviewedDiffHash = '';
      lastReviewedFileHashes = new Map();
      lastReviewedScope = '';
      lastReviewedBranch = '';
      lastReviewedGitRoot = '';
      lastReviewedConfigSig = '';
      lastGitRoot = '';
      reviewerModelAutoPicked = false;
      userPausedThisSession = false;
      autoGuard.resetSession();

      state.enabled = false;
      state.status = 'idle';
      state.summary = '';
      state.lastError = '';
      state.currentTool = '';
      state.liveSteps = [];
      state.resolvedSinceLastReview = [];
      state.lastBaseRef = '';
      state.findings = [];
      state.reviewCount = 0;
      state.supersededCount = 0;
      state.hasProjectRules = false;
      state.lastMatchedLanguages = [];

      const saved = await loadSavedPreferences(configPath);
      state.defaultEnabled = typeof saved.defaultEnabled === 'boolean' ? saved.defaultEnabled : true;
      state.thinkingLevel = normalizeThinkingLevel(saved.thinkingLevel);
      state.scope = normalizeReviewScope(saved.scope);
      state.triggerMode = saved.triggerMode || 'turn_end';
      state.debounceSec = saved.debounceSec || DEFAULT_DEBOUNCE_SEC;
      state.toolMode = saved.toolMode || 'diff_only';
      state.autoSend = saved.autoSend ?? 'critical_only';
      state.languageRules = normalizeLanguageRules(saved.languageRules);

      const availableSpecs = collectAvailableModelSpecs(ctx);
      const savedModel = String(saved.reviewerModel || '').trim();
      const savedIsAuto = !savedModel || savedModel.toLowerCase() === 'auto';
      const rotatedFallback = (!savedIsAuto && availableSpecs.length > 0 && !availableSpecs.includes(savedModel))
        ? suggestReviewerModel(ctx, { requireDifferentProvider: true })
        : '';

      if (!savedIsAuto && !rotatedFallback) {
        state.reviewerModel = savedModel;
        reviewerModelAutoPicked = false;
        state.enabled = state.defaultEnabled;
        broadcastReviewerModel();
      } else if (rotatedFallback) {
        state.reviewerModel = rotatedFallback;
        reviewerModelAutoPicked = true;
        state.enabled = state.defaultEnabled;
        state.summary = `Auto-selected ${rotatedFallback} (saved reviewer "${savedModel}" is no longer available).`;
        broadcastReviewerModel();
      } else {
        state.reviewerModel = '';
        state.enabled = false;
        applyAutoPickIfNeeded(ctx);
      }

      const registry = (globalThis as Record<symbol, unknown>)[LIVENESS_REGISTRY_SYMBOL] as PiSessionLivenessRegistry | undefined;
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

    pi.on('model_select', (_event: unknown, ctx: PiContext) => {
      activeCtx = ctx || activeCtx;
      applyAutoPickIfNeeded(activeCtx);
      void syncUi(activeCtx);
    });

    pi.on('input', (event: { source?: string } | null | undefined) => {
      if (event && event.source !== 'extension') {
        autoGuard.noteHumanInput();
        if (state.autoPausedByCap) {
          state.autoPausedByCap = false;
          void syncUi(activeCtx);
        }
      }
    });

    pi.on('tool_result', (
      event: { isError?: boolean; toolName?: string; input?: Record<string, unknown> } | null | undefined,
      ctx: PiContext,
    ) => {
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

    pi.on('turn_end', (_event: unknown, ctx: PiContext) => {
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

    const showStats = async (ctx: PiContext | null | undefined, rawDays = ''): Promise<void> => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;
      const days = Math.max(1, Math.min(365, Math.round(Number(String(rawDays || '').trim()) || 30)));
      const summary = await readReviewLedgerSummary(effectiveMetricsPath, { days, now: now() });
      const text = formatLedgerStatsMarkdown(summary);
      const pichamber = getPiChamber();
      if (typeof pichamber?.card === 'function') {
        try {
          await pichamber.card(targetCtx, {
            id: `live-reviewer-stats-${days}d`,
            title: `Live Reviewer Local Ledger (${days}d)`,
            component: 'markdown',
            props: { body: text },
          });
          return;
        } catch {}
      }
      targetCtx.ui?.notify?.(text, 'info');
    };

    // --- Slash commands (for CLI and PiChamber panel/control buttons) ---

    pi.registerCommand('live-review', {
      description: 'Configure or control async shadow reviewer (/live-review [on|off|now|branch|staged|working|rules|stats|status|clear])',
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
        if (sub === 'stats') {
          await showStats(activeCtx, rest);
          return;
        }
        if (sub === 'branch') {
          state.scope = 'branch';
          await triggerReview(activeCtx, { reason: 'branch_pre_pr', force: true, scopeOverride: 'branch' });
          return;
        }
        if (sub === 'staged' || sub === 'working') {
          state.scope = sub;
          await syncUi(activeCtx);
          await triggerReview(activeCtx, { reason: `scope_${sub}`, force: true, scopeOverride: sub });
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
          state.resolvedSinceLastReview = [];
          state.summary = '';
          state.lastError = '';
          previousFindingsByFp = new Map();
          lastReviewedDiffHash = '';
          lastReviewedFileHashes = new Map();
          lastReviewedScope = '';
          lastReviewedBranch = '';
          lastReviewedGitRoot = '';
          lastReviewedConfigSig = '';
          await syncUi(activeCtx);
          return;
        }
        if (sub === 'status') {
          const counts = countBySeverity(state.findings);
          const lines = [
            formatCliStatus(state),
            `Reviewer: ${state.reviewerModel || '(not set)'} | Scope: ${state.scope} | Thinking: ${state.thinkingLevel} | Trigger: ${state.triggerMode} | Auto-send: ${state.autoSend} | Rules: ${formatEnabledLanguageSummary(state.languageRules, { short: true })}`,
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

    pi.registerCommand('live-review-scope', {
      description: 'Switch Live Reviewer diff scope (working | staged | branch)',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const next = normalizeReviewScope(args);
        state.scope = next;
        await syncUi(activeCtx);
        if (!getPiChamber()?.panel) {
          activeCtx.ui?.notify?.(`Live Reviewer scope set to: ${next}`, 'info');
        }
      },
    });

    pi.registerCommand('live-review-now', {
      description: 'Run an immediate shadow review of the current diff',
      handler: async (_args, ctx) => {
        activeCtx = ctx || activeCtx;
        await triggerReview(activeCtx, { reason: 'manual', force: true });
      },
    });

    pi.registerCommand('live-review-branch', {
      description: 'Run a Pre-PR adversarial review of the current branch against its base branch',
      handler: async (_args, ctx) => {
        activeCtx = ctx || activeCtx;
        state.scope = 'branch';
        await syncUi(activeCtx);
        await triggerReview(activeCtx, { reason: 'branch_pre_pr', force: true, scopeOverride: 'branch' });
      },
    });

    pi.registerCommand('live-review-cancel', {
      description: 'Cancel an in-flight shadow review',
      handler: async (_args, ctx) => {
        activeCtx = ctx || activeCtx;
        clearDebounce();
        queue.cancelAll('cancelled');
        state.status = 'idle';
        state.currentTool = '';
        state.liveSteps = [];
        await syncUi(activeCtx);
      },
    });

    pi.registerCommand('live-review-send', {
      description: 'Inject a reviewer finding (or all-critical) into the coding session',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const target = String(args || '').trim();
        let selected: LiveReviewerFinding[] = [];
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

    pi.registerCommand('live-review-draft', {
      description: 'Load a reviewer finding into the composer input for editing before sending',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const target = String(args || '').trim();
        const finding = state.findings.find((f) => !f.dismissed && f.id === target);
        if (!finding) {
          activeCtx.ui?.notify?.('Finding not found to draft.', 'warning');
          return;
        }
        const drafted = formatFindingsForCoder([finding], {
          reviewerModel: state.reviewerModel,
          autoSent: false,
        });
        if (typeof activeCtx?.ui?.setEditorText === 'function') {
          activeCtx.ui.setEditorText(drafted);
          activeCtx.ui?.notify?.('Loaded finding into composer.', 'info');
        } else {
          activeCtx.ui?.notify?.(drafted, 'info');
        }
      },
    });

    pi.registerCommand('live-review-suppress', {
      description: 'Append an ignore note for a finding to .pi/live-reviewer-rules.md and dismiss it',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const target = String(args || '').trim();
        const finding = state.findings.find((f) => f.id === target);
        if (!finding) {
          activeCtx.ui?.notify?.('Finding not found to suppress.', 'warning');
          return;
        }
        const loc = finding.file ? ` in \`${finding.file}\`` : '';
        const ruleLine = `- Ignore: ${finding.title}${loc}`;
        if (typeof activeCtx?.ui?.confirm === 'function') {
          const confirmed = await activeCtx.ui.confirm(
            'Suppress finding in .pi/live-reviewer-rules.md?',
            `Append this rule to ${PROJECT_RULES_REL_PATH}?\n\n${ruleLine}`,
          );
          if (!confirmed) return;
        }

        const baseDir = lastGitRoot || activeCtx.cwd || process.cwd();
        const rulesPath = path.join(baseDir, PROJECT_RULES_REL_PATH);
        try {
          await fs.mkdir(path.dirname(rulesPath), { recursive: true });
          let existing = '';
          try {
            existing = await fs.readFile(rulesPath, 'utf8');
          } catch {}
          if (!existing.includes(ruleLine)) {
            const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
            await fs.writeFile(rulesPath, `${existing}${prefix}${ruleLine}\n`, 'utf8');
          }
          state.hasProjectRules = true;
          finding.dismissed = true;
          if (finding.fingerprint) dismissedFingerprints.add(finding.fingerprint);
          await syncUi(activeCtx);
          activeCtx.ui?.notify?.(`Added ignore rule to ${PROJECT_RULES_REL_PATH} and dismissed finding.`, 'info');
        } catch (error) {
          activeCtx.ui?.notify?.(`Failed to update ${PROJECT_RULES_REL_PATH}: ${getErrorMessage(error)}`, 'error');
        }
      },
    });

    pi.registerCommand('live-review-promote', {
      description: 'Promote a live-reviewer finding to an AGENTS.md rule via pi-decision-capture',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        const target = String(args || '').trim();
        const finding = state.findings.find((f) => f.id === target);
        if (!finding) {
          activeCtx.ui?.notify?.('Finding not found to promote.', 'warning');
          return;
        }
        const prefill: PiDecisionCapturePrefill = {
          format: 'rule',
          status: 'Accepted',
          title: String(finding.title || 'Coding invariant').slice(0, 96),
          why: [
            finding.detail || finding.title,
            finding.file ? `Caught in ${finding.file}${finding.line ? `:${finding.line}` : ''} by ${state.reviewerModel || 'live-reviewer'}.` : '',
          ].filter(Boolean).join(' '),
          alternative: finding.fix || 'Enforce this invariant and add a regression test.',
          revisitTrigger: 'Re-evaluate after upgrading coding models or changing repository conventions.',
        };
        let handled = false;
        try {
          pi?.events?.emit?.('pi-decision-capture:open', {
            ctx: activeCtx,
            prefill,
            ack: () => { handled = true; },
          });
        } catch {}
        if (!handled) {
          if (typeof activeCtx?.ui?.setEditorText === 'function') {
            activeCtx.ui.setEditorText(`/capture ${prefill.title}`);
          }
          activeCtx.ui?.notify?.(
            `pi-decision-capture listener unavailable; rule candidate:\n# ${prefill.title}\n- Why: ${prefill.why}\n- Rule: ${prefill.alternative}`,
            'info',
          );
        }
      },
    });

    pi.registerCommand('live-review-stats', {
      description: 'Show local model-stamped live-reviewer defect statistics (/live-review-stats [days])',
      handler: async (args, ctx) => {
        activeCtx = ctx || activeCtx;
        await showStats(activeCtx, args);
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
