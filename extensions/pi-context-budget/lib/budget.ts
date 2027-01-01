/**
 * Pure context-budget estimator for Pi and PiChamber.
 *
 * Counts are explicitly labeled as rough character-based estimates (~4 chars/token)
 * so they are never confused with authoritative provider token usage.
 * Skips `!!` shell entries (excluded from Pi context), tracks Top 5 Context Hogs
 * across tool results, and reports KV prompt-cache efficiency when available.
 */

export const DEFAULT_WARN_PERCENT = 70;
export const DEFAULT_CHARS_PER_TOKEN = 4;
export const TOP_HOGS_LIMIT = 5;

export interface ToolNamespaceObject {
  name?: string;
  type?: string;
  kind?: string;
  source?: string;
}

export interface BudgetToolInfo {
  name?: string;
  namespace?: string | ToolNamespaceObject;
  description?: string;
  parameters?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown;
  promptGuidelines?: unknown;
}

export type BudgetToolInput = string | BudgetToolInfo;

export interface BudgetUsageLike {
  input?: number | null;
  output?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  totalTokens?: number | null;
  tokens?: number | null;
  contextWindow?: number | null;
  percent?: number | null;
}

export interface BudgetContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  id?: string;
  toolCallId?: string;
  arguments?: Record<string, unknown>;
  input?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface BudgetMessageLike {
  role?: string;
  info?: {
    role?: string;
    usage?: BudgetUsageLike;
  };
  content?: string | BudgetContentBlock[];
  usage?: BudgetUsageLike;
  command?: string;
  excludeFromContext?: boolean;
  excluded?: boolean;
  toolName?: string;
  name?: string;
  toolCallId?: string;
  tool_use_id?: string;
  details?: Record<string, unknown>;
  input?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface KvCacheMetrics {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  hitPercent: number;
}

export interface ContextHog {
  toolName: string;
  snippet: string;
  tokens: number;
}

export type ContextBudgetCategoryId =
  | 'system'
  | 'tools'
  | 'mcp'
  | 'files'
  | 'toolResults'
  | 'history';

export interface ContextBudgetCategory {
  id: ContextBudgetCategoryId;
  label: string;
  tokens: number;
}

export interface ComputeContextBudgetOptions {
  systemPrompt?: string;
  tools?: readonly BudgetToolInput[];
  messages?: readonly BudgetMessageLike[];
  contextWindow?: number;
  providerUsage?: BudgetUsageLike | null;
  warnPercent?: number;
}

export interface ContextBudgetResult {
  authoritativeTotal: number | null;
  estimatedTotal: number;
  primaryTotal: number;
  contextWindow: number | null;
  percent: number | null;
  sourceLabel: 'provider' | 'est.';
  overThreshold: boolean;
  warnPercent: number;
  countedMessages: number;
  excludedCount: number;
  kvCache: KvCacheMetrics | null;
  topHogs: ContextHog[];
  categories: ContextBudgetCategory[];
}

export interface FormatCliReportOptions {
  compactState?: string;
}

export function estimateTokens(value: unknown, charsPerToken = DEFAULT_CHARS_PER_TOKEN): number {
  if (value === null || value === undefined) return 0;
  const text = typeof value === 'string' ? value : safeStringify(value);
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / charsPerToken));
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) || '';
  } catch {
    return String(value);
  }
}

export function isExcludedShellEntry(entry: BudgetMessageLike | null | undefined): boolean {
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

function extractEntryText(msg: BudgetMessageLike | null | undefined): string {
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

function summarizeToolArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const rec = args as Record<string, unknown>;
  const target = rec.path || rec.file_path || rec.filePath || rec.command || rec.cmd || rec.pattern || rec.query || rec.url;
  if (typeof target === 'string' && target.trim()) {
    return target.replace(/\s+/g, ' ').trim().slice(0, 64);
  }
  return '';
}

export function isMcpToolName(name: string | null | undefined): boolean {
  const normalized = String(name || '').toLowerCase();
  return normalized.startsWith('mcp__')
    || normalized.startsWith('mcp_')
    || normalized.startsWith('mcp:')
    || normalized.startsWith('mcp/')
    || normalized.includes(':mcp');
}

export function isMcpTool(tool: BudgetToolInput | null | undefined): boolean {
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

function estimateToolSchemaTokens(tool: BudgetToolInput | null | undefined): number {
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

function isFileReadToolName(name: string | null | undefined): boolean {
  const normalized = String(name || '').toLowerCase();
  return normalized === 'read' || normalized === 'read_file' || normalized === 'cat' || normalized === 'view_file';
}

function computeKvCacheMetrics(usage: BudgetUsageLike | null | undefined): KvCacheMetrics | null {
  if (!usage || typeof usage !== 'object') return null;
  const cacheRead = Math.max(0, Number(usage.cacheRead || 0));
  const cacheWrite = Math.max(0, Number(usage.cacheWrite || 0));
  const input = Math.max(0, Number(usage.input || 0));
  if (cacheRead <= 0 && cacheWrite <= 0) return null;
  const denom = input + cacheRead + cacheWrite;
  const hitPercent = denom > 0 ? Math.round((cacheRead / denom) * 100) : 0;
  return { input, cacheRead, cacheWrite, hitPercent };
}

export function computeContextBudget({
  systemPrompt = '',
  tools = [],
  messages = [],
  contextWindow = 0,
  providerUsage = null,
  warnPercent = DEFAULT_WARN_PERCENT,
}: ComputeContextBudgetOptions = {}): ContextBudgetResult {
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
  let latestKvCache = computeKvCacheMetrics(providerUsage);

  const toolCallTargets = new Map<string, string>();
  const hogCandidates: ContextHog[] = [];

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    if (isExcludedShellEntry(msg)) {
      excludedCount += 1;
      continue;
    }
    countedMessages += 1;

    const role = msg.role ?? msg.info?.role ?? '';
    const msgUsage = msg.usage ?? msg.info?.usage;
    if (role === 'assistant') {
      if (msgUsage && typeof msgUsage === 'object') {
        const total = Number(msgUsage.totalTokens || 0)
          || (Number(msgUsage.input || 0) + Number(msgUsage.output || 0) + Number(msgUsage.cacheRead || 0) + Number(msgUsage.cacheWrite || 0));
        if (Number.isFinite(total) && total > 0) derivedProviderTokens = total;
        const kv = computeKvCacheMetrics(msgUsage);
        if (kv) latestKvCache = kv;
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && (block.type === 'toolCall' || block.type === 'tool_use')) {
            const callId = String(block.id || block.toolCallId || '');
            const snippet = summarizeToolArgs(block.arguments ?? block.input);
            if (callId && snippet) toolCallTargets.set(callId, snippet);
          }
        }
      }
    }

    const entryText = extractEntryText(msg);
    const tokens = estimateTokens(entryText);
    if (role === 'toolResult' || role === 'tool') {
      const toolName = String(msg.toolName ?? msg.name ?? 'tool');
      if (isFileReadToolName(toolName)) fileReadTokens += tokens;
      else toolResultTokens += tokens;

      const callId = String(msg.toolCallId || msg.tool_use_id || '');
      const fromCall = callId ? (toolCallTargets.get(callId) ?? '') : '';
      const fromDirect = summarizeToolArgs(msg.details ?? msg.input);
      const fallbackText = entryText.replace(/\s+/g, ' ').trim().slice(0, 48);
      hogCandidates.push({
        toolName,
        snippet: fromCall || fromDirect || fallbackText || '(output)',
        tokens,
      });
    } else if (role === 'system') {
      systemTokens += tokens;
    } else {
      historyTokens += tokens;
    }
  }

  const topHogs = hogCandidates
    .filter((h) => h.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, TOP_HOGS_LIMIT);

  const estimatedTotal = systemTokens + toolSchemaTokens + mcpSchemaTokens + fileReadTokens + toolResultTokens + historyTokens;
  const providerTokensNum = Number(providerUsage?.tokens);
  const authoritativeTotal = Number.isFinite(providerTokensNum) && providerTokensNum > 0
    ? providerTokensNum
    : (derivedProviderTokens > 0 ? derivedProviderTokens : null);
  const contextWindowNum = Number(contextWindow);
  const providerWindowNum = Number(providerUsage?.contextWindow);
  const effectiveWindow = Number.isFinite(contextWindowNum) && contextWindowNum > 0
    ? contextWindowNum
    : (Number.isFinite(providerWindowNum) && providerWindowNum > 0
      ? providerWindowNum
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
    kvCache: latestKvCache,
    topHogs,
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

export function formatNumber(n: unknown): string {
  return Number.isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString('en-US') : '—';
}

export function formatCliReport(
  budget: ContextBudgetResult,
  { compactState = 'idle' }: FormatCliReportOptions = {},
): string {
  const pct = budget.percent !== null ? `${budget.percent}%` : 'n/a';
  const totalLabel = budget.authoritativeTotal !== null
    ? `${formatNumber(budget.authoritativeTotal)} tokens (provider) · ${formatNumber(budget.estimatedTotal)} est.`
    : `${formatNumber(budget.estimatedTotal)} tokens (est.)`;
  const lines = [
    `Context budget: ${pct}${budget.contextWindow ? ` of ${formatNumber(budget.contextWindow)}` : ''} — ${totalLabel}`,
    `Compaction: ${compactState}${budget.overThreshold ? ` · Warning: >=${budget.warnPercent}% threshold` : ''}`,
  ];
  if (budget.kvCache) {
    lines.push(
      `KV cache: ${budget.kvCache.hitPercent}% hit (${formatNumber(budget.kvCache.cacheRead)} read · ${formatNumber(budget.kvCache.input + budget.kvCache.cacheWrite)} new/write)`,
    );
  }
  lines.push('', ...budget.categories.map((c) => `- ${c.label}: ${formatNumber(c.tokens)}`));
  if (Array.isArray(budget.topHogs) && budget.topHogs.length > 0) {
    lines.push('', 'Top context hogs (est.):');
    for (const h of budget.topHogs) {
      lines.push(`- ${h.toolName} (${h.snippet}): ${formatNumber(h.tokens)} tok`);
    }
  }
  if (budget.excludedCount > 0) {
    lines.push(`- Excluded \`!!\` shell entries: ${budget.excludedCount}`);
  }
  return lines.join('\n');
}
