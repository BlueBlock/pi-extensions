/**
 * Pure bakeoff scheduling, provider comparison, JSONL tool/metric stream
 * parsing, diff capping, and CLI summary helpers for pi-worktree-bakeoff.
 */

import type { ShellVerifyResult } from './spawn.ts';

export const MAX_TOOL_STEPS = 25;
export const MAX_SUMMARY_CHARS = 6_000;
export const MAX_DIFF_BYTES_PER_SLOT = 24 * 1024;
export const ERROR_CAP = 2_000;

export type ContenderSlot = 'a' | 'b';
export type ExecutionModeRequest = 'auto' | 'parallel' | 'sequential';
export type ContenderStatus = 'waiting' | 'working' | 'verifying' | 'done' | 'failed' | 'timeout' | 'cancelled';
export type ToolStepState = 'working' | 'done' | 'failed';
export type BakeoffRunStatus = 'idle' | 'running' | 'done' | 'failed' | 'cancelled';
export type OutcomeTone = 'info' | 'success' | 'warning' | 'error';

export interface ExecutionModeOptions {
  modelA?: string;
  modelB?: string;
  requested?: ExecutionModeRequest | string;
}

export interface ExecutionModeResult {
  parallel: boolean;
  sameProvider: boolean;
  reason: string;
}

export interface ToolStep {
  id: string;
  text: string;
  state: ToolStepState;
  durationMs: number | null;
}

export interface DiffFileStat {
  file: string;
  insertions: number;
  deletions: number;
  binary?: boolean;
}

export interface NumstatFile {
  file: string;
  insertions: number;
  deletions: number;
  binary: boolean;
}

export interface NumstatResult {
  files: NumstatFile[];
  insertions: number;
  deletions: number;
}

export interface CappedDiffResult {
  text: string;
  truncated: boolean;
  byteLength: number;
}

export interface WorktreeDiff {
  hasChanges: boolean;
  files: DiffFileStat[];
  insertions: number;
  deletions: number;
  text: string;
  truncated: boolean;
  byteLength?: number;
}

export interface CreateContenderStateOptions {
  slot: ContenderSlot;
  model: string;
  thinking?: string;
  harnessProfile?: string;
  extraPrompt?: string;
  worktreePath?: string;
}

export interface ContenderState {
  slot: ContenderSlot;
  label: string;
  model: string;
  thinking: string;
  harnessProfile: string;
  extraPrompt: string;
  provider: string;
  status: ContenderStatus;
  worktreePath: string;
  worktreeActive: boolean;
  linkedDeps: string[];
  currentTool: string;
  toolCallCount: number;
  steps: ToolStep[];
  text: string;
  error: string;
  ttftMs: number | null;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokPerSec: number | null;
  verify: ShellVerifyResult;
  diff: WorktreeDiff;
}

export interface BakeoffJudgeState {
  status: 'idle' | 'working' | 'done' | 'failed';
  model: string;
  text: string;
  error: string;
}

export interface BakeoffRun {
  runId: string;
  slug: string;
  repoRoot: string;
  baseCommit: string;
  baseBranch: string;
  usedDirtySnapshot: boolean;
  bootstrapMode: string;
  setupCmd: string;
  task: string;
  verifyCmd: string;
  parallel: boolean;
  modeReason: string;
  status: BakeoffRunStatus;
  outcomeNotice: string;
  outcomeTone: OutcomeTone;
  actionBusy: boolean;
  judge: BakeoffJudgeState | null;
  contenders: ContenderState[];
}

export interface WinnerAdrPayload {
  format: 'adr';
  status: 'Accepted';
  title: string;
  why: string;
  alternative: string;
  revisitTrigger: string;
}

interface BakeoffJsonEvent {
  type?: string;
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  isError?: boolean;
  durationMs?: number;
  assistantMessageEvent?: {
    type?: string;
    delta?: string;
  };
  message?: PiMessage | string;
  error?: unknown;
}

export function extractProvider(modelSpec: unknown): string {
  const s = String(modelSpec || '').trim();
  const idx = s.indexOf('/');
  return idx > 0 ? s.slice(0, idx).toLowerCase() : '';
}

/**
 * Decide parallel vs. sequential execution.
 * - `parallel` / `sequential`: honors explicit user override.
 * - `auto` (default): parallel when the two models use distinct providers,
 *   sequential when on the same provider (or unknown provider) to avoid
 *   single-GPU VRAM / slot thrashing.
 */
export function resolveExecutionMode({
  modelA,
  modelB,
  requested = 'auto',
}: ExecutionModeOptions = {}): ExecutionModeResult {
  const provA = extractProvider(modelA);
  const provB = extractProvider(modelB);
  const sameProvider = Boolean(!provA || !provB || provA === provB);

  if (requested === 'parallel') {
    return {
      parallel: true,
      sameProvider,
      reason: sameProvider
        ? 'Parallel (forced on same/unknown provider — watch GPU VRAM)'
        : `Parallel (${provA} vs ${provB})`,
    };
  }
  if (requested === 'sequential') {
    return {
      parallel: false,
      sameProvider,
      reason: 'Sequential (user selected)',
    };
  }

  // Auto mode.
  if (!sameProvider) {
    return {
      parallel: true,
      sameProvider: false,
      reason: `Parallel (auto: separate providers ${provA} vs ${provB})`,
    };
  }
  return {
    parallel: false,
    sameProvider: true,
    reason: provA
      ? `Sequential (auto: both models use provider ${provA})`
      : 'Sequential (auto: provider unspecified)',
  };
}

export function slugifyTask(task: unknown, maxLen = 28): string {
  const slug = String(task || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug || 'task';
}

export const VALID_HARNESS_PROFILES = Object.freeze([
  'same',
  'no-mcp',
  'no-skills',
  'no-context-files',
  'clean-minimal',
] as const);
export type HarnessProfile = (typeof VALID_HARNESS_PROFILES)[number];

export function getHarnessProfileArgs(profile: unknown = 'same', extraPrompt: unknown = ''): string[] {
  const args: string[] = [];
  const p = String(profile || 'same').trim().toLowerCase();
  if (p === 'no-mcp') args.push('--no-mcp');
  else if (p === 'no-skills') args.push('--no-skills');
  else if (p === 'no-context-files') args.push('--no-context-files');
  else if (p === 'clean-minimal') args.push('--no-mcp', '--no-skills');
  const extra = String(extraPrompt || '').trim();
  if (extra) args.push('--append-system-prompt', extra);
  return args;
}

export function createContenderState({
  slot,
  model,
  thinking = 'default',
  harnessProfile = 'same',
  extraPrompt = '',
  worktreePath = '',
}: CreateContenderStateOptions): ContenderState {
  const tags: string[] = [];
  if (harnessProfile && harnessProfile !== 'same') tags.push(harnessProfile);
  if (String(extraPrompt || '').trim()) tags.push('+prompt');
  const baseLabel = slot === 'a' ? 'Model A' : 'Model B';
  return {
    slot, // 'a' | 'b'
    label: tags.length > 0 ? `${baseLabel} [${tags.join(', ')}]` : baseLabel,
    model: String(model || ''),
    thinking: String(thinking || 'default'),
    harnessProfile: String(harnessProfile || 'same'),
    extraPrompt: String(extraPrompt || '').trim(),
    provider: extractProvider(model),
    status: 'waiting', // 'waiting' | 'working' | 'verifying' | 'done' | 'failed' | 'timeout' | 'cancelled'
    worktreePath,
    worktreeActive: Boolean(worktreePath),
    linkedDeps: [],
    currentTool: '',
    toolCallCount: 0,
    steps: [], // latest MAX_TOOL_STEPS tool calls
    text: '',
    error: '',
    ttftMs: null,
    totalMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    tokPerSec: null,
    verify: { status: 'skipped', exitCode: null, durationMs: 0, output: '' },
    diff: {
      hasChanges: false,
      files: [],
      insertions: 0,
      deletions: 0,
      text: '',
      truncated: false,
      byteLength: 0,
    },
  };
}

function summarizeToolCall(toolName: unknown, args: Record<string, unknown> | undefined): string {
  const name = String(toolName || 'tool');
  if (!args || typeof args !== 'object') return name;
  const pathArg = args.path || args.file_path || args.filePath || args.pattern || args.glob;
  if (typeof pathArg === 'string' && pathArg.trim()) {
    return `${name} ${pathArg.trim().slice(0, 80)}`;
  }
  const cmdArg = args.command || args.cmd || args.script;
  if (typeof cmdArg === 'string' && cmdArg.trim()) {
    const oneLine = cmdArg.replace(/\s+/g, ' ').trim().slice(0, 80);
    return `${name} ${oneLine}`;
  }
  return name;
}

/**
 * Accumulate a single `pi --mode json -p` stdout JSONL event into a contender's
 * live state (streaming text, tool start/end activity, token usage, TTFT, errors).
 */
export function applyBakeoffJsonEvent(state: ContenderState, rawLine: unknown, elapsedMs = 0): ContenderState {
  const line = String(rawLine || '').trim();
  if (!line) return state;
  let event: BakeoffJsonEvent;
  try {
    event = JSON.parse(line) as BakeoffJsonEvent;
  } catch {
    return state;
  }
  if (!event || typeof event !== 'object') return state;

  if (event.type === 'tool_execution_start') {
    const summary = summarizeToolCall(event.toolName, event.args);
    state.toolCallCount += 1;
    state.currentTool = summary;
    state.steps.push({
      id: String(event.toolCallId || `t-${state.toolCallCount}`),
      text: summary,
      state: 'working',
      durationMs: null,
    });
    if (state.steps.length > MAX_TOOL_STEPS) {
      state.steps = state.steps.slice(-MAX_TOOL_STEPS);
    }
    return state;
  }

  if (event.type === 'tool_execution_end') {
    const id = String(event.toolCallId || '');
    const step = [...state.steps].reverse().find((s) => (id ? s.id === id : s.state === 'working'));
    if (step) {
      step.state = event.isError ? 'failed' : 'done';
      if (typeof event.durationMs === 'number') {
        step.durationMs = Math.round(event.durationMs);
      }
    }
    const stillWorking = [...state.steps].reverse().find((s) => s.state === 'working');
    state.currentTool = stillWorking ? stillWorking.text : '';
    return state;
  }

  if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
    const delta = String(event.assistantMessageEvent.delta || '');
    if (delta) {
      if (state.ttftMs === null) state.ttftMs = Math.max(0, Math.round(elapsedMs));
      state.text += delta;
      if (state.text.length > MAX_SUMMARY_CHARS * 2) {
        state.text = state.text.slice(-MAX_SUMMARY_CHARS * 2);
      }
    }
    return state;
  }

  if (
    event.type === 'message_end'
    && typeof event.message === 'object'
    && event.message !== null
    && event.message.role === 'assistant'
  ) {
    const blocks = Array.isArray(event.message.content) ? event.message.content : [];
    const joined = blocks
      .filter((b) => Boolean(b) && b.type === 'text')
      .map((b) => String(b.text || ''))
      .join('');
    if (joined) {
      if (state.ttftMs === null) state.ttftMs = Math.max(0, Math.round(elapsedMs));
      state.text = joined.slice(0, MAX_SUMMARY_CHARS);
    }
    if (event.message.usage && typeof event.message.usage === 'object') {
      const u = event.message.usage;
      // Full-tool runs execute multiple turns; accumulate across assistant messages.
      state.inputTokens += Number(u.input || 0);
      state.outputTokens += Number(u.output || 0);
      const turnTotal = Number(u.totalTokens || 0) || (Number(u.input || 0) + Number(u.output || 0));
      state.totalTokens += turnTotal;
    }
    if (event.message.errorMessage) {
      state.error = String(event.message.errorMessage).slice(0, ERROR_CAP);
    } else if (event.message.stopReason === 'error' || event.message.stopReason === 'aborted') {
      state.error = state.error || `Contender stopped (${event.message.stopReason})`;
    }
    return state;
  }

  if (event.type === 'error' || event.type === 'session_error') {
    const msg = event.message || event.error || 'Contender run failed';
    state.error = (typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, ERROR_CAP);
  }

  return state;
}

export function finalizeContenderMetrics(state: ContenderState, totalMs: number): ContenderState {
  state.totalMs = Math.max(0, Math.round(totalMs));
  state.currentTool = '';
  state.tokPerSec = state.outputTokens > 0 && state.totalMs > 0
    ? Number((state.outputTokens / (state.totalMs / 1000)).toFixed(1))
    : null;
  if (state.text.length > MAX_SUMMARY_CHARS) {
    state.text = `${state.text.slice(0, MAX_SUMMARY_CHARS)}\n… [truncated]`;
  }
  return state;
}

export function sliceUtf8Bytes(text: unknown, maxBytes: number): string {
  const str = String(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let end = Math.min(buf.length, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

export function capUnifiedDiff(diffText: unknown, maxBytes = MAX_DIFF_BYTES_PER_SLOT): CappedDiffResult {
  const raw = String(diffText || '');
  const totalBytes = Buffer.byteLength(raw, 'utf8');
  if (totalBytes <= maxBytes) {
    return { text: raw, truncated: false, byteLength: totalBytes };
  }
  const sliced = sliceUtf8Bytes(raw, Math.max(0, maxBytes - 80));
  const text = `${sliced}\n\n... [diff truncated: ${Buffer.byteLength(sliced, 'utf8')} of ${totalBytes} bytes shown]`;
  return { text, truncated: true, byteLength: Buffer.byteLength(text, 'utf8') };
}

/**
 * Parse `git diff --numstat` output into `{ files, insertions, deletions }`.
 */
export function parseNumstat(stdout: unknown): NumstatResult {
  const files: NumstatFile[] = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const del = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    const file = parts.slice(2).join('\t').trim();
    if (!file) continue;
    insertions += ins;
    deletions += del;
    files.push({ file, insertions: ins, deletions: del, binary: parts[0] === '-' });
  }
  return { files, insertions, deletions };
}

export function buildBakeoffPrompt(task: unknown, verifyCmd: unknown = ''): string {
  const lines = [
    'You are running inside an isolated temporary git worktree for a side-by-side coding bakeoff.',
    'Complete the requested task cleanly, editing only files inside this workspace.',
    'Do NOT run git push, do NOT switch branches, and do NOT modify files outside this worktree.',
    '',
    'Task:',
    String(task || '').trim(),
  ];
  if (verifyCmd && String(verifyCmd).trim()) {
    lines.push('', `Note: after you finish, the harness will automatically verify with: ${String(verifyCmd).trim()}`);
  }
  return lines.join('\n');
}

export function formatCliBakeoffSummary(run: Partial<BakeoffRun> | null | undefined): string {
  if (!run) return 'No active bakeoff run.';
  const lines = [
    `Worktree Bakeoff [${run.status}] — ${run.modeReason}`,
    `Base: ${run.baseBranch || 'detached'} @ ${String(run.baseCommit || '').slice(0, 10)}`,
    `Task: ${String(run.task || '').slice(0, 120)}${String(run.task || '').length > 120 ? '…' : ''}`,
    '',
  ];
  for (const c of run.contenders || []) {
    const metrics = [
      c.status,
      c.totalMs > 0 ? `${(c.totalMs / 1000).toFixed(2)}s` : '',
      c.ttftMs !== null ? `TTFT ${c.ttftMs}ms` : '',
      c.outputTokens > 0 ? `${c.outputTokens} tok` : '',
      c.tokPerSec !== null ? `${c.tokPerSec} t/s` : '',
      `${c.toolCallCount} tools`,
      c.verify?.status && c.verify.status !== 'skipped' ? `verify=${c.verify.status}` : '',
    ].filter(Boolean).join(' · ');
    lines.push(`## ${c.label}: ${c.model} (${metrics})`);
    if (c.error) {
      lines.push(`Error: ${c.error}`);
    } else if (c.diff?.hasChanges) {
      lines.push(`Diff: ${c.diff.files.length} file(s), +${c.diff.insertions}/-${c.diff.deletions}`);
    } else {
      lines.push('Diff: no file changes');
    }
    lines.push('');
  }
  if (run.contenders?.some((c) => c.worktreeActive && c.diff?.hasChanges)) {
    lines.push('Commands: /bakeoff-apply-branch a|b | /bakeoff-apply-patch a|b | /bakeoff-judge | /bakeoff-capture-adr a|b | /bakeoff-discard');
  }
  return lines.join('\n').trim();
}

/**
 * Build a concise read-only judge prompt comparing both bakeoff contenders'
 * diffs and verification results.
 */
export function buildJudgePrompt(run: Partial<BakeoffRun> | null | undefined): string {
  const contenders = Array.isArray(run?.contenders) ? run.contenders : [];
  const a: Partial<ContenderState> = contenders[0] || {};
  const b: Partial<ContenderState> = contenders[1] || {};
  const formatSlot = (c: Partial<ContenderState>): string => [
    `## ${c.label || 'Model'}: ${c.model || ''}${c.thinking && c.thinking !== 'default' ? ` (thinking=${c.thinking})` : ''}`,
    `- Status: ${c.status || 'unknown'} | Tools: ${c.toolCallCount || 0} | Duration: ${((c.totalMs || 0) / 1000).toFixed(2)}s | Output tokens: ${c.outputTokens || 0}`,
    `- Verify (${run?.verifyCmd || 'none'}): ${c.verify?.status || 'skipped'}${c.verify?.exitCode !== null && c.verify?.exitCode !== undefined ? ` (exit ${c.verify.exitCode})` : ''}`,
    ...(c.verify?.output ? ['```text', String(c.verify.output).slice(-1200), '```'] : []),
    ...(c.error ? [`- Error: ${c.error}`] : []),
    `- Diff stats: ${(c.diff?.files || []).length} file(s), +${c.diff?.insertions || 0}/-${c.diff?.deletions || 0}`,
    '```diff',
    String(c.diff?.text || '(no file changes)').slice(0, 12_000),
    '```',
  ].join('\n');

  return [
    'You are an impartial senior engineer judging a two-model coding bakeoff.',
    'Compare Model A vs Model B on correctness, bugs/edge cases, security, test/verify results, and simplicity.',
    'Return a concise markdown verdict with:',
    '1. **Recommended Winner:** Model A, Model B, or Tie (and 1-sentence why)',
    '2. **Key Differences & Risks:** bullet list of concrete bugs or trade-offs in A vs B',
    '3. **Next Step:** any quick fix needed before merging the winner',
    '',
    `Task: ${String(run?.task || '').slice(0, 1500)}`,
    '',
    formatSlot(a),
    '',
    formatSlot(b),
  ].join('\n');
}

/**
 * Build pre-filled fields for `pi-decision-capture` recording why the winner
 * was selected over the runner-up.
 */
export function buildWinnerAdrPayload(
  run: Partial<BakeoffRun> | null | undefined,
  winnerSlot: unknown,
): WinnerAdrPayload {
  const contenders = Array.isArray(run?.contenders) ? run.contenders : [];
  const slot: ContenderSlot = String(winnerSlot || '').toLowerCase() === 'b' ? 'b' : 'a';
  const winner = contenders.find((c) => c.slot === slot) || contenders[0];
  const runnerUp = contenders.find((c) => c.slot !== slot) || contenders[1];
  const taskShort = String(run?.task || 'Bakeoff task').replace(/\s+/g, ' ').trim().slice(0, 72);
  const wLabel = winner
    ? `${winner.label} (${winner.model}${winner.thinking && winner.thinking !== 'default' ? `/${winner.thinking}` : ''})`
    : `Model ${slot.toUpperCase()}`;
  const rLabel = runnerUp
    ? `${runnerUp.label} (${runnerUp.model}${runnerUp.thinking && runnerUp.thinking !== 'default' ? `/${runnerUp.thinking}` : ''})`
    : 'Runner-up';

  const whyParts = [
    `Selected ${wLabel} in worktree bakeoff for: ${taskShort}.`,
    winner?.verify?.status && winner.verify.status !== 'skipped'
      ? `Verification (${run?.verifyCmd || 'verify'}): ${winner.verify.status}.`
      : '',
    winner?.diff?.hasChanges
      ? `Changed ${winner.diff.files.length} file(s) (+${winner.diff.insertions}/-${winner.diff.deletions}).`
      : '',
    run?.judge?.text ? `Judge notes: ${String(run.judge.text).replace(/\s+/g, ' ').trim().slice(0, 320)}` : '',
  ].filter(Boolean);

  return {
    format: 'adr',
    status: 'Accepted',
    title: `Bakeoff winner: ${taskShort}`.slice(0, 96),
    why: whyParts.join(' '),
    alternative: `Adopt ${wLabel} implementation over ${rLabel}.`,
    revisitTrigger: 'If production/CI regressions emerge in the chosen implementation.',
  };
}
