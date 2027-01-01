/**
 * Pure helpers for pi-coding-guard:
 * - Nearest-lines matcher for failed `edit` tool calls (zero LLM tokens when edits succeed).
 * - KV-cache-friendly shell output compactor that preserves head, errors/failures, and tail.
 * - Deterministic project verify command loader/auto-detector (`.pi/verify.json` + stack markers).
 * - Cross-platform bounded shell execution with process-tree cleanup on abort/timeout.
 */

import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const DEFAULT_COMPACT_THRESHOLD_CHARS = 10_000;
export const DEFAULT_VERIFY_TIMEOUT_SEC = 90;
export const DEFAULT_SHELL_TIMEOUT_SEC = 90;
export const DEFAULT_SLOW_SHELL_TIMEOUT_SEC = 240;
export const MIN_SHELL_TIMEOUT_SEC = 5;
export const MAX_SHELL_TIMEOUT_SEC = 3600;
export const DEFAULT_MAX_VERIFY_RETRIES = 2;
export const MAX_RESCUE_FILE_BYTES = 512 * 1024;
export const MAX_VERIFY_OUTPUT_CHARS = 3_500;

const ERROR_LINE_RE = /\b(error|err!|fail(?:ed|ure)?|exception|panic|traceback|assertionerror|syntaxerror|typeerror|referenceerror|fatal|cannot find|not found|cs\d{4}|ca\d{4}|ts\d{4}|il\d{4})\b|^\s*(?:✖|✗|×|FAIL\b|ERR\b|E\s{2,})/i;

const SLOW_SHELL_COMMAND_RE = /(?:^|[;&|\n]\s*)make(?:\s|$)|\b(?:(?:npm|pnpm|yarn|bun)\s+(?:ci|install|i|update|upgrade|audit|build|run\s+build)|dotnet\s+(?:build|publish|restore|pack)|cargo\s+(?:build|install|clippy|doc|bench|package|publish)|(?:docker|podman)\s+(?:build|buildx|pull|push|compose\s+(?:build|up|pull))|(?:pip3?|uv\s+pip|uv\s+sync|poetry|conda|brew|apt(?:-get)?|winget|choco|scoop|pacman|dnf)\s+(?:install|upgrade|update|sync|build)|cmake|msbuild|ninja|gradlew?|mvnw?|bazel|xcodebuild|webpack|vite\s+build|next\s+build|tsc\s+(?:-b|--build)|go\s+build|rustc|gcc|g\+\+|clang(?:\+\+)?)\b/i;

const SHELL_TIMEOUT_ERROR_RE = /\bcommand timed out after \d+(?:\.\d+)? seconds?\b|\btimed out after \d+(?:\.\d+)?\s*(?:s|sec|secs|seconds|ms)\b|(?:^|\n)\s*(?:Error:\s*)?(?:timeout:\d+|ETIMEDOUT)\b/i;

const TIMEOUT_RESCUE_MARKER = '[pi-coding-guard timeout rescue]';

export interface MatchingWindow {
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
}

export interface FindMatchingWindowOptions {
  radius?: number;
}

export interface EditToolEditItem {
  oldText?: string;
  newText?: string;
}

export interface EditToolInput {
  path?: string;
  file_path?: string;
  filePath?: string;
  oldText?: string;
  newText?: string;
  edits?: EditToolEditItem[];
  [key: string]: unknown;
}

export interface BuildEditRescueOptions {
  cwd?: string;
  toolInput?: EditToolInput | null;
}

export interface CompactShellOptions {
  thresholdChars?: number;
  headLines?: number;
  tailLines?: number;
  maxErrorLines?: number;
}

export interface CompactShellResult {
  compacted: boolean;
  text: string;
  originalChars: number;
  savedChars: number;
}

export interface VerifyConfig {
  source: string;
  command: string;
  enabled: boolean;
  timeoutSec: number;
  maxRetries: number;
}

export interface RunVerifyOptions {
  command: string;
  cwd?: string;
  timeoutSec?: number;
  signal?: AbortSignal;
}

export interface VerifyRunResult {
  passed: boolean;
  exitCode: number;
  aborted: boolean;
  timedOut: boolean;
  durationMs: number;
  output: string;
}

export interface ShellToolInput {
  command?: unknown;
  timeout?: unknown;
  [key: string]: unknown;
}

export interface ResolveShellTimeoutOptions {
  command?: unknown;
  defaultTimeoutSec?: number;
  slowTimeoutSec?: number;
}

export interface FormatVerifyFailureOptions {
  command: string;
  exitCode: number;
  timedOut: boolean;
  output: string;
  attempt: number;
  maxRetries: number;
}

interface RawVerifyJson {
  command?: unknown;
  enabled?: unknown;
  timeoutSec?: unknown;
  maxRetries?: unknown;
}

interface RawPackageJson {
  scripts?: {
    test?: unknown;
  };
}

function tokenizeLine(line: string): string[] {
  return String(line || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
}

function stripTrailingStatementPunct(line: string): string {
  return String(line || '').replace(/[;,{}\s]+$/g, '');
}

/**
 * Find the closest matching line window in `fileText` for a failed `oldText` snippet.
 * Returns `{ startLine, endLine, score, snippet }` (1-indexed lines) or `null`.
 */
export function findBestMatchingWindow(
  fileText: string,
  oldText: string,
  { radius = 7 }: FindMatchingWindowOptions = {},
): MatchingWindow | null {
  const fileLines = String(fileText ?? '').split(/\r?\n/);
  const needleLines = String(oldText ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (fileLines.length === 0 || needleLines.length === 0) return null;

  const anchorLines = needleLines.slice(0, 8);
  const needleTokens = new Set(anchorLines.flatMap(tokenizeLine));
  const firstTrimmed = anchorLines[0].toLowerCase();
  const firstCore = stripTrailingStatementPunct(firstTrimmed);

  let bestIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < fileLines.length; i += 1) {
    const rawTrimmed = fileLines[i].trim().toLowerCase();
    if (!rawTrimmed) continue;
    const rawCore = stripTrailingStatementPunct(rawTrimmed);
    let score = 0;

    if (rawTrimmed === firstTrimmed) {
      score += 12;
    } else if (rawCore && rawCore === firstCore && rawCore.length >= 6) {
      score += 10;
    } else if (rawTrimmed.includes(firstTrimmed) || firstTrimmed.includes(rawTrimmed)) {
      if (Math.min(rawTrimmed.length, firstTrimmed.length) >= 6) score += 7;
    } else if (rawCore && firstCore && (rawCore.includes(firstCore) || firstCore.includes(rawCore))) {
      const shorter = rawCore.length <= firstCore.length ? rawCore : firstCore;
      if (shorter.length >= 8 && /\s/.test(shorter)) score += 7;
    }

    // Check subsequent anchor lines in the local window.
    for (let k = 1; k < anchorLines.length && (i + k) < fileLines.length; k += 1) {
      const nextLine = fileLines[i + k].trim().toLowerCase();
      const target = anchorLines[k].toLowerCase();
      if (nextLine === target) score += 6;
      else if (nextLine && target && (nextLine.includes(target) || target.includes(nextLine)) && Math.min(nextLine.length, target.length) >= 6) {
        score += 3;
      }
    }

    // Token overlap fallback for minor whitespace/identifier drift.
    if (needleTokens.size > 0) {
      const lineTokens = tokenizeLine(rawTrimmed);
      let hits = 0;
      for (const tok of lineTokens) {
        if (needleTokens.has(tok)) hits += 1;
      }
      score += hits * 1.2;
    }

    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx < 0 || bestScore < 3) return null;

  const maxSpan = Math.min(25, Math.max(needleLines.length, radius * 2 - 3));
  const start = Math.max(0, bestIdx - Math.min(3, radius));
  const end = Math.min(fileLines.length - 1, bestIdx + maxSpan);
  const numbered: string[] = [];
  let charCount = 0;
  for (let i = start; i <= end; i += 1) {
    const lineStr = `${String(i + 1).padStart(4, ' ')} | ${fileLines[i].slice(0, 300)}`;
    if (charCount + lineStr.length > 3_200 && numbered.length > 0) break;
    numbered.push(lineStr);
    charCount += lineStr.length + 1;
  }
  return {
    startLine: start + 1,
    endLine: start + numbered.length,
    score: Math.round(bestScore * 10) / 10,
    snippet: numbered.join('\n'),
  };
}

/**
 * Extract the failing `oldText` string from Pi's `edit` tool input (supports both
 * `input.edits[].oldText` array format and single `input.oldText`). When `fileText`
 * is provided for multi-edit calls, prefers the first `oldText` not found verbatim.
 */
export function extractFailedOldText(toolInput: EditToolInput | null | undefined, fileText = ''): string {
  if (!toolInput || typeof toolInput !== 'object') return '';
  if (Array.isArray(toolInput.edits)) {
    const candidates: string[] = [];
    for (const e of toolInput.edits) {
      if (typeof e?.oldText === 'string' && e.oldText.trim()) candidates.push(e.oldText);
    }
    if (candidates.length > 0) {
      if (fileText) {
        const normFile = String(fileText).replace(/\r\n/g, '\n');
        const missing = candidates.find((c) => !fileText.includes(c) && !normFile.includes(c.replace(/\r\n/g, '\n')));
        if (missing) return missing;
      }
      return candidates[0];
    }
  }
  if (typeof toolInput.oldText === 'string' && toolInput.oldText.trim()) {
    return toolInput.oldText;
  }
  return '';
}

export async function buildEditRescueNote({ cwd, toolInput }: BuildEditRescueOptions): Promise<string> {
  const relPath = String(toolInput?.path || toolInput?.file_path || toolInput?.filePath || '').trim();
  if (!relPath || !extractFailedOldText(toolInput)) return '';

  const fullPath = path.isAbsolute(relPath) ? relPath : path.resolve(cwd || process.cwd(), relPath);
  let st: Awaited<ReturnType<typeof fs.stat>>;
  try {
    st = await fs.stat(fullPath);
  } catch {
    return '';
  }
  if (!st.isFile() || st.size > MAX_RESCUE_FILE_BYTES) return '';

  let content: string;
  try {
    content = await fs.readFile(fullPath, 'utf8');
  } catch {
    return '';
  }
  if (content.includes('\0')) return '';

  const oldText = extractFailedOldText(toolInput, content);
  if (!oldText) return '';

  const match = findBestMatchingWindow(content, oldText);
  if (!match) return '';

  return [
    '',
    `[pi-coding-guard edit rescue — closest lines in ${relPath} (L${match.startLine}-${match.endLine})]:`,
    match.snippet,
    'Use the exact text above (including indentation/tabs) for your retry edit.',
  ].join('\n');
}

/**
 * Compact noisy shell output exceeding `thresholdChars` while preserving head,
 * error/failure/warning lines, and tail to protect local KV cache & context.
 */
export function compactShellOutput(
  rawText: string,
  {
    thresholdChars = DEFAULT_COMPACT_THRESHOLD_CHARS,
    headLines = 20,
    tailLines = 35,
    maxErrorLines = 50,
  }: CompactShellOptions = {},
): CompactShellResult {
  const text = String(rawText ?? '');
  if (text.length <= thresholdChars) {
    return { compacted: false, text, originalChars: text.length, savedChars: 0 };
  }

  const lines = text.split(/\r?\n/);
  if (lines.length <= headLines + tailLines + 10) {
    return { compacted: false, text, originalChars: text.length, savedChars: 0 };
  }

  const head = lines.slice(0, headLines);
  const middleStart = headLines;
  const middleEnd = lines.length - tailLines;
  const tail = lines.slice(middleEnd);

  const errorHighlights: string[] = [];
  for (let i = middleStart; i < middleEnd && errorHighlights.length < maxErrorLines; i += 1) {
    if (ERROR_LINE_RE.test(lines[i])) {
      errorHighlights.push(`L${i + 1}: ${lines[i].slice(0, 300)}`);
    }
  }

  const omittedCount = Math.max(0, (middleEnd - middleStart) - errorHighlights.length);
  const parts = [
    ...head,
    '',
    `... [pi-coding-guard compacted ${omittedCount} noisy middle lines (${text.length} chars) to preserve context/KV cache] ...`,
  ];
  if (errorHighlights.length > 0) {
    parts.push('', '[Highlighted error/warning lines from middle output]:', ...errorHighlights);
  }
  parts.push('', ...tail);

  const compactedText = parts.join('\n');
  if (compactedText.length >= text.length) {
    return { compacted: false, text, originalChars: text.length, savedChars: 0 };
  }
  return {
    compacted: true,
    text: compactedText,
    originalChars: text.length,
    savedChars: text.length - compactedText.length,
  };
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Load `.pi/verify.json` if present, otherwise auto-detect a fast deterministic
 * project verification command (Node, .NET, Rust, Python, Go).
 */
export async function resolveVerifyConfig(cwd?: string): Promise<VerifyConfig> {
  const root = path.resolve(cwd || process.cwd());
  const cfgPath = path.join(root, '.pi', 'verify.json');
  try {
    const raw = await fs.readFile(cfgPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const cfg = parsed as RawVerifyJson;
      const command = String(cfg.command || '').trim();
      return {
        source: '.pi/verify.json',
        command,
        enabled: typeof cfg.enabled === 'boolean' ? cfg.enabled : Boolean(command),
        timeoutSec: Math.min(600, Math.max(10, Math.round(Number(cfg.timeoutSec) || DEFAULT_VERIFY_TIMEOUT_SEC))),
        maxRetries: Math.min(5, Math.max(1, Math.round(Number(cfg.maxRetries) || DEFAULT_MAX_VERIFY_RETRIES))),
      };
    }
  } catch {
    // Optional config file.
  }

  // Auto-detect lightweight verify command (remains opt-in unless enabled by user).
  try {
    const pkgPath = path.join(root, 'package.json');
    if (await fileExists(pkgPath)) {
      const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as RawPackageJson;
      const testScript = String(pkg?.scripts?.test || '').trim();
      if (testScript && !/no test specified/i.test(testScript)) {
        const cmd = testScript === 'node --test' ? 'node --test' : 'npm test';
        return { source: 'package.json', command: cmd, enabled: false, timeoutSec: DEFAULT_VERIFY_TIMEOUT_SEC, maxRetries: DEFAULT_MAX_VERIFY_RETRIES };
      }
    }
  } catch {}

  try {
    const entries = await fs.readdir(root);
    if (entries.some((f) => f.endsWith('.slnx') || f.endsWith('.sln') || f.endsWith('.csproj'))) {
      return { source: 'dotnet', command: 'dotnet build -c Release --nologo', enabled: false, timeoutSec: DEFAULT_VERIFY_TIMEOUT_SEC, maxRetries: DEFAULT_MAX_VERIFY_RETRIES };
    }
    if (entries.includes('Cargo.toml')) {
      return { source: 'Cargo.toml', command: 'cargo check', enabled: false, timeoutSec: DEFAULT_VERIFY_TIMEOUT_SEC, maxRetries: DEFAULT_MAX_VERIFY_RETRIES };
    }
    if (entries.includes('go.mod')) {
      return { source: 'go.mod', command: 'go test ./...', enabled: false, timeoutSec: DEFAULT_VERIFY_TIMEOUT_SEC, maxRetries: DEFAULT_MAX_VERIFY_RETRIES };
    }
    if (entries.includes('pyproject.toml') || entries.includes('pytest.ini')) {
      return { source: 'python', command: 'pytest -q', enabled: false, timeoutSec: DEFAULT_VERIFY_TIMEOUT_SEC, maxRetries: DEFAULT_MAX_VERIFY_RETRIES };
    }
  } catch {}

  return { source: 'none', command: '', enabled: false, timeoutSec: DEFAULT_VERIFY_TIMEOUT_SEC, maxRetries: DEFAULT_MAX_VERIFY_RETRIES };
}

function killTree(child: ChildProcess | null | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const pid = child.pid;
    const validPid = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
    if (process.platform === 'win32' && validPid !== null) {
      execFile('taskkill', ['/PID', String(validPid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => {
        try { child.kill(); } catch {}
        resolve();
      });
      return;
    }
    try {
      if (process.platform !== 'win32' && validPid !== null) {
        try {
          process.kill(-validPid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      } else {
        child.kill('SIGTERM');
      }
    } catch {}
    const forceTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          if (process.platform !== 'win32' && validPid !== null) {
            try {
              process.kill(-validPid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          } else {
            child.kill('SIGKILL');
          }
        }
      } catch {}
      resolve();
    }, 1000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
    child.once('close', () => {
      clearTimeout(forceTimer);
      resolve();
    });
  });
}

export function runVerifyShellCommand({
  command,
  cwd,
  timeoutSec = DEFAULT_VERIFY_TIMEOUT_SEC,
  signal,
}: RunVerifyOptions): Promise<VerifyRunResult> {
  return new Promise((resolve) => {
    const cmdText = String(command || '').trim();
    if (!cmdText) {
      resolve({ passed: true, exitCode: 0, aborted: false, timedOut: false, durationMs: 0, output: '' });
      return;
    }
    if (signal?.aborted) {
      resolve({ passed: false, exitCode: 1, aborted: true, timedOut: false, durationMs: 0, output: '' });
      return;
    }

    const startedAt = Date.now();
    const isWin = process.platform === 'win32';
    const shellBin = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
    const shellArgs = isWin ? ['/d', '/s', '/c', `"${cmdText}"`] : ['-lc', cmdText];

    let child: ChildProcess;
    try {
      child = spawn(shellBin, shellArgs, {
        cwd,
        windowsHide: true,
        windowsVerbatimArguments: isWin,
        detached: !isWin,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err || 'Failed to spawn verify command');
      resolve({
        passed: false,
        exitCode: 1,
        aborted: false,
        timedOut: false,
        durationMs: Math.max(0, Date.now() - startedAt),
        output: msg.slice(0, MAX_VERIFY_OUTPUT_CHARS),
      });
      return;
    }

    let output = '';
    let settled = false;
    let aborted = false;
    let timedOut = false;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const compacted = compactShellOutput(output, { thresholdChars: MAX_VERIFY_OUTPUT_CHARS });
      const finalOut = compacted.text.length > MAX_VERIFY_OUTPUT_CHARS
        ? compacted.text.slice(-MAX_VERIFY_OUTPUT_CHARS)
        : compacted.text;
      resolve({
        passed: exitCode === 0 && !aborted && !timedOut,
        exitCode: exitCode ?? 1,
        aborted,
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
        output: finalOut.trim(),
      });
    };

    const onAbort = (): void => {
      aborted = true;
      void killTree(child).finally(() => finish(1));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      void killTree(child).finally(() => finish(124));
    }, Math.max(5, Number(timeoutSec) || DEFAULT_VERIFY_TIMEOUT_SEC) * 1000);
    if (typeof timer.unref === 'function') timer.unref();

    const append = (chunk: Buffer | string): void => {
      if (output.length < 200_000) output += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (err: Error) => {
      append(`\n${err?.message || err}`);
      finish(1);
    });
    child.on('close', (code: number | null) => finish(code ?? 1));
  });
}

export function formatVerifyFailureMessage({
  command,
  exitCode,
  timedOut,
  output,
  attempt,
  maxRetries,
}: FormatVerifyFailureOptions): string {
  const header = timedOut
    ? `[pi-coding-guard — Verify gate timed out (${attempt}/${maxRetries})]`
    : `[pi-coding-guard — Verify gate failed (exit ${exitCode}, attempt ${attempt}/${maxRetries})]`;
  return [
    header,
    `Command: \`${command}\``,
    'Please fix the failing checks below and re-run verification before concluding:',
    '',
    '```text',
    output || '(no output captured)',
    '```',
  ].join('\n');
}

/**
 * Parse `PI_CODING_GUARD_SHELL_TIMEOUT_SEC` (or a CLI `/coding-guard timeout <val>` arg).
 * Returns `0` when explicitly disabled (`0`, `off`, `false`, `none`), a clamped positive
 * integer in `[MIN_SHELL_TIMEOUT_SEC, MAX_SHELL_TIMEOUT_SEC]`, or `fallbackSec` when unset/invalid.
 */
export function parseShellTimeoutSetting(
  raw: unknown,
  fallbackSec: number = DEFAULT_SHELL_TIMEOUT_SEC,
): number {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (!clean || clean === 'default' || clean === 'auto') {
    return fallbackSec;
  }
  if (clean === '0' || clean === 'off' || clean === 'false' || clean === 'none' || clean === 'disable' || clean === 'disabled') {
    return 0;
  }
  const num = Number(clean);
  if (!Number.isFinite(num) || num < 0) {
    return fallbackSec;
  }
  if (num === 0) return 0;
  return Math.min(MAX_SHELL_TIMEOUT_SEC, Math.max(MIN_SHELL_TIMEOUT_SEC, Math.round(num)));
}

/**
 * Detect known slow package-install, native-build, or container commands that
 * legitimately require a higher default shell timeout tier.
 */
export function isSlowShellCommand(command: unknown): boolean {
  const cmd = String(command ?? '').trim();
  if (!cmd) return false;
  return SLOW_SHELL_COMMAND_RE.test(cmd);
}

/**
 * Compute the default timeout (in seconds) to inject into a `bash` / `powershell`
 * `tool_call` when the model omitted `timeout`. Returns `null` when disabled (`<= 0`).
 */
export function resolveShellCommandTimeoutSec({
  command = '',
  defaultTimeoutSec = DEFAULT_SHELL_TIMEOUT_SEC,
  slowTimeoutSec,
}: ResolveShellTimeoutOptions = {}): number | null {
  const base = Number(defaultTimeoutSec);
  if (!Number.isFinite(base) || base <= 0) return null;
  const clampedBase = Math.min(MAX_SHELL_TIMEOUT_SEC, Math.max(MIN_SHELL_TIMEOUT_SEC, Math.round(base)));

  if (!isSlowShellCommand(command)) {
    return clampedBase;
  }

  if (typeof slowTimeoutSec === 'number' && Number.isFinite(slowTimeoutSec) && slowTimeoutSec > 0) {
    return Math.min(MAX_SHELL_TIMEOUT_SEC, Math.max(clampedBase, Math.round(slowTimeoutSec)));
  }

  const scaledSlow = clampedBase < DEFAULT_SHELL_TIMEOUT_SEC
    ? Math.round(clampedBase * (DEFAULT_SLOW_SHELL_TIMEOUT_SEC / DEFAULT_SHELL_TIMEOUT_SEC))
    : DEFAULT_SLOW_SHELL_TIMEOUT_SEC;
  return Math.min(MAX_SHELL_TIMEOUT_SEC, Math.max(clampedBase, scaledSlow));
}

/**
 * Detect whether a failed `bash` / `powershell` tool result text indicates a timeout.
 */
export function isShellTimeoutError(rawText: unknown): boolean {
  const text = String(rawText ?? '');
  if (!text) return false;
  return SHELL_TIMEOUT_ERROR_RE.test(text);
}

/**
 * Build a concise diagnostic hint appended to timed-out `bash`/`powershell` tool errors
 * so local models inspect hangs/deadlocks instead of blindly re-running.
 */
export function buildShellTimeoutRescueNote(rawText: unknown): string {
  const text = String(rawText ?? '');
  if (!text || text.includes(TIMEOUT_RESCUE_MARKER)) return '';
  if (!isShellTimeoutError(text)) return '';
  return [
    '',
    `${TIMEOUT_RESCUE_MARKER}: Command timed out before exiting.`,
    'Check for hung tests/loops, unclosed timers/handles/sockets, interactive prompts waiting on stdin, or AbortSignal pre-aborted listener races before re-running (or pass an explicit `timeout` in seconds if this command legitimately needs longer).',
  ].join('\n');
}
