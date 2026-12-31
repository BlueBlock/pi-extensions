/**
 * Pure context-budget estimator for Pi and PiChamber.
 *
 * Counts are explicitly labeled as rough character-based estimates (~4 chars/token)
 * so they are never confused with authoritative provider token usage.
 * Skips `!!` shell entries (excluded from Pi context).
 */

export const DEFAULT_WARN_PERCENT = 70;
export const DEFAULT_CHARS_PER_TOKEN = 4;

export function estimateTokens(value, charsPerToken = DEFAULT_CHARS_PER_TOKEN) {
  if (value === null || value === undefined) return 0;
  const text = typeof value === 'string' ? value : safeStringify(value);
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / charsPerToken));
}

function safeStringify(value) {
  try {
    return JSON.stringify(value) || '';
  } catch {
    return String(value);
  }
}

export function isExcludedShellEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.excludeFromContext === true) return true;
  const role = entry.role ?? entry.info?.role;
  if (role === 'bashExecution' && entry.excludeFromContext !== false) {
    return String(entry.command || '').trimStart().startsWith('!!') || entry.excluded === true;
  }
  const text = extractEntryText(entry);
  if (role === 'user' && /^\s*!!/.test(text)) return true;
  return false;
}

function extractEntryText(msg) {
  if (typeof msg?.content === 'string') return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content
      .map((block) => {
        if (!block || typeof block !== 'object') return '';
        if (block.type === 'text') return String(block.text || '');
        if (block.type === 'thinking') return String(block.thinking || '');
        if (block.type === 'toolCall' || block.type === 'tool_use') {
          return `${block.name || ''} ${safeStringify(block.arguments ?? block.input ?? {})}`;
        }
        return safeStringify(block);
      })
      .join('\n');
  }
  return '';
}

export function isMcpToolName(name) {
  const normalized = String(name || '').toLowerCase();
  return normalized.startsWith('mcp__')
    || normalized.startsWith('mcp_')
    || normalized.startsWith('mcp:')
    || normalized.startsWith('mcp/')
    || normalized.includes(':mcp');
}

export function isMcpTool(tool) {
  if (!tool) return false;
  if (typeof tool === 'string') return isMcpToolName(tool);
  if (typeof tool !== 'object') return false;
  const ns = tool.namespace;
  if (typeof ns === 'string') {
    const nsNorm = ns.trim().toLowerCase();
    if (nsNorm === 'mcp' || isMcpToolName(nsNorm)) return true;
  } else if (ns && typeof ns === 'object') {
    const nsName = String(ns.name || '').trim().toLowerCase();
    const nsKind = String(ns.type || ns.kind || ns.source || '').trim().toLowerCase();
    if (nsKind === 'mcp' || nsName === 'mcp' || isMcpToolName(nsName)) return true;
  }
  return isMcpToolName(tool.name);
}

function estimateToolSchemaTokens(tool) {
  if (!tool) return 0;
  if (typeof tool === 'string') return estimateTokens(tool);
  if (typeof tool !== 'object') return 0;
  const schemaPayload = {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    outputSchema: tool.outputSchema,
    promptGuidelines: tool.promptGuidelines,
  };
  const filtered = Object.fromEntries(
    Object.entries(schemaPayload).filter(([, v]) => v !== undefined),
  );
  return estimateTokens(Object.keys(filtered).length > 0 ? filtered : tool);
}

function isFileReadToolName(name) {
  const normalized = String(name || '').toLowerCase();
  return normalized === 'read' || normalized === 'read_file' || normalized === 'cat' || normalized === 'view_file';
}

export function computeContextBudget({
  systemPrompt = '',
  tools = [],
  messages = [],
  contextWindow = 0,
  providerUsage = null,
  warnPercent = DEFAULT_WARN_PERCENT,
} = {}) {
  let systemTokens = estimateTokens(systemPrompt);
  let toolSchemaTokens = 0;
  let mcpSchemaTokens = 0;
  for (const tool of Array.isArray(tools) ? tools : []) {
    const cost = estimateToolSchemaTokens(tool);
    if (isMcpTool(tool)) mcpSchemaTokens += cost;
    else toolSchemaTokens += cost;
  }

  let fileReadTokens = 0;
  let toolResultTokens = 0;
  let historyTokens = 0;
  let excludedCount = 0;
  let countedMessages = 0;
  let derivedProviderTokens = 0;

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    if (isExcludedShellEntry(msg)) {
      excludedCount += 1;
      continue;
    }
    countedMessages += 1;

    const role = msg.role ?? msg.info?.role ?? '';
    const msgUsage = msg.usage ?? msg.info?.usage;
    if (role === 'assistant' && msgUsage && typeof msgUsage === 'object') {
      const total = Number(msgUsage.totalTokens || 0)
        || (Number(msgUsage.input || 0) + Number(msgUsage.output || 0) + Number(msgUsage.cacheRead || 0) + Number(msgUsage.cacheWrite || 0));
      if (Number.isFinite(total) && total > 0) derivedProviderTokens = total;
    }

    const tokens = estimateTokens(extractEntryText(msg));
    if (role === 'toolResult' || role === 'tool') {
      const toolName = msg.toolName ?? msg.name ?? '';
      if (isFileReadToolName(toolName)) fileReadTokens += tokens;
      else toolResultTokens += tokens;
    } else if (role === 'system') {
      systemTokens += tokens;
    } else {
      historyTokens += tokens;
    }
  }

  const estimatedTotal = systemTokens + toolSchemaTokens + mcpSchemaTokens + fileReadTokens + toolResultTokens + historyTokens;
  const authoritativeTotal = Number.isFinite(Number(providerUsage?.tokens)) && Number(providerUsage.tokens) > 0
    ? Number(providerUsage.tokens)
    : (derivedProviderTokens > 0 ? derivedProviderTokens : null);
  const effectiveWindow = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Number(contextWindow)
    : (Number.isFinite(Number(providerUsage?.contextWindow)) && Number(providerUsage.contextWindow) > 0
      ? Number(providerUsage.contextWindow)
      : null);

  const primaryTotal = authoritativeTotal ?? estimatedTotal;
  const percent = effectiveWindow ? Math.min(100, Math.round((primaryTotal / effectiveWindow) * 100)) : null;

  return {
    authoritativeTotal,
    estimatedTotal,
    primaryTotal,
    contextWindow: effectiveWindow,
    percent,
    sourceLabel: authoritativeTotal !== null ? 'provider' : 'est.',
    overThreshold: percent !== null && percent >= warnPercent,
    warnPercent,
    countedMessages,
    excludedCount,
    categories: [
      { id: 'system', label: 'System prompt (est.)', tokens: systemTokens },
      { id: 'tools', label: 'Tool schemas (est.)', tokens: toolSchemaTokens },
      { id: 'mcp', label: 'MCP tool schemas (est.)', tokens: mcpSchemaTokens },
      { id: 'files', label: 'File reads (est.)', tokens: fileReadTokens },
      { id: 'toolResults', label: 'Other tool results (est.)', tokens: toolResultTokens },
      { id: 'history', label: 'Messages & replies (est.)', tokens: historyTokens },
    ],
  };
}

export function formatNumber(n) {
  return Number.isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString('en-US') : '—';
}

export function formatCliReport(budget, { compactState = 'idle' } = {}) {
  const pct = budget.percent !== null ? `${budget.percent}%` : 'n/a';
  const totalLabel = budget.authoritativeTotal !== null
    ? `${formatNumber(budget.authoritativeTotal)} tokens (provider) · ${formatNumber(budget.estimatedTotal)} est.`
    : `${formatNumber(budget.estimatedTotal)} tokens (est.)`;
  const lines = [
    `Context budget: ${pct}${budget.contextWindow ? ` of ${formatNumber(budget.contextWindow)}` : ''} — ${totalLabel}`,
    `Compaction: ${compactState}${budget.overThreshold ? ` · Warning: >=${budget.warnPercent}% threshold` : ''}`,
    '',
    ...budget.categories.map((c) => `- ${c.label}: ${formatNumber(c.tokens)}`),
  ];
  if (budget.excludedCount > 0) {
    lines.push(`- Excluded \`!!\` shell entries: ${budget.excludedCount}`);
  }
  return lines.join('\n');
}
