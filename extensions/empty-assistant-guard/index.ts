/**
 * empty-assistant-guard for Pi CLI and PiChamber.
 *
 * Lean port of OpenCode's `empty-assistant-guard` plugin:
 * - Zero prompt token overhead (registers no LLM tools or system-prompt hooks).
 * - Strips empty 0-token / unknown-finish assistant turns (and empty error/aborted
 *   shells) from outgoing `context` messages so stale empty turns never poison or
 *   drop KV cache on local engines.
 * - Distinguishes `stopReason: 'error' | 'aborted'` / `errorMessage` turns from
 *   local-model empty-finish spins so transient API/network errors do not trigger
 *   misleading spin-loop aborts.
 * - Conservatively detects lone control/template tokens (`<|im_end|>`, `<|eot_id|>`,
 *   `</s>`, empty `<think></think>`) with low output token counts (<= 4) and no tool calls.
 * - Notifies and calls `ctx.abort()` after 2 consecutive empty assistant spin turns.
 * - Provides a zero-prompt-token `/empty-guard` status command.
 */

export const EMPTY_STREAK_ABORT = 2;
export const MAX_SHELL_OUTPUT_TOKENS = 4;
export const NOTICE =
  'empty-assistant-guard: the local model returned empty turns (finish=unknown / 0 tokens). I stopped the loop so this chat does not spin. Send another message to continue. Do not /compact while it is spinning.';

const STRAY_CONTROL_TOKEN_RE = /<\|(?:im_end|im_start|eot_id|end_of_text|begin_of_text|endoftext|end|assistant|return|channel)\|>|<\/?s>|<end_of_turn>|<start_of_turn>|\[\/INST\]|\[END\]/gi;
const EMPTY_THINK_TAG_RE = /<(?:think|thinking|thought)>\s*<\/(?:think|thinking|thought)>/gi;

export interface GuardUsageLike {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
}

export interface GuardContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  reasoning?: string;
  name?: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface GuardMessageInfo {
  role?: string;
  stopReason?: string;
  finish?: string;
  rawStopReason?: string;
  errorMessage?: string;
  usage?: GuardUsageLike;
  tokens?: GuardUsageLike;
  [key: string]: unknown;
}

export interface GuardMessageLike extends GuardMessageInfo {
  info?: GuardMessageInfo;
  content?: string | GuardContentBlock[];
  parts?: GuardContentBlock[];
}

export interface EmptyAssistantGuardOptions {
  abortThreshold?: number;
}

interface UsageNumbers {
  inputTok: number;
  outputTok: number;
  reasoningTok: number;
}

interface InspectedAssistantContent {
  info: GuardMessageInfo;
  blocks: GuardContentBlock[];
  inputTok: number;
  outputTok: number;
  reasoningTok: number;
  hasTool: boolean;
  hasNonTextBlock: boolean;
  trimmedText: string;
  isShellText: boolean;
  hasMeaningfulText: boolean;
  hasMeaningfulThinking: boolean;
}

interface TurnEndEvent {
  message?: GuardMessageLike;
}

interface ContextEvent {
  messages?: GuardMessageLike[];
}

function getMessageInfo(msg: GuardMessageLike | null | undefined): GuardMessageInfo | null {
  if (!msg || typeof msg !== 'object') return null;
  return msg.info && typeof msg.info === 'object' ? msg.info : msg;
}

function getMessageBlocks(msg: GuardMessageLike | null | undefined): GuardContentBlock[] {
  if (!msg || typeof msg !== 'object') return [];
  return Array.isArray(msg.content)
    ? msg.content
    : (Array.isArray(msg.parts) ? msg.parts : []);
}

function getUsageNumbers(info: GuardMessageInfo | null | undefined): UsageNumbers {
  const usage: GuardUsageLike = info?.usage && typeof info.usage === 'object'
    ? info.usage
    : (info?.tokens && typeof info.tokens === 'object' ? info.tokens : {});
  return {
    inputTok: Number(usage.input || 0),
    outputTok: Number(usage.output || 0),
    reasoningTok: Number(usage.reasoning || 0),
  };
}

/**
 * Returns true if `text` consists exclusively of whitespace, stray model
 * template/control tokens, and/or empty `<think></think>` wrappers.
 */
export function isStrayEmptyShellText(text: string | null | undefined): boolean {
  let remaining = String(text || '');
  if (!remaining.trim()) return true;
  let prev: string;
  do {
    prev = remaining;
    remaining = remaining
      .replace(EMPTY_THINK_TAG_RE, '')
      .replace(STRAY_CONTROL_TOKEN_RE, '')
      .trim();
  } while (remaining !== prev);
  return remaining.length === 0;
}

export function isErrorOrAbortedAssistant(msg: GuardMessageLike | null | undefined): boolean {
  const info = getMessageInfo(msg);
  if (!info || info.role !== 'assistant') return false;
  const stop = info.stopReason ?? info.finish;
  if (stop === 'error' || stop === 'aborted') return true;
  if (String(info.errorMessage || '').trim().length > 0) return true;
  return false;
}

function inspectAssistantContent(msg: GuardMessageLike | null | undefined): InspectedAssistantContent | null {
  const info = getMessageInfo(msg);
  if (!info || info.role !== 'assistant') return null;
  const blocks = getMessageBlocks(msg);
  const { inputTok, outputTok, reasoningTok } = getUsageNumbers(info);

  const hasTool = blocks.some(
    (b) => b && (
      b.type === 'toolCall'
      || b.type === 'tool'
      || b.type === 'tool-call'
      || b.type === 'tool_use'
      || b.type === 'tool-invocation'
    ),
  );

  const hasNonTextBlock = blocks.some(
    (b) => b && b.type !== 'text' && b.type !== 'thinking' && b.type !== 'reasoning',
  );

  const rawText = blocks
    .filter((b) => b && b.type === 'text')
    .map((b) => String(b.text || ''))
    .join('');
  const trimmedText = rawText.trim();
  const isShellText = trimmedText.length === 0
    || (outputTok <= MAX_SHELL_OUTPUT_TOKENS && isStrayEmptyShellText(trimmedText));
  const hasMeaningfulText = trimmedText.length > 0 && !isShellText;

  const hasThinking = blocks.some(
    (b) => b && (b.type === 'thinking' || b.type === 'reasoning')
      && String(b.thinking ?? b.text ?? b.reasoning ?? '').trim().length > 0,
  );
  const hasMeaningfulThinking = hasThinking && (reasoningTok > 0 || outputTok > 0);

  return {
    info,
    blocks,
    inputTok,
    outputTok,
    reasoningTok,
    hasTool,
    hasNonTextBlock,
    trimmedText,
    isShellText,
    hasMeaningfulText,
    hasMeaningfulThinking,
  };
}

/**
 * Returns true for empty assistant turns produced by an API/network error or
 * user abort (`stopReason: 'error' | 'aborted'` or `errorMessage` present).
 * Safe to strip from outgoing context, but must NOT count toward local spin-loop aborts.
 */
export function isEmptyErrorShell(msg: GuardMessageLike | null | undefined): boolean {
  if (!isErrorOrAbortedAssistant(msg)) return false;
  const inspected = inspectAssistantContent(msg);
  if (!inspected) return false;
  return !inspected.hasMeaningfulText
    && !inspected.hasTool
    && !inspected.hasNonTextBlock
    && !inspected.hasMeaningfulThinking;
}

/**
 * Returns true for genuine local-model empty-finish spin turns (0-token,
 * `stopReason: 'unknown'`, or lone stray control/empty-`<think>` shell).
 * Explicitly excludes `stopReason: 'error' | 'aborted'` / `errorMessage` turns.
 */
export function isEmptyAssistant(msg: GuardMessageLike | null | undefined): boolean {
  if (isErrorOrAbortedAssistant(msg)) return false;
  const inspected = inspectAssistantContent(msg);
  if (!inspected) return false;

  if (
    inspected.hasMeaningfulText
    || inspected.hasTool
    || inspected.hasNonTextBlock
    || inspected.hasMeaningfulThinking
  ) {
    return false;
  }

  if (inspected.blocks.length === 0) return true;
  if (inspected.inputTok === 0 && inspected.outputTok === 0) return true;
  if (inspected.isShellText && inspected.outputTok <= MAX_SHELL_OUTPUT_TOKENS) {
    return true;
  }

  const stop = inspected.info.stopReason ?? inspected.info.finish;
  if (stop === 'unknown' || inspected.info.rawStopReason === 'unknown') return true;
  return false;
}

export function countTrailingEmptyAssistants(messages: readonly GuardMessageLike[] | null | undefined): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let streak = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    const role = msg?.info?.role ?? msg?.role;
    if (role !== 'assistant') break;
    if (isEmptyAssistant(msg)) streak += 1;
    else break;
  }
  return streak;
}

export function createEmptyAssistantGuard(
  { abortThreshold = EMPTY_STREAK_ABORT }: EmptyAssistantGuardOptions = {},
): (pi: PiExtensionAPI) => void {
  return function emptyAssistantGuardExtension(pi: PiExtensionAPI): void {
    let consecutiveEmpty = 0;
    let abortedRun = false;
    let strippedTotal = 0;
    let lastContextStripped = 0;
    let emptyTurnsDetected = 0;
    let errorShellsDetected = 0;
    let abortsTriggered = 0;

    function resetRunState(): void {
      consecutiveEmpty = 0;
      abortedRun = false;
    }

    function resetSessionState(): void {
      resetRunState();
      strippedTotal = 0;
      lastContextStripped = 0;
      emptyTurnsDetected = 0;
      errorShellsDetected = 0;
      abortsTriggered = 0;
    }

    function stopLoop(ctx: PiContext | null | undefined): void {
      if (abortedRun) return;
      abortedRun = true;
      abortsTriggered += 1;
      try {
        ctx?.ui?.notify?.(NOTICE, 'warning');
      } catch {
        // Non-fatal in headless sessions.
      }
      try {
        ctx?.abort?.();
      } catch {
        // Non-fatal if session is already idle/disposed.
      }
    }

    pi.on('session_start', resetSessionState);
    pi.on('session_shutdown', resetSessionState);
    pi.on('agent_start', resetRunState);

    pi.on('turn_end', (event: TurnEndEvent | undefined, ctx: PiContext) => {
      const msg = event?.message;
      const role = msg?.info?.role ?? msg?.role;
      if (role !== 'assistant') return;

      if (isEmptyErrorShell(msg)) {
        // Transient API/network error or user abort: do not count as a local-model spin loop.
        errorShellsDetected += 1;
        consecutiveEmpty = 0;
        return;
      }

      if (isEmptyAssistant(msg)) {
        emptyTurnsDetected += 1;
        consecutiveEmpty += 1;
        if (consecutiveEmpty >= abortThreshold) {
          stopLoop(ctx);
        }
      } else {
        consecutiveEmpty = 0;
      }
    });

    pi.on('context', (event: ContextEvent | undefined, ctx: PiContext) => {
      const messages = event?.messages;
      if (!Array.isArray(messages) || messages.length === 0) return undefined;

      const trailingStreak = countTrailingEmptyAssistants(messages);
      const effectiveStreak = Math.max(trailingStreak, consecutiveEmpty);
      const kept = messages.filter((m) => !isEmptyAssistant(m) && !isEmptyErrorShell(m));
      const strippedNow = messages.length - kept.length;
      lastContextStripped = strippedNow;
      if (strippedNow > 0) {
        strippedTotal += strippedNow;
      }

      if (effectiveStreak >= abortThreshold) {
        stopLoop(ctx);
      }

      if (strippedNow > 0) {
        return { messages: kept };
      }
      return undefined;
    });

    if (typeof pi?.registerCommand === 'function') {
      pi.registerCommand('empty-guard', {
        description: 'Show empty-assistant-guard session stats (zero prompt token overhead)',
        handler: async (_args: string, ctx: PiContext) => {
          const summary = [
            `empty-assistant-guard: active (abort threshold: ${abortThreshold})`,
            `stripped from context: ${strippedTotal} (${lastContextStripped} on last call)`,
            `empty spin turns: ${emptyTurnsDetected}`,
            `error/abort shells ignored for spin cap: ${errorShellsDetected}`,
            `loop aborts: ${abortsTriggered}`,
          ].join(' · ');
          ctx?.ui?.notify?.(summary, 'info');
        },
      });
    }
  };
}

export default createEmptyAssistantGuard();
