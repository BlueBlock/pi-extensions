/**
 * Pure review prompt builder, Pi JSONL stream accumulator, resilient structured
 * findings parser, fingerprinting, and coder-injection message formatting for
 * pi-live-reviewer.
 */

import * as crypto from 'node:crypto';
import {
  DEFAULT_LANGUAGE_RULES,
  buildLanguageGuidanceSection,
  detectMatchingLanguagePacks,
} from './languages.ts';
import type { LanguageRulesInput } from './languages.ts';

export const SEVERITIES = Object.freeze(['critical', 'warning', 'suggestion'] as const);
export type FindingSeverity = (typeof SEVERITIES)[number];

const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = Object.freeze({
  critical: 0,
  warning: 1,
  suggestion: 2,
});
export const MAX_FINDINGS = 24;
export const MAX_TOOL_STEPS = 12;
export const ERROR_CAP = 2000;

export interface ToolExecutionStep {
  id: string;
  text: string;
  state: 'working' | 'done' | 'failed';
  durationMs: number | null;
}

export interface PiJsonStreamState {
  text: string;
  error: string;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCallCount?: number;
  currentTool?: string;
  steps?: ToolExecutionStep[];
}

export interface ReviewFinding {
  id: string;
  fingerprint: string;
  severity: FindingSeverity;
  file: string;
  line: number | null;
  title: string;
  detail: string;
  fix: string;
}

export interface FindingFingerprintInput {
  severity?: unknown;
  file?: unknown;
  line?: number | null;
  title?: unknown;
}

export interface BuildReviewPromptOptions {
  diffText?: string;
  branch?: string;
  baseRef?: string;
  scope?: string;
  touchedFiles?: readonly string[];
  includedFiles?: readonly string[];
  unchangedFiles?: readonly string[];
  languageRules?: LanguageRulesInput;
  projectRules?: string;
  triggerReason?: string;
  truncated?: boolean;
}

export interface ParsedReviewResponse {
  summary: string;
  findings: ReviewFinding[];
  parsedAsJson: boolean;
}

export interface SeverityCounts {
  critical: number;
  warning: number;
  suggestion: number;
  total: number;
}

export interface CountableFinding {
  severity?: unknown;
  dismissed?: boolean;
}

export interface FormatFindingInput {
  severity?: unknown;
  file?: string;
  line?: number | null;
  title?: string;
  detail?: string;
  fix?: string;
}

export interface CliStatusState {
  enabled?: boolean;
  status?: string;
  reviewerModel?: string;
  lastError?: string;
  reviewCount?: number;
  findings?: readonly (CountableFinding | null | undefined)[];
}

interface RawPiJsonEvent {
  type?: string;
  toolName?: unknown;
  toolCallId?: unknown;
  args?: unknown;
  isError?: unknown;
  durationMs?: unknown;
  assistantMessageEvent?: {
    type?: string;
    delta?: unknown;
  };
  message?: {
    role?: string;
    content?: unknown;
    usage?: {
      input?: unknown;
      output?: unknown;
      totalTokens?: unknown;
    };
    errorMessage?: unknown;
    stopReason?: unknown;
  } | string;
  error?: unknown;
}

function summarizeToolStep(toolName: unknown, args: unknown): string {
  const name = String(toolName || 'tool');
  if (!args || typeof args !== 'object') return name;
  const record = args as Record<string, unknown>;
  const target = record.path || record.file_path || record.filePath || record.pattern || record.glob;
  if (typeof target === 'string' && target.trim()) {
    return `${name} ${target.trim().slice(0, 80)}`;
  }
  return name;
}

export function normalizeSeverity(raw: unknown): FindingSeverity {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'critical' || s === 'error' || s === 'high' || s === 'blocker' || s === 'bug' || s === 'security') {
    return 'critical';
  }
  if (s === 'warning' || s === 'warn' || s === 'medium') {
    return 'warning';
  }
  return 'suggestion';
}

/**
 * Compute a stable deduplication fingerprint for a finding.
 * Deliberately excludes line numbers so minor shifts on subsequent turns do
 * not defeat dismissed-finding or auto-steer loop guards.
 */
export function computeFindingFingerprint(finding?: FindingFingerprintInput | null): string {
  const severity = normalizeSeverity(finding?.severity);
  const file = String(finding?.file || '').trim().replace(/\\/g, '/').toLowerCase();
  const titleNorm = String(finding?.title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 120);
  const key = `${severity}|${file}|${titleNorm}`;
  return crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 12);
}

/**
 * Build an in-progress shadow review prompt tuned to flag real defects while
 * ignoring unfinished cross-file wiring mid-refactor.
 */
export function buildReviewPrompt({
  diffText,
  branch = '',
  baseRef = '',
  scope = 'working',
  touchedFiles = [],
  includedFiles = [],
  unchangedFiles = [],
  languageRules = DEFAULT_LANGUAGE_RULES,
  projectRules = '',
  triggerReason = 'turn_end',
  truncated = false,
}: BuildReviewPromptOptions = {}): string {
  const matchedPacks = detectMatchingLanguagePacks({
    files: includedFiles.length > 0 ? includedFiles : touchedFiles,
    diffText,
    languageRules,
  });
  const languageSection = buildLanguageGuidanceSection(matchedPacks);
  const cleanProjectRules = String(projectRules || '').trim();
  const isBranchReview = scope === 'branch';

  const contextLines = isBranchReview
    ? [
      'You are an adversarial Pre-PR code reviewer auditing a full branch diff before pull request submission.',
      'Review the complete branch diff below and report ONLY high-signal issues.',
      '',
      'Focus on:',
      '- critical: crashes, data corruption, security vulnerabilities (injection, SSRF, auth bypass, path traversal, unsafe deserialization, weak/broken crypto, leaked secrets/credentials), broken contracts/APIs, race conditions, deadlocks, or wrong business logic.',
      '- warning: edge-case bugs, unhandled error paths, missing cleanup/shutdown bounds, resource/process leaks, missing regression tests for risky changes, or subtle regressions.',
      '- suggestion: concise, high-leverage improvements (at most 3).',
      ...(languageSection ? ['', languageSection] : []),
      ...(cleanProjectRules ? ['', 'Project-specific review rules (.pi/live-reviewer-rules.md):', cleanProjectRules] : []),
      '',
      'IMPORTANT — Pre-PR branch review:',
      '- Check cross-file wiring, boundary invariants, and error paths carefully; still avoid pure formatting or style nitpicks.',
      '- If there are no genuine issues worth addressing before merge, return an empty "findings" array.',
      '',
      'Respond with ONLY a single JSON object (no prose before or after) matching this schema:',
      '{',
      '  "summary": "One concise sentence summarizing the branch diff health",',
      '  "findings": [',
      '    {',
      '      "severity": "critical" | "warning" | "suggestion",',
      '      "file": "relative/path.ext",',
      '      "line": 42,',
      '      "title": "Short specific title (<= 80 chars)",',
      '      "detail": "Why this is a concrete bug or risk (1-3 sentences)",',
      '      "fix": "Concrete minimal fix (1-2 sentences)"',
      '    }',
      '  ]',
      '}',
    ]
    : [
      'You are an asynchronous "over-the-shoulder" code reviewer watching an IN-PROGRESS coding session.',
      'Review the working diff below and report ONLY high-signal issues.',
      '',
      'Focus on:',
      '- critical: crashes, data corruption, security vulnerabilities (injection, SSRF, auth bypass, path traversal, unsafe deserialization, weak/broken crypto, leaked secrets/credentials), broken contracts/APIs, race conditions, deadlocks, or wrong business logic.',
      '- warning: edge-case bugs, unhandled error paths, resource/process leaks, or subtle regressions.',
      '- suggestion: concise, high-leverage improvements (at most 3).',
      ...(languageSection ? ['', languageSection] : []),
      ...(cleanProjectRules ? ['', 'Project-specific review rules (.pi/live-reviewer-rules.md):', cleanProjectRules] : []),
      '',
      'IMPORTANT — This is an IN-PROGRESS diff:',
      '- IGNORE temporary incomplete cross-file wiring (e.g., new helpers/exports not yet imported everywhere, work-in-progress TODOs, formatting/style nits, or missing docs/tests not yet written).',
      '- If there are no genuine issues worth interrupting for, return an empty "findings" array.',
      '',
      'Respond with ONLY a single JSON object (no prose before or after) matching this schema:',
      '{',
      '  "summary": "One concise sentence summarizing the diff health",',
      '  "findings": [',
      '    {',
      '      "severity": "critical" | "warning" | "suggestion",',
      '      "file": "relative/path.ext",',
      '      "line": 42,',
      '      "title": "Short specific title (<= 80 chars)",',
      '      "detail": "Why this is a concrete bug or risk (1-3 sentences)",',
      '      "fix": "Concrete minimal fix (1-2 sentences)"',
      '    }',
      '  ]',
      '}',
    ];

  const meta: string[] = [];
  if (branch) meta.push(`Branch: ${branch}`);
  if (scope === 'branch') meta.push(`Scope: branch vs ${baseRef || 'base'}`);
  else if (scope === 'staged') meta.push('Scope: staged');
  meta.push(`Trigger: ${triggerReason}`);
  if (touchedFiles.length > 0 && !isBranchReview) meta.push(`Recently modified: ${touchedFiles.slice(0, 12).join(', ')}`);
  if (Array.isArray(unchangedFiles) && unchangedFiles.length > 0 && !isBranchReview) {
    meta.push(`Incremental follow-up (unchanged previously reviewed: ${unchangedFiles.slice(0, 12).join(', ')})`);
  }
  if (matchedPacks.length > 0) meta.push(`Language rules: ${matchedPacks.map((p) => p.label).join(', ')}`);
  if (cleanProjectRules) meta.push('Project rules: .pi/live-reviewer-rules.md');
  if (truncated) meta.push('Note: diff was capped to fit review budget.');

  return [
    contextLines.join('\n'),
    '',
    `Context: ${meta.join(' | ')}`,
    '',
    '```diff',
    String(diffText || '').trim(),
    '```',
  ].join('\n');
}

/**
 * Parse a single `pi --mode json -p --no-session` stdout JSONL event line.
 */
export function applyPiJsonEvent<T extends PiJsonStreamState>(state: T, rawLine: unknown, elapsedMs = 0): T {
  const line = String(rawLine || '').trim();
  if (!line) return state;
  let event: RawPiJsonEvent;
  try {
    event = JSON.parse(line) as RawPiJsonEvent;
  } catch {
    return state;
  }
  if (!event || typeof event !== 'object') return state;

  if (event.type === 'tool_execution_start') {
    const summary = summarizeToolStep(event.toolName, event.args);
    state.toolCallCount = (Number(state.toolCallCount) || 0) + 1;
    state.currentTool = summary;
    if (!Array.isArray(state.steps)) state.steps = [];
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
    if (Array.isArray(state.steps)) {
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
    }
    return state;
  }

  if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
    const delta = String(event.assistantMessageEvent.delta || '');
    if (delta) {
      if (state.ttftMs === null) state.ttftMs = Math.max(0, Math.round(elapsedMs));
      state.text += delta;
    }
    return state;
  }

  if (event.type === 'message_end' && event.message && typeof event.message === 'object' && event.message.role === 'assistant') {
    const msg = event.message;
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const joined = blocks
      .filter((b): b is { type: string; text?: unknown } => Boolean(b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'))
      .map((b) => String(b.text || ''))
      .join('');
    if (joined) {
      if (state.ttftMs === null) state.ttftMs = Math.max(0, Math.round(elapsedMs));
      state.text = joined;
    }
    if (msg.usage && typeof msg.usage === 'object') {
      const u = msg.usage;
      // Accumulate across turns so read_only_tools multi-turn reviews report full usage.
      const inTok = Number(u.input || 0);
      const outTok = Number(u.output || 0);
      const turnTotal = Number(u.totalTokens || 0) || (inTok + outTok);
      if (Number.isFinite(inTok) && inTok > 0) state.inputTokens += inTok;
      if (Number.isFinite(outTok) && outTok > 0) state.outputTokens += outTok;
      if (Number.isFinite(turnTotal) && turnTotal > 0) state.totalTokens += turnTotal;
    }
    if (msg.errorMessage) {
      state.error = String(msg.errorMessage).slice(0, ERROR_CAP);
    } else if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
      state.error = state.error || `Reviewer stopped with reason: ${msg.stopReason}`;
    }
    return state;
  }

  if (event.type === 'error' || event.type === 'session_error') {
    const msg = event.message || event.error || 'Reviewer run failed';
    state.error = (typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, ERROR_CAP);
  }

  return state;
}

function extractFirstJsonObject(raw: unknown): Record<string, unknown> | null {
  const text = String(raw || '').trim();
  if (!text) return null;

  // 1. Direct JSON parse.
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {}

  // 2. Fenced ```json ... ``` or ``` ... ``` block.
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(text)) !== null) {
    try {
      const parsed: unknown = JSON.parse(match[1].trim());
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {}
  }

  // 3. Balanced top-level `{ ... }` scan.
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed: unknown = JSON.parse(text.slice(start, i + 1));
          if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function normalizeFinding(raw: unknown, index: number): ReviewFinding | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const severity = normalizeSeverity(r.severity || r.level);
  const file = String(r.file || r.path || '').trim().replace(/\\/g, '/').slice(0, 200);
  const lineNum = Number(r.line);
  const line = Number.isInteger(lineNum) && lineNum > 0 && lineNum < 1_000_000 ? lineNum : null;
  const title = String(r.title || r.summary || r.message || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const detail = String(r.detail || r.description || r.explanation || '').trim().slice(0, 1200);
  const fix = String(r.fix || r.recommendation || r.suggestion || '').trim().slice(0, 600);
  if (!title && !detail) return null;

  const finalTitle = title || detail.slice(0, 80);
  const fp = computeFindingFingerprint({ severity, file, title: finalTitle });
  return {
    id: `f-${fp}-${index}`,
    fingerprint: fp,
    severity,
    file,
    line,
    title: finalTitle,
    detail: detail || finalTitle,
    fix,
  };
}

/**
 * Parse a reviewer response (strict JSON preferred, resilient prose fallback).
 */
export function parseReviewResponse(rawText: unknown): ParsedReviewResponse {
  const text = String(rawText || '').trim();
  if (!text) {
    return { summary: 'No output from reviewer.', findings: [], parsedAsJson: false };
  }

  const parsed = extractFirstJsonObject(text);
  if (parsed && (Array.isArray(parsed.findings) || typeof parsed.summary === 'string')) {
    const rawList: unknown[] = Array.isArray(parsed.findings) ? parsed.findings : [];
    const seenFp = new Set<string>();
    const findings: ReviewFinding[] = [];
    for (let i = 0; i < rawList.length && findings.length < MAX_FINDINGS; i += 1) {
      const normalized = normalizeFinding(rawList[i], i + 1);
      if (!normalized || seenFp.has(normalized.fingerprint)) continue;
      seenFp.add(normalized.fingerprint);
      findings.push(normalized);
    }
    findings.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
    const summary = String(parsed.summary || '').replace(/\s+/g, ' ').trim().slice(0, 300)
      || (findings.length === 0 ? 'No blocking issues found in current diff.' : `${findings.length} finding(s) reported.`);
    return { summary, findings, parsedAsJson: true };
  }

  // Fallback for non-JSON responses: look for tagged bullets like `[CRITICAL] ...`
  const fallbackFindings: ReviewFinding[] = [];
  const linePattern = /^[-*•]?\s*\[(critical|warning|warn|suggestion|high|error)\]\s*(.+)$/i;
  for (const line of text.split(/\r?\n/)) {
    const m = linePattern.exec(line.trim());
    if (!m) continue;
    const item = normalizeFinding({ severity: m[1], title: m[2], detail: m[2] }, fallbackFindings.length + 1);
    if (item && fallbackFindings.length < MAX_FINDINGS) fallbackFindings.push(item);
  }
  if (fallbackFindings.length > 0) {
    fallbackFindings.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
    return {
      summary: `${fallbackFindings.length} finding(s) parsed from text response.`,
      findings: fallbackFindings,
      parsedAsJson: false,
    };
  }

  // Treat clean/no-issue prose as 0 findings; otherwise surface summary without fabricating criticals.
  if (/\b(no issues|looks good|lgtm|no findings|no bugs|clean diff)\b/i.test(text)) {
    return { summary: text.split(/\r?\n/)[0].slice(0, 240), findings: [], parsedAsJson: false };
  }

  const fallbackNote = normalizeFinding({
    severity: 'suggestion',
    title: 'Unstructured reviewer note',
    detail: text.slice(0, 1000),
  }, 1);
  return {
    summary: 'Reviewer returned unstructured text (shown as suggestion).',
    findings: fallbackNote ? [fallbackNote] : [],
    parsedAsJson: false,
  };
}

export function countBySeverity(
  findings: readonly (CountableFinding | null | undefined)[] | null | undefined,
): SeverityCounts {
  const counts: SeverityCounts = { critical: 0, warning: 0, suggestion: 0, total: 0 };
  for (const f of findings || []) {
    if (f?.dismissed) continue;
    const sev = normalizeSeverity(f?.severity);
    counts[sev] += 1;
    counts.total += 1;
  }
  return counts;
}

/**
 * Format one or more findings into a concise, actionable message injected into
 * the coding session via `pi.sendMessage`.
 */
export function formatFindingsForCoder(
  findings: readonly (FormatFindingInput | null | undefined)[] | null | undefined,
  { reviewerModel = '', autoSent = false }: { reviewerModel?: string; autoSent?: boolean } = {},
): string {
  const items = (findings || []).filter((f): f is FormatFindingInput => Boolean(f));
  if (items.length === 0) return '';
  const hasCritical = items.some((f) => normalizeSeverity(f.severity) === 'critical');
  const hasWarning = items.some((f) => normalizeSeverity(f.severity) === 'warning');
  const autoLabel = hasCritical && hasWarning
    ? 'Auto-flagged Critical & Warning finding(s)'
    : (hasWarning && !hasCritical
      ? 'Auto-flagged Warning finding(s)'
      : 'Auto-flagged Critical finding(s)');
  const header = autoSent
    ? `[Live Reviewer — ${autoLabel} from ${reviewerModel || 'shadow reviewer'}]`
    : `[Live Reviewer feedback from ${reviewerModel || 'shadow reviewer'}]`;

  const lines = [
    header,
    'Please verify and address the following issue(s) found in the current working diff (ignore if already resolved or intentional):',
    '',
  ];
  for (const f of items) {
    const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '(general)';
    lines.push(`- [${String(f.severity || 'warning').toUpperCase()}] ${loc} — ${f.title}`);
    if (f.detail && f.detail !== f.title) lines.push(`  Detail: ${f.detail}`);
    if (f.fix) lines.push(`  Suggested fix: ${f.fix}`);
  }
  return lines.join('\n');
}

export function formatCliStatus(state: CliStatusState): string {
  if (!state.enabled) return 'Live Review: off';
  if (state.status === 'reviewing') return `Live Review: reviewing (${state.reviewerModel || 'unconfigured'})…`;
  if (state.status === 'error') return `Live Review: error (${String(state.lastError || '').slice(0, 60)})`;
  const counts = countBySeverity(state.findings);
  if (counts.total === 0) {
    if ((state.reviewCount || 0) > 0) {
      return `Live Review: clean (${state.reviewerModel || 'on'})`;
    }
    return `Live Review: ready (${state.reviewerModel || 'on'})`;
  }
  const parts: string[] = [];
  if (counts.critical > 0) parts.push(`${counts.critical} crit`);
  if (counts.warning > 0) parts.push(`${counts.warning} warn`);
  if (counts.suggestion > 0) parts.push(`${counts.suggestion} sug`);
  return `Live Review: ${parts.join(' · ')}`;
}

function wrapLine(text: string, maxWidth: number): string[] {
  const width = Math.max(20, Number(maxWidth) || 80);
  const str = String(text || '');
  if (str.length <= width) return [str];
  const out: string[] = [];
  let rest = str;
  while (rest.length > width) {
    let split = rest.lastIndexOf(' ', width);
    if (split < Math.floor(width * 0.4)) split = width;
    out.push(rest.slice(0, split).trimEnd());
    rest = rest.slice(split).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Native Pi TUI / PiChamber custom message renderer for `pi-live-reviewer`
 * injected findings (zero external dependencies).
 */
export function createLiveReviewerMessageRenderer(): PiMessageRenderer {
  return function renderLiveReviewerMessage(
    message: PiMessage,
    options: { expanded?: boolean } = {},
    theme: PiMessageRendererTheme | null = null,
  ): PiMessageRenderResult {
    const details = message?.details && typeof message.details === 'object' ? message.details : {};
    const autoSent = Boolean(details.autoSent);
    const model = String(details.reviewerModel || 'shadow reviewer');
    const rawContent = typeof message?.content === 'string'
      ? message.content
      : (Array.isArray(message?.content)
        ? message.content.filter((b) => b?.type === 'text').map((b) => String(b.text || '')).join('\n')
        : '');
    const count = Array.isArray(details.findingIds) ? details.findingIds.length : 0;
    const severities = Array.isArray(details.severities) ? details.severities.map((s) => normalizeSeverity(s)) : [];
    const hasCrit = severities.length === 0 || severities.includes('critical');
    const hasWarn = severities.includes('warning');
    const autoTag = hasCrit && hasWarn
      ? 'Auto-flagged Critical & Warning'
      : (hasWarn && !hasCrit ? 'Auto-flagged Warning' : 'Auto-flagged Critical');
    const header = autoSent
      ? `Live Reviewer · ${autoTag} (${model}${count ? `, ${count}` : ''})`
      : `Live Reviewer · Feedback (${model}${count ? `, ${count}` : ''})`;

    const expanded = options?.expanded !== false;
    const paintHeader = (s: string): string => (typeof theme?.bold === 'function' ? theme.bold(s) : s);
    const paintMuted = (s: string): string => (typeof theme?.fg === 'function' ? theme.fg('muted', s) : s);

    return {
      render(width?: number): string[] {
        const innerWidth = Math.max(24, (Number(width) || 80) - 2);
        const lines = [paintHeader(header)];
        const bodyLines = rawContent
          .split(/\r?\n/)
          .filter((l, idx) => !(idx === 0 && l.startsWith('[Live Reviewer')));
        const visible = expanded ? bodyLines : bodyLines.slice(0, 4);
        for (const line of visible) {
          for (const wrapped of wrapLine(line, innerWidth)) {
            lines.push(`  ${wrapped}`);
          }
        }
        if (!expanded && bodyLines.length > 4) {
          lines.push(`  ${paintMuted(`… ${bodyLines.length - 4} more line(s)`)}`);
        }
        return lines;
      },
      invalidate(): void {},
    };
  };
}
