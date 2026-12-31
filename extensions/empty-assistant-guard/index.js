/**
 * empty-assistant-guard for Pi CLI and PiChamber.
 *
 * Lean port of OpenCode's `empty-assistant-guard` plugin:
 * - Zero prompt token overhead (registers no tools, commands, or system-prompt hooks).
 * - Strips empty 0-token / unknown-finish assistant turns from outgoing `context`
 *   messages so stale empty turns never poison or drop KV cache on local engines.
 * - Notifies and calls `ctx.abort()` after 2 consecutive empty assistant turns
 *   (Pi's `emitContext` catches thrown errors, so `ctx.abort()` is required to halt
 *   the loop cleanly).
 */

export const EMPTY_STREAK_ABORT = 2;
export const NOTICE =
  'empty-assistant-guard: the local model returned empty turns (finish=unknown / 0 tokens). I stopped the loop so this chat does not spin. Send another message to continue. Do not /compact while it is spinning.';

export function isEmptyAssistant(msg) {
  if (!msg || typeof msg !== 'object') return false;
  // Support both Pi's flat AssistantMessage shape and OpenCode-style { info, parts } in tests/bridges.
  const info = msg.info && typeof msg.info === 'object' ? msg.info : msg;
  if (info.role !== 'assistant') return false;

  const blocks = Array.isArray(msg.content)
    ? msg.content
    : (Array.isArray(msg.parts) ? msg.parts : []);

  const hasText = blocks.some(
    (b) => b && b.type === 'text' && String(b.text || '').trim().length > 0,
  );
  const hasTool = blocks.some(
    (b) => b && (
      b.type === 'toolCall'
      || b.type === 'tool'
      || b.type === 'tool-call'
      || b.type === 'tool_use'
      || b.type === 'tool-invocation'
    ),
  );
  if (hasText || hasTool) return false;

  const hasThinking = blocks.some(
    (b) => b && (b.type === 'thinking' || b.type === 'reasoning')
      && String(b.thinking ?? b.text ?? b.reasoning ?? '').trim().length > 0,
  );

  const usage = info.usage && typeof info.usage === 'object'
    ? info.usage
    : (info.tokens && typeof info.tokens === 'object' ? info.tokens : {});
  const inputTok = Number(usage.input || 0);
  const outputTok = Number(usage.output || 0);
  const reasoningTok = Number(usage.reasoning || 0);

  if (hasThinking && (reasoningTok > 0 || outputTok > 0)) return false;

  if (blocks.length === 0) return true;
  if (inputTok === 0 && outputTok === 0) return true;

  const stop = info.stopReason ?? info.finish;
  if (stop === 'unknown' || info.rawStopReason === 'unknown') return true;
  return false;
}

export function countTrailingEmptyAssistants(messages) {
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

export function createEmptyAssistantGuard({ abortThreshold = EMPTY_STREAK_ABORT } = {}) {
  return function emptyAssistantGuardExtension(pi) {
    let consecutiveEmpty = 0;
    let abortedRun = false;

    function resetRunState() {
      consecutiveEmpty = 0;
      abortedRun = false;
    }

    function stopLoop(ctx) {
      if (abortedRun) return;
      abortedRun = true;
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

    pi.on('session_start', resetRunState);
    pi.on('session_shutdown', resetRunState);
    pi.on('agent_start', resetRunState);

    pi.on('turn_end', (event, ctx) => {
      const msg = event?.message;
      const role = msg?.info?.role ?? msg?.role;
      if (role !== 'assistant') return;
      if (isEmptyAssistant(msg)) {
        consecutiveEmpty += 1;
        if (consecutiveEmpty >= abortThreshold) {
          stopLoop(ctx);
        }
      } else {
        consecutiveEmpty = 0;
      }
    });

    pi.on('context', (event, ctx) => {
      const messages = event?.messages;
      if (!Array.isArray(messages) || messages.length === 0) return undefined;

      const trailingStreak = countTrailingEmptyAssistants(messages);
      const effectiveStreak = Math.max(trailingStreak, consecutiveEmpty);
      const kept = messages.filter((m) => !isEmptyAssistant(m));

      if (effectiveStreak >= abortThreshold) {
        stopLoop(ctx);
      }

      if (kept.length !== messages.length) {
        return { messages: kept };
      }
      return undefined;
    });
  };
}

export default createEmptyAssistantGuard();
