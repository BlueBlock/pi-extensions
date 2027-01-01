/**
 * Windows-safe Pi CLI resolution, child usage reporting, thinking-level flags,
 * process-tree termination, and shell verify runner for pi-worktree-bakeoff.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

// --- BEGIN SHARED SPAWN CORE ---
const MANAGED_PKG_SEGMENTS = ['@earendil-works', 'pi-coding-agent'] as const;
const SAFE_VERSION_PATTERN = /^[0-9A-Za-z._+-]+$/;
export const CHILD_RECURSION_ENV_KEY = 'PI_EXTENSION_CHILD';
export const VALID_THINKING_LEVELS = Object.freeze(['default', 'off', 'low', 'medium', 'high'] as const);
export type ThinkingLevel = (typeof VALID_THINKING_LEVELS)[number];

export interface PiSpawnSpec {
  command: string;
  argsPrefix: string[];
  envOverrides: Record<string, string>;
  usesCmd: boolean;
}

export interface ReportChildUsageOptions {
  kind?: string;
  modelSpec?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  note?: string;
}

export interface ResolvePiSpawnOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  execPath?: string;
  versions?: Partial<NodeJS.ProcessVersions> & { electron?: string };
  existsSync?: (p: fs.PathLike) => boolean;
  readFileSync?: (p: fs.PathOrFileDescriptor, encoding: BufferEncoding) => string;
}

export interface SpawnPiChildOptions {
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  versions?: Partial<NodeJS.ProcessVersions> & { electron?: string };
  spec?: PiSpawnSpec;
}

export function getModelExtensionArgs(modelSpec: unknown): string[] {
  const spec = String(modelSpec || '').trim().toLowerCase();
  if (spec.startsWith('llama.cpp/')) {
    return ['-e', 'builtin:llama.cpp'];
  }
  return [];
}

export function normalizeThinkingLevel(level: unknown): ThinkingLevel {
  const clean = String(level || '').trim().toLowerCase();
  return (VALID_THINKING_LEVELS as readonly string[]).includes(clean)
    ? (clean as ThinkingLevel)
    : 'default';
}

export function getThinkingArgs(level: unknown): string[] {
  const normalized = normalizeThinkingLevel(level);
  if (normalized === 'default') return [];
  return ['--thinking', normalized];
}

export function splitModelSpec(modelSpec: unknown): { provider: string; model: string } {
  const raw = String(modelSpec || '').trim();
  const idx = raw.indexOf('/');
  if (idx > 0) {
    return { provider: raw.slice(0, idx), model: raw.slice(idx + 1) };
  }
  return { provider: '', model: raw };
}

/**
 * Record completed child-process token usage into Pi's session usage ledger.
 * Supports both `pi.appendUsage({ kind, provider, model, usage, note })` and
 * `ctx.sessionManager.appendUsage(kind, provider, model, usage, note)`.
 */
export function reportChildUsage(
  pi: PiExtensionAPI | null | undefined,
  ctx: PiContext | null | undefined,
  {
    kind = 'extension-child',
    modelSpec = '',
    inputTokens = 0,
    outputTokens = 0,
    totalTokens = 0,
    cacheRead = 0,
    cacheWrite = 0,
    note = '',
  }: ReportChildUsageOptions = {},
): boolean {
  const input = Math.max(0, Number(inputTokens) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  const read = Math.max(0, Number(cacheRead) || 0);
  const write = Math.max(0, Number(cacheWrite) || 0);
  const total = Math.max(0, Number(totalTokens) || (input + output + read + write));
  if (total <= 0 && input <= 0 && output <= 0) return false;

  const { provider, model } = splitModelSpec(modelSpec);
  const usage: PiUsage = {
    input,
    output,
    cacheRead: read,
    cacheWrite: write,
    totalTokens: total,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };

  try {
    if (typeof pi?.appendUsage === 'function') {
      pi.appendUsage({ kind, provider, model, usage, note: note || undefined });
      return true;
    }
    if (typeof ctx?.sessionManager?.appendUsage === 'function') {
      ctx.sessionManager.appendUsage(kind, provider, model, usage, note || undefined);
      return true;
    }
  } catch {
    // Usage reporting is best-effort and must never disrupt extension execution.
  }
  return false;
}

function pickNodeRuntime(
  execPath: string,
  versions?: Partial<NodeJS.ProcessVersions> & { electron?: string },
): { command: string; envOverrides: Record<string, string> } {
  const execStr = String(execPath || '').trim();
  const base = (execStr.replace(/\\/g, '/').split('/').pop() || '').toLowerCase();
  if (base === 'node' || base === 'node.exe' || base === 'bun' || base === 'bun.exe') {
    return { command: execStr, envOverrides: {} };
  }
  if (versions?.electron && execStr) {
    return { command: execStr, envOverrides: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return { command: 'node', envOverrides: {} };
}

function mergeEnv(
  baseEnv: NodeJS.ProcessEnv | undefined,
  overrides: Record<string, string> | undefined,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...(baseEnv || {}) };
  if (!overrides) return merged;
  for (const [key, value] of Object.entries(overrides)) {
    const lower = key.toLowerCase();
    for (const existingKey of Object.keys(merged)) {
      if (existingKey.toLowerCase() === lower && existingKey !== key) {
        delete merged[existingKey];
      }
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * Resolve `{ command, argsPrefix, envOverrides, usesCmd }` for launching a child `pi` CLI.
 * Accepts injectable filesystem/env hooks for deterministic unit testing.
 */
export function resolvePiSpawnSpec({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  execPath = process.execPath,
  versions = process.versions,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
}: ResolvePiSpawnOptions = {}): PiSpawnSpec {
  const override = String(env?.PI_EXTENSION_SPAWN_BIN || '').trim();
  if (override) {
    return { command: override, argsPrefix: [], envOverrides: {}, usesCmd: false };
  }

  const runtime = pickNodeRuntime(execPath, versions);
  const agentDir = String(env?.PI_CODING_AGENT_DIR || '').trim() || path.join(homeDir, '.pi', 'agent');

  // 1. Prefer the managed Pi JS CLI directly (avoids pi.cmd + extra launcher hop).
  try {
    const installRoot = path.join(agentDir, 'install');
    const currentFile = path.join(installRoot, 'current-version');
    if (existsSync(currentFile)) {
      const version = String(readFileSync(currentFile, 'utf8') || '').trim();
      if (version && version !== '.' && version !== '..' && SAFE_VERSION_PATTERN.test(version)) {
        const pkgDir = path.join(installRoot, 'releases', version, 'node_modules', ...MANAGED_PKG_SEGMENTS);
        const pkgJsonPath = path.join(pkgDir, 'package.json');
        if (existsSync(pkgJsonPath)) {
          const pkg = JSON.parse(String(readFileSync(pkgJsonPath, 'utf8'))) as { bin?: string | { pi?: string } };
          const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pi;
          if (typeof binRel === 'string' && binRel.trim()) {
            const cliPath = path.resolve(pkgDir, binRel);
            const relCheck = path.relative(pkgDir, cliPath);
            if (!relCheck.startsWith('..') && !path.isAbsolute(relCheck) && existsSync(cliPath)) {
              return { command: runtime.command, argsPrefix: [cliPath], envOverrides: runtime.envOverrides, usesCmd: false };
            }
          }
        }
      }
    }
  } catch {
    // Fall through to launcher / PATH resolution.
  }

  // 2. Next prefer managed `pi-launcher.js` via Node/Electron-as-Node (still avoids cmd.exe).
  try {
    const launcherPath = path.join(agentDir, 'bin', 'pi-launcher.js');
    if (existsSync(launcherPath)) {
      return { command: runtime.command, argsPrefix: [launcherPath], envOverrides: runtime.envOverrides, usesCmd: false };
    }
  } catch {
    // Fall through.
  }

  // 3. Windows fallback: invoke `pi` via `cmd.exe /d /s /c` (safe because prompts go via stdin).
  if (platform === 'win32') {
    const comspec = String(env?.ComSpec || env?.COMSPEC || 'cmd.exe');
    return { command: comspec, argsPrefix: ['/d', '/s', '/c', 'pi'], envOverrides: {}, usesCmd: true };
  }

  return { command: 'pi', argsPrefix: [], envOverrides: {}, usesCmd: false };
}

/**
 * Terminate a child process and any grandchildren it spawned.
 * On Windows, `taskkill /PID <pid> /T /F` guarantees grandchild processes
 * (e.g. launcher hops or sub-shells) release handles immediately.
 */
export function killProcessTree(
  child: ChildProcess | null | undefined,
  { platform = process.platform }: { platform?: NodeJS.Platform } = {},
): Promise<void> {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }

    const pid = child.pid;
    if (platform === 'win32' && typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      }, () => {
        try { child.kill(); } catch {}
        resolve();
      });
      return;
    }

    try {
      if (platform !== 'win32' && typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // Ignore already-exited errors.
    }

    const forceTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          if (platform !== 'win32' && typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          } else {
            child.kill('SIGKILL');
          }
        }
      } catch {
        // Ignore.
      }
      resolve();
    }, 1500);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    child.once('close', () => {
      clearTimeout(forceTimer);
      resolve();
    });
  });
}

export function spawnPiChild({
  args,
  cwd,
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  versions = process.versions,
  spec,
}: SpawnPiChildOptions = {}): { child: ChildProcess; spec: PiSpawnSpec } {
  const resolved = spec || resolvePiSpawnSpec({ platform, env, execPath, versions });
  const fullArgs = [...resolved.argsPrefix, ...(args || [])];
  const childEnv = mergeEnv(env, {
    ...(resolved.envOverrides || {}),
    [CHILD_RECURSION_ENV_KEY]: '1',
  });
  const child = spawn(resolved.command, fullArgs, {
    cwd,
    env: childEnv,
    windowsHide: true,
    detached: platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { child, spec: resolved };
}
// --- END SHARED SPAWN CORE ---

export interface ShellVerifyOptions {
  command?: string;
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputChars?: number;
  platform?: NodeJS.Platform;
  onChild?: (child: ChildProcess | null) => void;
}

export interface ShellVerifyResult {
  status: 'skipped' | 'passed' | 'failed' | 'cancelled' | 'timeout';
  exitCode: number | null;
  durationMs: number;
  output: string;
}

/**
 * Run a user-supplied verification/test shell command inside an isolated
 * contender worktree with timeout, abort support, and bounded output capture.
 */
export function runShellVerify({
  command,
  cwd,
  signal,
  timeoutMs = 120_000,
  maxOutputChars = 4000,
  platform = process.platform,
  onChild = () => {},
}: ShellVerifyOptions = {}): Promise<ShellVerifyResult> {
  return new Promise((resolve) => {
    const cmdText = String(command || '').trim();
    if (!cmdText) {
      resolve({ status: 'skipped', exitCode: null, durationMs: 0, output: '' });
      return;
    }

    const startedAt = Date.now();
    let settled = false;
    let output = '';

    const shellCmd = platform === 'win32'
      ? (process.env.ComSpec || 'cmd.exe')
      : '/bin/sh';
    const shellArgs = platform === 'win32'
      ? ['/d', '/s', '/c', `"${cmdText}"`]
      : ['-lc', cmdText];

    let child: ChildProcess;
    try {
      child = spawn(shellCmd, shellArgs, {
        cwd,
        env: { ...process.env },
        windowsHide: true,
        windowsVerbatimArguments: platform === 'win32',
        detached: platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error || 'Failed to spawn verify command');
      resolve({
        status: 'failed',
        exitCode: -1,
        durationMs: 0,
        output: msg.slice(0, maxOutputChars),
      });
      return;
    }

    onChild(child);

    const appendTail = (chunk: Buffer | string) => {
      output += chunk.toString('utf8');
      if (output.length > maxOutputChars * 2) {
        output = output.slice(-maxOutputChars * 2);
      }
    };

    const finish = (status: ShellVerifyResult['status'], exitCode: number | null, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      onChild(null);
      const combined = extra ? `${output}\n${extra}`.trim() : output.trim();
      const tail = combined.length > maxOutputChars
        ? `…[truncated]\n${combined.slice(-maxOutputChars)}`
        : combined;
      resolve({
        status,
        exitCode,
        durationMs: Math.max(0, Date.now() - startedAt),
        output: tail,
      });
    };

    const onAbort = () => {
      void killProcessTree(child, { platform }).finally(() => {
        finish('cancelled', null, 'Verification cancelled.');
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
      void killProcessTree(child, { platform }).finally(() => {
        finish('timeout', null, `Verification timed out after ${Math.round(timeoutMs / 1000)}s.`);
      });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.on('data', appendTail);
    child.stderr?.on('data', appendTail);
    child.on('error', (err) => finish('failed', -1, err?.message || 'Verify command error'));
    child.on('close', (code) => {
      finish(code === 0 ? 'passed' : 'failed', typeof code === 'number' ? code : -1);
    });
  });
}
