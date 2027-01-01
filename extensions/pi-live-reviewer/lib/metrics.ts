/**
 * Local-only model-stamped findings ledger for pi-live-reviewer.
 *
 * Appends lightweight JSONL metadata records to
 * `~/.pi/agent/metrics/reviewer-findings.jsonl` (100% local, zero network,
 * disabled via `PI_LIVE_REVIEWER_METRICS=0`). Never stores diff contents,
 * source code snippets, or secrets — only defect metadata so operators can
 * track recurring local-model failure classes across model rotations.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

export const DEFAULT_STATS_DAYS = 30;
const MAX_LEDGER_READ_BYTES = 4 * 1024 * 1024;

export interface DefaultMetricsPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface LedgerFindingInput {
  severity?: string;
  fingerprint?: string;
  file?: string;
  title?: string;
  autoSent?: boolean;
  dismissed?: boolean;
}

export interface LedgerFindingRecord {
  severity: string;
  fingerprint: string;
  file: string;
  title: string;
  autoSent: boolean;
}

export interface BuildLedgerRecordOptions {
  ts?: number | null;
  coderModel?: string;
  reviewerModel?: string;
  scope?: string;
  matchedLanguages?: readonly string[];
  durationMs?: number | null;
  ttftMs?: number | null;
  resolvedCount?: number;
  findings?: readonly (LedgerFindingInput | null | undefined)[];
}

export interface ReviewLedgerRecord {
  v: 1;
  ts: number;
  coderModel: string;
  reviewerModel: string;
  scope: string;
  languages: string[];
  durationMs: number | null;
  ttftMs: number | null;
  resolvedCount: number;
  findings: LedgerFindingRecord[];
}

export interface CoderLedgerStats {
  model: string;
  reviews: number;
  findings: number;
  critical: number;
  warning: number;
  resolved: number;
}

export interface RecurringDefectSummary {
  severity: string;
  title: string;
  count: number;
  distinctCoders: number;
}

export interface ReviewLedgerSummary {
  windowDays: number;
  reviewCount: number;
  totalFindings: number;
  criticalFindings: number;
  warningFindings: number;
  resolvedTotal: number;
  coderBreakdown: CoderLedgerStats[];
  topRecurring: RecurringDefectSummary[];
}

export interface SummarizeLedgerOptions {
  days?: number;
  now?: number;
}

export function getDefaultMetricsPath({
  env = process.env,
  homeDir = os.homedir(),
}: DefaultMetricsPathOptions = {}): string {
  const flag = String(env?.PI_LIVE_REVIEWER_METRICS ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off' || flag === 'no') {
    return '';
  }
  const agentDir = String(env?.PI_CODING_AGENT_DIR || '').trim() || path.join(homeDir, '.pi', 'agent');
  return path.join(agentDir, 'metrics', 'reviewer-findings.jsonl');
}

export function buildLedgerRecord({
  ts = Date.now(),
  coderModel = '',
  reviewerModel = '',
  scope = 'working',
  matchedLanguages = [],
  durationMs = null,
  ttftMs = null,
  resolvedCount = 0,
  findings = [],
}: BuildLedgerRecordOptions = {}): ReviewLedgerRecord {
  const active = (findings || []).filter((f): f is LedgerFindingInput => Boolean(f && !f.dismissed));
  return {
    v: 1,
    ts: Number(ts) || Date.now(),
    coderModel: String(coderModel || '').slice(0, 120),
    reviewerModel: String(reviewerModel || '').slice(0, 120),
    scope: String(scope || 'working').slice(0, 24),
    languages: (matchedLanguages || []).map((x) => String(x)).slice(0, 12),
    durationMs: typeof durationMs === 'number' ? Math.round(durationMs) : null,
    ttftMs: typeof ttftMs === 'number' ? Math.round(ttftMs) : null,
    resolvedCount: Math.max(0, Number(resolvedCount) || 0),
    findings: active.slice(0, 24).map((f) => ({
      severity: String(f.severity || 'suggestion'),
      fingerprint: String(f.fingerprint || ''),
      file: String(f.file || '').slice(0, 160),
      title: String(f.title || '').slice(0, 140),
      autoSent: Boolean(f.autoSent),
    })),
  };
}

export async function appendReviewLedgerEntry(
  metricsPath: string,
  record: ReviewLedgerRecord | null | undefined,
): Promise<boolean> {
  const target = String(metricsPath || '').trim();
  if (!target || !record) return false;
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.appendFile(target, `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function summarizeLedgerRecords(
  records: readonly (Partial<ReviewLedgerRecord> | null | undefined)[] | null | undefined,
  { days = DEFAULT_STATS_DAYS, now = Date.now() }: SummarizeLedgerOptions = {},
): ReviewLedgerSummary {
  const windowDays = Math.max(1, Math.min(365, Number(days) || DEFAULT_STATS_DAYS));
  const cutoffMs = now - (windowDays * 24 * 60 * 60 * 1000);
  const recent = (records || []).filter((r): r is Partial<ReviewLedgerRecord> => Boolean(r && Number(r.ts || 0) >= cutoffMs));

  let totalFindings = 0;
  let criticalFindings = 0;
  let warningFindings = 0;
  let resolvedTotal = 0;
  const byCoder = new Map<string, Omit<CoderLedgerStats, 'model'>>();
  const byPattern = new Map<string, {
    severity: string;
    title: string;
    count: number;
    coderModels: Set<string>;
  }>();

  for (const r of recent) {
    const coder = r.coderModel || '(unknown)';
    let cs = byCoder.get(coder);
    if (!cs) {
      cs = { reviews: 0, findings: 0, critical: 0, warning: 0, resolved: 0 };
      byCoder.set(coder, cs);
    }
    cs.reviews += 1;
    const resCount = Math.max(0, Number(r.resolvedCount) || 0);
    cs.resolved += resCount;
    resolvedTotal += resCount;

    for (const f of (r.findings || [])) {
      totalFindings += 1;
      cs.findings += 1;
      if (f.severity === 'critical') {
        criticalFindings += 1;
        cs.critical += 1;
      } else if (f.severity === 'warning') {
        warningFindings += 1;
        cs.warning += 1;
      }

      const normTitle = String(f.title || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .slice(0, 80);
      const key = `${f.severity}|${normTitle}`;
      let p = byPattern.get(key);
      if (!p) {
        p = {
          severity: f.severity || 'suggestion',
          title: f.title || normTitle,
          count: 0,
          coderModels: new Set<string>(),
        };
        byPattern.set(key, p);
      }
      p.count += 1;
      p.coderModels.add(coder);
    }
  }

  const topRecurring: RecurringDefectSummary[] = [...byPattern.values()]
    .map((p) => ({
      severity: p.severity,
      title: p.title,
      count: p.count,
      distinctCoders: p.coderModels.size,
    }))
    .sort((a, b) => (b.distinctCoders - a.distinctCoders) || (b.count - a.count))
    .slice(0, 10);

  const coderBreakdown: CoderLedgerStats[] = [...byCoder.entries()]
    .map(([model, s]) => ({ model, ...s }))
    .sort((a, b) => b.reviews - a.reviews);

  return {
    windowDays,
    reviewCount: recent.length,
    totalFindings,
    criticalFindings,
    warningFindings,
    resolvedTotal,
    coderBreakdown,
    topRecurring,
  };
}

export async function readReviewLedgerSummary(
  metricsPath: string,
  { days = DEFAULT_STATS_DAYS, now = Date.now() }: SummarizeLedgerOptions = {},
): Promise<ReviewLedgerSummary> {
  const target = String(metricsPath || '').trim();
  if (!target) {
    return summarizeLedgerRecords([], { days, now });
  }
  try {
    const st = await fs.stat(target);
    let raw = '';
    if (st.size > MAX_LEDGER_READ_BYTES) {
      const fh = await fs.open(target, 'r');
      try {
        const buf = Buffer.alloc(MAX_LEDGER_READ_BYTES);
        const { bytesRead } = await fh.read(buf, 0, MAX_LEDGER_READ_BYTES, st.size - MAX_LEDGER_READ_BYTES);
        raw = buf.subarray(0, bytesRead).toString('utf8');
        const nl = raw.indexOf('\n');
        if (nl >= 0) raw = raw.slice(nl + 1);
      } finally {
        await fh.close();
      }
    } else {
      raw = await fs.readFile(target, 'utf8');
    }
    const records: Partial<ReviewLedgerRecord>[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed) as Partial<ReviewLedgerRecord>);
      } catch {}
    }
    return summarizeLedgerRecords(records, { days, now });
  } catch {
    return summarizeLedgerRecords([], { days, now });
  }
}

export function formatLedgerStatsMarkdown(summary: ReviewLedgerSummary | null | undefined): string {
  if (!summary || summary.reviewCount === 0) {
    return `No local live-reviewer ledger entries found in the last ${summary?.windowDays || DEFAULT_STATS_DAYS} day(s).`;
  }
  const lines = [
    `Live Reviewer Local Ledger (last ${summary.windowDays}d): ${summary.reviewCount} review(s) · ${summary.totalFindings} finding(s) (${summary.criticalFindings} crit, ${summary.warningFindings} warn) · ${summary.resolvedTotal} resolved`,
    '',
    'By coder model:',
    ...summary.coderBreakdown.map((c) => `- ${c.model}: ${c.reviews} reviews, ${c.findings} findings (${c.critical} crit, ${c.warning} warn), ${c.resolved} resolved`),
  ];
  if (summary.topRecurring.length > 0) {
    lines.push('', 'Top recurring defects (promote cross-model patterns to AGENTS.md):');
    for (const r of summary.topRecurring) {
      const multi = r.distinctCoders > 1 ? ` [${r.distinctCoders} models]` : '';
      lines.push(`- [${String(r.severity).toUpperCase()}] (${r.count}x${multi}) ${r.title}`);
    }
  }
  return lines.join('\n');
}
