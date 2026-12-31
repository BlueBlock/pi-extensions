/**
 * Pure JSONL stream parsing, truncation, and summary helpers for pi-model-compare.
 */

export const OUTPUT_CAP = 50 * 1024;
export const ERROR_CAP = 2000;

export function capText(value, limit = OUTPUT_CAP) {
  const text = String(value ?? '');
  if (text.length <= limit) return { text, truncated: false };
  return { text: `${text.slice(0, limit)}\n\n… [truncated at ${limit} chars]`, truncated: true };
}

export function parseModelList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((m) => String(m || '').trim()).filter(Boolean).slice(0, 4);
  }
  return String(raw || '')
    .split(/[,\n]+/)
    .map((m) => m.trim())
    .filter(Boolean)
    .slice(0, 4);
}

/**
 * Parse a single `pi --mode json -p --no-session` stdout JSONL event line.
 */
export function applyPiJsonEvent(state, rawLine, elapsedMs = 0) {
  const line = String(rawLine || '').trim();
  if (!line) return state;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return state;
  }
  if (!event || typeof event !== 'object') return state;

  if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
    const delta = String(event.assistantMessageEvent.delta || '');
    if (delta) {
      if (state.ttftMs === null) state.ttftMs = elapsedMs;
      state.text += delta;
    }
    return state;
  }

  if (event.type === 'message_end' && event.message?.role === 'assistant') {
    const blocks = Array.isArray(event.message.content) ? event.message.content : [];
    const joined = blocks
      .filter((b) => b && b.type === 'text')
      .map((b) => String(b.text || ''))
      .join('');
    if (joined) {
      if (state.ttftMs === null) state.ttftMs = elapsedMs;
      state.text = joined;
    }
    if (event.message.usage && typeof event.message.usage === 'object') {
      const u = event.message.usage;
      state.outputTokens = Number(u.output || 0) || state.outputTokens;
      state.inputTokens = Number(u.input || 0) || state.inputTokens;
      state.totalTokens = Number(u.totalTokens || 0) || (state.inputTokens + state.outputTokens);
    }
    if (event.message.errorMessage) {
      state.error = capText(event.message.errorMessage, ERROR_CAP).text;
    } else if (event.message.stopReason === 'error' || event.message.stopReason === 'aborted') {
      state.error = state.error || `Model stopped with reason: ${event.message.stopReason}`;
    }
    return state;
  }

  if (event.type === 'error' || event.type === 'session_error') {
    const msg = event.message || event.error || 'Model run failed';
    state.error = capText(typeof msg === 'string' ? msg : JSON.stringify(msg), ERROR_CAP).text;
  }

  return state;
}

export function finalizeVariantResult(variant) {
  const capped = capText(variant.text || '', OUTPUT_CAP);
  const totalMs = Math.max(0, Math.round(variant.totalMs || 0));
  const ttftMs = variant.ttftMs === null || variant.ttftMs === undefined ? null : Math.round(variant.ttftMs);
  const outputTokens = Number(variant.outputTokens || 0);
  const tokPerSec = outputTokens > 0 && totalMs > 0
    ? Number((outputTokens / (totalMs / 1000)).toFixed(1))
    : null;

  return {
    id: variant.id,
    model: variant.model,
    thinking: String(variant.thinking || 'default'),
    status: variant.status,
    text: capped.text,
    truncated: capped.truncated,
    error: variant.error ? capText(variant.error, ERROR_CAP).text : '',
    totalMs,
    ttftMs,
    inputTokens: Number(variant.inputTokens || 0),
    outputTokens,
    totalTokens: Number(variant.totalTokens || 0),
    tokPerSec,
  };
}

export function buildCompareJudgePrompt(run) {
  const blind = Boolean(run?.blind && !run?.revealed);
  const results = Array.isArray(run?.results) ? run.results : [];
  const blocks = results.map((r, idx) => {
    const label = blind ? `Candidate ${idx + 1}` : `${r.model}${r.thinking && r.thinking !== 'default' ? ` (thinking=${r.thinking})` : ''}`;
    return [
      `## ${label} [${r.status}]`,
      r.status === 'failed'
        ? `Error: ${r.error || 'failed'}`
        : String(r.text || '(empty)').slice(0, 6000),
    ].join('\n');
  });

  return [
    'Compare the model responses below to the same prompt on factual accuracy, completeness, clarity, and trade-offs.',
    'Keep the verdict concise (<= 10 lines):',
    '1. **Best response:** pick the strongest candidate and state why in 1–2 sentences.',
    '2. **Notable differences or flaws:** concise bullet points.',
    '',
    `Prompt: ${String(run?.prompt || '').slice(0, 2000)}`,
    '',
    ...blocks,
  ].join('\n\n');
}

export function formatCliSummary(run) {
  const lines = [
    `Model compare (${run.parallel ? 'parallel' : 'sequential'}, no-tools)`,
    `Prompt: ${run.prompt.slice(0, 120)}${run.prompt.length > 120 ? '…' : ''}`,
    '',
  ];
  for (const r of run.results) {
    const metrics = [
      `${r.totalMs}ms`,
      r.ttftMs !== null ? `TTFT ${r.ttftMs}ms` : '',
      r.outputTokens > 0 ? `${r.outputTokens} tok` : '',
      r.tokPerSec !== null ? `${r.tokPerSec} t/s` : '',
    ].filter(Boolean).join(' · ');
    lines.push(`## ${r.model} [${r.status}] (${metrics})`);
    lines.push(r.status === 'failed' ? `Error: ${r.error}` : (r.text || '(empty response)'));
    lines.push('');
  }
  return lines.join('\n').trim();
}
