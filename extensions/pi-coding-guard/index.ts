/**
 * pi-coding-guard — Zero-prompt-token coding reliability guard for Pi & PiChamber.
 *
 * - Zero LLM tools, zero system-prompt hooks, zero rail panels (fits PiChamber's
 *   4-panel rail alongside the other extensions with zero overflow).
 * - Default shell timeout injection (`tool_call` on `bash`/`powershell` when omitted:
 *   90s normal / 240s slow builds) + timeout diagnostic rescue hint (`tool_result`).
 * - Edit-mismatch nearest-lines rescue (`tool_result` on `edit` errors).
 * - KV-cache-friendly noisy shell output compactor (`tool_result` on `bash`/`powershell`).
 * - Deterministic `agent_before_settle` verify gate (opt-in via `/coding-guard verify on`
 *   or `.pi/verify.json`, capped at 2 consecutive retries per user turn).
 */

import {
  DEFAULT_COMPACT_THRESHOLD_CHARS,
  DEFAULT_MAX_VERIFY_RETRIES,
  DEFAULT_SHELL_TIMEOUT_SEC,
  DEFAULT_VERIFY_TIMEOUT_SEC,
  buildEditRescueNote,
  buildShellTimeoutRescueNote,
  compactShellOutput,
  formatVerifyFailureMessage,
  parseShellTimeoutSetting,
  resolveShellCommandTimeoutSec,
  resolveVerifyConfig,
  runVerifyShellCommand,
} from './lib/guard.ts';
import type {
  BuildEditRescueOptions,
  EditToolInput,
  RunVerifyOptions,
  ShellToolInput,
  VerifyConfig,
  VerifyRunResult,
} from './lib/guard.ts';

export const CONTROL_ID = 'coding-guard';
export const STATUS_KEY = 'coding-guard';

const SHELL_TOOLS = new Set(['bash', 'powershell']);
const MUTATING_TOOLS = new Set(['edit', 'write']);

export interface CodingGuardExtensionOptions {
  resolveVerify?: (cwd?: string) => Promise<VerifyConfig>;
  runVerify?: (opts: RunVerifyOptions) => Promise<VerifyRunResult>;
  buildRescue?: (opts: BuildEditRescueOptions) => Promise<string>;
  compactThresholdChars?: number;
  defaultVerifyEnabled?: boolean;
  defaultShellTimeoutSec?: number;
}

type VerifyStatus = 'idle' | 'passed' | 'failed';

interface CodingGuardState {
  editRescueEnabled: boolean;
  compactLogsEnabled: boolean;
  shellTimeoutSec: number;
  verifyEnabled: boolean;
  verifyCommand: string;
  verifySource: string;
  verifyTimeoutSec: number;
  maxVerifyRetries: number;
  hadFileMutation: boolean;
  verifyRetryStreak: number;
  editRescuesApplied: number;
  logsCompacted: number;
  charsSaved: number;
  shellTimeoutsInjected: number;
  timeoutRescuesApplied: number;
  verifyRuns: number;
  verifyFailuresCaught: number;
  lastVerifyStatus: VerifyStatus;
}

interface InputEvent {
  source?: string;
}

interface ToolCallEvent {
  toolName?: string;
  input?: ShellToolInput;
}

interface ToolResultEvent {
  toolName?: string;
  isError?: boolean;
  input?: EditToolInput;
  content?: PiContentBlock[];
}

interface AgentBeforeSettleEvent {
  entries?: unknown[];
}

interface TrackedVerifyOptions {
  command: string;
  cwd: string;
  timeoutSec: number;
  parentSignal?: AbortSignal;
}

function getPiChamber(): PiChamberAPI | null {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

function getFirstTextBlock(content: readonly PiContentBlock[] | undefined): { index: number; text: string } {
  if (!Array.isArray(content)) return { index: -1, text: '' };
  const idx = content.findIndex((b) => b && b.type === 'text' && typeof b.text === 'string');
  if (idx < 0) return { index: -1, text: '' };
  const text = content[idx]?.text;
  return { index: idx, text: typeof text === 'string' ? text : '' };
}

export function createCodingGuardExtension({
  resolveVerify = resolveVerifyConfig,
  runVerify = runVerifyShellCommand,
  buildRescue = buildEditRescueNote,
  compactThresholdChars = DEFAULT_COMPACT_THRESHOLD_CHARS,
  defaultVerifyEnabled = undefined,
  defaultShellTimeoutSec = undefined,
}: CodingGuardExtensionOptions = {}): (pi: PiExtensionAPI) => void {
  return function codingGuardExtension(pi: PiExtensionAPI): void {
    if (process.env.PI_EXTENSION_CHILD === '1') return;

    const resolveInitialShellTimeout = (): number => {
      if (typeof defaultShellTimeoutSec === 'number') {
        return parseShellTimeoutSetting(defaultShellTimeoutSec, DEFAULT_SHELL_TIMEOUT_SEC);
      }
      return parseShellTimeoutSetting(process.env.PI_CODING_GUARD_SHELL_TIMEOUT_SEC, DEFAULT_SHELL_TIMEOUT_SEC);
    };

    const state: CodingGuardState = {
      editRescueEnabled: true,
      compactLogsEnabled: true,
      shellTimeoutSec: resolveInitialShellTimeout(),
      verifyEnabled: false,
      verifyCommand: '',
      verifySource: 'none',
      verifyTimeoutSec: DEFAULT_VERIFY_TIMEOUT_SEC,
      maxVerifyRetries: DEFAULT_MAX_VERIFY_RETRIES,
      hadFileMutation: false,
      verifyRetryStreak: 0,
      editRescuesApplied: 0,
      logsCompacted: 0,
      charsSaved: 0,
      shellTimeoutsInjected: 0,
      timeoutRescuesApplied: 0,
      verifyRuns: 0,
      verifyFailuresCaught: 0,
      lastVerifyStatus: 'idle',
    };

    let activeCtx: PiContext | null = null;
    const activeVerifyControllers = new Set<AbortController>();

    const abortActiveVerifies = (): void => {
      for (const ctrl of activeVerifyControllers) {
        try { ctrl.abort(new Error('session_shutdown')); } catch {}
      }
      activeVerifyControllers.clear();
    };

    const executeTrackedVerify = async ({
      command,
      cwd,
      timeoutSec,
      parentSignal,
    }: TrackedVerifyOptions): Promise<VerifyRunResult> => {
      const ctrl = new AbortController();
      activeVerifyControllers.add(ctrl);
      const onParentAbort = (): void => {
        try { ctrl.abort(parentSignal?.reason || new Error('aborted')); } catch {}
      };
      if (parentSignal) {
        if (parentSignal.aborted) onParentAbort();
        else parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
      try {
        return await runVerify({
          command,
          cwd,
          timeoutSec,
          signal: ctrl.signal,
        });
      } finally {
        if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
        activeVerifyControllers.delete(ctrl);
      }
    };

    const ensureVerifyCommand = async (ctx: PiContext | null): Promise<string> => {
      if (state.verifyCommand) return state.verifyCommand;
      const detected = await resolveVerify(ctx?.cwd || process.cwd());
      state.verifyCommand = detected.command || '';
      state.verifySource = detected.source || 'none';
      state.verifyTimeoutSec = detected.timeoutSec || DEFAULT_VERIFY_TIMEOUT_SEC;
      state.maxVerifyRetries = detected.maxRetries || DEFAULT_MAX_VERIFY_RETRIES;
      return state.verifyCommand;
    };

    const syncUi = async (ctx: PiContext | null): Promise<void> => {
      const targetCtx = ctx || activeCtx;
      if (!targetCtx) return;

      const cliLabel = state.verifyEnabled && state.verifyCommand
        ? `Guard: verify ON (${state.lastVerifyStatus})`
        : undefined;
      try {
        targetCtx.ui?.setStatus?.(STATUS_KEY, cliLabel);
      } catch {}

      const pichamber = getPiChamber();
      if (!pichamber?.control) return;

      const label = state.verifyEnabled && state.verifyCommand
        ? (state.lastVerifyStatus === 'failed' ? 'Guard: Verify Fail' : 'Guard: Verify On')
        : 'Guard';

      try {
        await pichamber.control(targetCtx, {
          id: CONTROL_ID,
          kind: 'menu',
          label,
          icon: 'shield-check',
          description: state.verifyEnabled && state.verifyCommand
            ? `Verify gate ON (${state.verifyCommand}) · Shell timeout ${state.shellTimeoutSec > 0 ? `${state.shellTimeoutSec}s` : 'OFF'} · Edit rescue ${state.editRescueEnabled ? 'ON' : 'OFF'}`
            : `Shell timeout ${state.shellTimeoutSec > 0 ? `${state.shellTimeoutSec}s` : 'OFF'} · Edit rescue ${state.editRescueEnabled ? 'ON' : 'OFF'} · Log compact ${state.compactLogsEnabled ? 'ON' : 'OFF'} · Verify gate OFF`,
          items: [
            {
              id: 'toggle-verify',
              label: state.verifyEnabled ? 'Disable Verify Gate' : 'Enable Verify Gate',
              description: state.verifyCommand
                ? `Run "${state.verifyCommand}" before agent settles after edits`
                : 'No verify command detected (add .pi/verify.json)',
              command: 'coding-guard-verify-toggle',
              disabled: !state.verifyCommand,
            },
            {
              id: 'run-verify',
              label: 'Run Verify Now',
              description: state.verifyCommand || 'No verify command configured',
              command: 'coding-guard-run',
              disabled: !state.verifyCommand,
            },
            { separator: true },
            {
              id: 'status',
              label: 'Show Guard Stats',
              description: `Rescues: ${state.editRescuesApplied} · Compacted: ${state.logsCompacted} · Timeouts: ${state.shellTimeoutsInjected}`,
              command: 'coding-guard',
            },
          ],
        });
      } catch {}
    };

    const resetSession = async (ctx: PiContext | null): Promise<void> => {
      activeCtx = ctx || activeCtx;
      state.hadFileMutation = false;
      state.verifyRetryStreak = 0;
      state.editRescuesApplied = 0;
      state.logsCompacted = 0;
      state.charsSaved = 0;
      state.shellTimeoutsInjected = 0;
      state.timeoutRescuesApplied = 0;
      state.verifyRuns = 0;
      state.verifyFailuresCaught = 0;
      state.lastVerifyStatus = 'idle';
      state.shellTimeoutSec = resolveInitialShellTimeout();

      const detected = await resolveVerify(ctx?.cwd || process.cwd());
      state.verifyCommand = detected.command || '';
      state.verifySource = detected.source || 'none';
      state.verifyTimeoutSec = detected.timeoutSec || DEFAULT_VERIFY_TIMEOUT_SEC;
      state.maxVerifyRetries = detected.maxRetries || DEFAULT_MAX_VERIFY_RETRIES;
      const envForce = String(process.env.PI_CODING_GUARD_VERIFY ?? '').trim().toLowerCase();
      if (typeof defaultVerifyEnabled === 'boolean') {
        state.verifyEnabled = defaultVerifyEnabled && Boolean(state.verifyCommand);
      } else if (envForce === '1' || envForce === 'true' || envForce === 'on') {
        state.verifyEnabled = Boolean(state.verifyCommand);
      } else if (envForce === '0' || envForce === 'false' || envForce === 'off') {
        state.verifyEnabled = false;
      } else {
        state.verifyEnabled = Boolean(detected.enabled && detected.command);
      }

      await syncUi(ctx);
    };

    pi.on('session_start', async (_event: unknown, ctx: PiContext) => {
      await resetSession(ctx);
    });

    pi.on('session_shutdown', () => {
      abortActiveVerifies();
      state.hadFileMutation = false;
      state.verifyRetryStreak = 0;
      activeCtx = null;
    });

    pi.on('input', (event: InputEvent | undefined) => {
      if (event && event.source !== 'extension') {
        state.verifyRetryStreak = 0;
      }
    });

    pi.on('tool_call', (event: ToolCallEvent | undefined) => {
      try {
        if (!event || state.shellTimeoutSec <= 0) return undefined;
        const toolName = String(event.toolName || '').toLowerCase();
        if (!SHELL_TOOLS.has(toolName)) return undefined;
        if (!event.input || typeof event.input !== 'object' || !Object.isExtensible(event.input)) {
          return undefined;
        }
        // Preserve any explicit timeout already supplied by the model or user.
        if (event.input.timeout !== undefined && event.input.timeout !== null) {
          return undefined;
        }
        const injected = resolveShellCommandTimeoutSec({
          command: event.input.command,
          defaultTimeoutSec: state.shellTimeoutSec,
        });
        if (injected !== null) {
          event.input.timeout = injected;
          state.shellTimeoutsInjected += 1;
        }
      } catch {
        // Never throw from tool_call (Pi treats tool_call exceptions as fail-safe blocks).
      }
      return undefined;
    });

    pi.on('tool_result', async (event: ToolResultEvent | undefined, ctx: PiContext) => {
      activeCtx = ctx || activeCtx;
      if (!event) return undefined;
      const toolName = String(event.toolName || '').toLowerCase();

      if (MUTATING_TOOLS.has(toolName) && !event.isError) {
        state.hadFileMutation = true;
      }

      // 1. Edit-mismatch nearest-lines rescue.
      if (state.editRescueEnabled && toolName === 'edit' && event.isError) {
        const note = await buildRescue({
          cwd: ctx?.cwd || process.cwd(),
          toolInput: event.input,
        });
        if (note) {
          state.editRescuesApplied += 1;
          const baseContent: PiContentBlock[] = Array.isArray(event.content)
            ? event.content.map((b) => ({ ...b }))
            : [];
          const firstText = getFirstTextBlock(baseContent);
          if (firstText.index >= 0) {
            baseContent[firstText.index] = { ...baseContent[firstText.index], text: `${firstText.text}${note}` };
          } else {
            baseContent.push({ type: 'text', text: note.trimStart() });
          }
          return { content: baseContent };
        }
      }

      // 2. Shell output compaction + timeout rescue hint.
      if (SHELL_TOOLS.has(toolName) && Array.isArray(event.content)) {
        const firstText = getFirstTextBlock(event.content);
        if (firstText.index >= 0) {
          let nextText = firstText.text;
          let modified = false;

          if (state.compactLogsEnabled && nextText.length > compactThresholdChars) {
            const res = compactShellOutput(nextText, { thresholdChars: compactThresholdChars });
            if (res.compacted) {
              state.logsCompacted += 1;
              state.charsSaved += res.savedChars;
              nextText = res.text;
              modified = true;
            }
          }

          if (event.isError) {
            const timeoutNote = buildShellTimeoutRescueNote(nextText);
            if (timeoutNote) {
              state.timeoutRescuesApplied += 1;
              nextText = `${nextText}${timeoutNote}`;
              modified = true;
            }
          }

          if (modified) {
            const nextContent = event.content.map((b, idx) => (idx === firstText.index ? { ...b, text: nextText } : b));
            return { content: nextContent };
          }
        }
      }

      return undefined;
    });

    pi.on('agent_before_settle', async (event: AgentBeforeSettleEvent | undefined, ctx: PiContext) => {
      activeCtx = ctx || activeCtx;
      if (!state.verifyEnabled || !state.verifyCommand || !state.hadFileMutation) {
        return undefined;
      }
      if (state.verifyRetryStreak >= state.maxVerifyRetries) {
        state.hadFileMutation = false;
        return undefined;
      }

      state.verifyRuns += 1;
      const result = await executeTrackedVerify({
        command: state.verifyCommand,
        cwd: ctx?.cwd || process.cwd(),
        timeoutSec: state.verifyTimeoutSec,
        parentSignal: ctx?.signal,
      });

      if (result.aborted) {
        return undefined;
      }

      if (result.passed) {
        state.hadFileMutation = false;
        state.verifyRetryStreak = 0;
        state.lastVerifyStatus = 'passed';
        await syncUi(ctx);
        return undefined;
      }

      state.verifyRetryStreak += 1;
      state.verifyFailuresCaught += 1;
      state.lastVerifyStatus = 'failed';
      await syncUi(ctx);

      const content = formatVerifyFailureMessage({
        command: state.verifyCommand,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        output: result.output,
        attempt: state.verifyRetryStreak,
        maxRetries: state.maxVerifyRetries,
      });

      return {
        entries: [
          ...(Array.isArray(event?.entries) ? event.entries : []),
          {
            type: 'custom_message',
            customType: 'pi-coding-guard',
            content,
            display: true,
          },
        ],
        continue: true,
      };
    });

    const formatStatus = (): string => [
      `pi-coding-guard: editRescue=${state.editRescueEnabled ? 'ON' : 'OFF'} · compactLogs=${state.compactLogsEnabled ? 'ON' : 'OFF'} · shellTimeout=${state.shellTimeoutSec > 0 ? `${state.shellTimeoutSec}s` : 'OFF'} · verifyGate=${state.verifyEnabled ? 'ON' : 'OFF'}`,
      `Verify cmd (${state.verifySource}): ${state.verifyCommand || '(none)'} · last=${state.lastVerifyStatus}`,
      `Session stats: editRescues=${state.editRescuesApplied} · logsCompacted=${state.logsCompacted} (${Math.round(state.charsSaved / 1024)} KB saved) · timeoutsInjected=${state.shellTimeoutsInjected} (${state.timeoutRescuesApplied} timeout hints) · verifyRuns=${state.verifyRuns} (${state.verifyFailuresCaught} failures caught)`,
    ].join('\n');

    pi.registerCommand('coding-guard', {
      description: 'Inspect or configure pi-coding-guard (/coding-guard [status|verify on|verify off|rescue on|rescue off|compact on|compact off|timeout <sec|off|default>|run])',
      handler: async (args: string, ctx: PiContext) => {
        activeCtx = ctx || activeCtx;
        const parts = String(args || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
        const sub = parts[0] || 'status';
        const val = parts[1] || '';

        if (sub === 'timeout') {
          if (!val) {
            activeCtx?.ui?.notify?.(formatStatus(), 'info');
            return;
          }
          const isExplicitDisable = val === '0' || val === 'off' || val === 'false' || val === 'none' || val === 'disable' || val === 'disabled';
          const isDefault = val === 'default' || val === 'auto';
          const num = Number(val);
          if (!isExplicitDisable && !isDefault && (!Number.isFinite(num) || num < 0)) {
            activeCtx?.ui?.notify?.(`Invalid timeout "${val}". Use seconds (5-3600), "off", or "default".`, 'warning');
            return;
          }
          state.shellTimeoutSec = parseShellTimeoutSetting(val, DEFAULT_SHELL_TIMEOUT_SEC);
          await syncUi(activeCtx);
          activeCtx?.ui?.notify?.(formatStatus(), 'info');
          return;
        }

        if (sub === 'verify') {
          if (val === 'on') {
            await ensureVerifyCommand(activeCtx);
            if (!state.verifyCommand) {
              activeCtx?.ui?.notify?.('No verify command detected. Create .pi/verify.json with {"command": "..."}.', 'warning');
              return;
            }
            state.verifyEnabled = true;
          } else if (val === 'off') {
            state.verifyEnabled = false;
          } else {
            await ensureVerifyCommand(activeCtx);
            state.verifyEnabled = Boolean(state.verifyCommand) ? !state.verifyEnabled : false;
          }
          await syncUi(activeCtx);
          activeCtx?.ui?.notify?.(formatStatus(), 'info');
          return;
        }

        if (sub === 'rescue') {
          state.editRescueEnabled = val === 'off' ? false : (val === 'on' ? true : !state.editRescueEnabled);
          await syncUi(activeCtx);
          activeCtx?.ui?.notify?.(formatStatus(), 'info');
          return;
        }

        if (sub === 'compact') {
          state.compactLogsEnabled = val === 'off' ? false : (val === 'on' ? true : !state.compactLogsEnabled);
          await syncUi(activeCtx);
          activeCtx?.ui?.notify?.(formatStatus(), 'info');
          return;
        }

        if (sub === 'run') {
          await ensureVerifyCommand(activeCtx);
          if (!state.verifyCommand) {
            activeCtx?.ui?.notify?.('No verify command detected.', 'warning');
            return;
          }
          const res = await executeTrackedVerify({
            command: state.verifyCommand,
            cwd: activeCtx?.cwd || process.cwd(),
            timeoutSec: state.verifyTimeoutSec,
            parentSignal: activeCtx?.signal,
          });
          if (res.aborted) return;
          state.lastVerifyStatus = res.passed ? 'passed' : 'failed';
          await syncUi(activeCtx);
          activeCtx?.ui?.notify?.(
            res.passed
              ? `Verify passed in ${(res.durationMs / 1000).toFixed(1)}s: ${state.verifyCommand}`
              : `Verify failed (exit ${res.exitCode}):\n${res.output.slice(0, 600)}`,
            res.passed ? 'info' : 'warning',
          );
          return;
        }

        activeCtx?.ui?.notify?.(formatStatus(), 'info');
      },
    });

    pi.registerCommand('coding-guard-verify-toggle', {
      description: 'Toggle deterministic agent_before_settle verify gate on/off',
      handler: async (_args: string, ctx: PiContext) => {
        activeCtx = ctx || activeCtx;
        await ensureVerifyCommand(activeCtx);
        if (!state.verifyCommand) {
          activeCtx?.ui?.notify?.('No verify command detected. Add .pi/verify.json.', 'warning');
          return;
        }
        state.verifyEnabled = !state.verifyEnabled;
        await syncUi(activeCtx);
        activeCtx?.ui?.notify?.(`Verify gate ${state.verifyEnabled ? 'enabled' : 'disabled'} (${state.verifyCommand}).`, 'info');
      },
    });

    pi.registerCommand('coding-guard-run', {
      description: 'Run the detected/configured project verify command immediately',
      handler: async (_args: string, ctx: PiContext) => {
        activeCtx = ctx || activeCtx;
        await ensureVerifyCommand(activeCtx);
        if (!state.verifyCommand) {
          activeCtx?.ui?.notify?.('No verify command configured.', 'warning');
          return;
        }
        const res = await executeTrackedVerify({
          command: state.verifyCommand,
          cwd: activeCtx?.cwd || process.cwd(),
          timeoutSec: state.verifyTimeoutSec,
          parentSignal: activeCtx?.signal,
        });
        if (res.aborted) return;
        state.lastVerifyStatus = res.passed ? 'passed' : 'failed';
        await syncUi(activeCtx);
        activeCtx?.ui?.notify?.(
          res.passed
            ? `Verify passed (${(res.durationMs / 1000).toFixed(1)}s): ${state.verifyCommand}`
            : `Verify failed (exit ${res.exitCode}):\n${res.output.slice(0, 600)}`,
          res.passed ? 'info' : 'warning',
        );
      },
    });
  };
}

export default createCodingGuardExtension();
