/**
 * Self-contained HTML page rendered inside PiChamber's sandboxed rail panel
 * (`id: 'live-reviewer'`). Zero network calls, zero third-party CDNs, uses
 * PiChamber CSS variables and `<pc-working>` / `<pc-status>` custom elements.
 * Supports list-then-detail navigation via `pichamber.onItem(...)`.
 */

export const PANEL_PAYLOAD_SOFT_CAP = 120 * 1024;

export interface CompactPanelFinding {
  id: string;
  severity: string;
  file: string;
  line: number | null;
  title: string;
  detail: string;
  fix: string;
  hunk: string;
  delta: 'new' | 'persisting';
  sent: boolean;
  autoSent: boolean;
  dismissed: boolean;
}

export interface CompactPanelResolvedFinding {
  severity: string;
  file: string;
  line: number | null;
  title: string;
}

export interface CompactPanelStep {
  text: string;
  state: string;
  durationMs: number | null;
}

export interface CompactPanelData {
  enabled: boolean;
  defaultEnabled: boolean;
  status: string;
  reviewerModel: string;
  thinkingLevel: string;
  scope: string;
  lastBaseRef: string;
  activeModel: string;
  sameProviderWarning: boolean;
  triggerMode: string;
  debounceSec: number;
  toolMode: string;
  autoSend: string;
  rulesSummary: string;
  hasProjectRules: boolean;
  lastMatchedLanguages: string[];
  autoPausedByCap: boolean;
  autoConsecutiveCount: number;
  maxConsecutiveAuto: number;
  summary: string;
  lastError: string;
  lastReviewedAt: number | null;
  lastDurationMs: number | null;
  lastTtftMs: number | null;
  lastOutputTokens: number;
  lastTokPerSec: number | null;
  diffFilesCount: number;
  diffBytes: number;
  diffTruncated: boolean;
  supersededCount: number;
  reviewCount: number;
  currentTool: string;
  liveSteps: CompactPanelStep[];
  resolvedSinceLastReview: CompactPanelResolvedFinding[];
  findings: CompactPanelFinding[];
}

export interface PanelStateInput {
  enabled?: boolean;
  defaultEnabled?: boolean;
  status?: string;
  reviewerModel?: string;
  thinkingLevel?: string;
  scope?: string;
  lastBaseRef?: string;
  activeModel?: string;
  sameProviderWarning?: boolean;
  triggerMode?: string;
  debounceSec?: number;
  toolMode?: string;
  autoSend?: string;
  rulesSummary?: string;
  hasProjectRules?: boolean;
  lastMatchedLanguages?: readonly string[];
  autoPausedByCap?: boolean;
  autoConsecutiveCount?: number;
  maxConsecutiveAuto?: number;
  summary?: string;
  lastError?: string;
  lastReviewedAt?: number | null;
  lastDurationMs?: number | null;
  lastTtftMs?: number | null;
  lastOutputTokens?: number;
  lastTokPerSec?: number | null;
  diffFilesCount?: number;
  diffBytes?: number;
  diffTruncated?: boolean;
  supersededCount?: number;
  reviewCount?: number;
  currentTool?: string;
  liveSteps?: readonly {
    text?: string;
    state?: string;
    durationMs?: number | null;
  }[];
  resolvedSinceLastReview?: readonly {
    severity?: string;
    file?: string;
    line?: number | null;
    title?: string;
  }[];
  findings?: readonly {
    id?: string;
    severity?: string;
    file?: string;
    line?: number | null;
    title?: string;
    detail?: string;
    fix?: string;
    hunk?: string;
    delta?: string;
    sent?: boolean;
    autoSent?: boolean;
    dismissed?: boolean;
  }[];
}

/**
 * Bound panel data so HTML + JSON always stay comfortably below PiChamber's
 * 256 KB panel limit.
 */
export function compactPanelData(state?: PanelStateInput | null): CompactPanelData {
  const findings = Array.isArray(state?.findings) ? state.findings : [];
  const compactFindings: CompactPanelFinding[] = findings.slice(0, 24).map((f) => ({
    id: String(f.id || ''),
    severity: String(f.severity || 'suggestion'),
    file: String(f.file || '').slice(0, 160),
    line: typeof f.line === 'number' ? f.line : null,
    title: String(f.title || '').slice(0, 140),
    detail: String(f.detail || '').slice(0, 600),
    fix: String(f.fix || '').slice(0, 350),
    hunk: String(f.hunk || '').slice(0, 900),
    delta: f.delta === 'persisting' ? 'persisting' : 'new',
    sent: Boolean(f.sent),
    autoSent: Boolean(f.autoSent),
    dismissed: Boolean(f.dismissed),
  }));

  const resolved: CompactPanelResolvedFinding[] = Array.isArray(state?.resolvedSinceLastReview)
    ? state.resolvedSinceLastReview.slice(0, 12).map((r) => ({
      severity: String(r.severity || 'suggestion'),
      file: String(r.file || '').slice(0, 120),
      line: typeof r.line === 'number' ? r.line : null,
      title: String(r.title || '').slice(0, 120),
    }))
    : [];

  const liveSteps: CompactPanelStep[] = Array.isArray(state?.liveSteps)
    ? state.liveSteps.slice(-12).map((s) => ({
      text: String(s.text || '').slice(0, 100),
      state: String(s.state || 'done'),
      durationMs: typeof s.durationMs === 'number' ? s.durationMs : null,
    }))
    : [];

  const payload: CompactPanelData = {
    enabled: Boolean(state?.enabled),
    defaultEnabled: state?.defaultEnabled !== false,
    status: String(state?.status || 'idle'),
    reviewerModel: String(state?.reviewerModel || ''),
    thinkingLevel: String(state?.thinkingLevel || 'default'),
    scope: String(state?.scope || 'working'),
    lastBaseRef: String(state?.lastBaseRef || ''),
    activeModel: String(state?.activeModel || ''),
    sameProviderWarning: Boolean(state?.sameProviderWarning),
    triggerMode: String(state?.triggerMode || 'turn_end'),
    debounceSec: Number(state?.debounceSec || 6),
    toolMode: String(state?.toolMode || 'diff_only'),
    autoSend: String(state?.autoSend || 'critical_only'),
    rulesSummary: String(state?.rulesSummary || ''),
    hasProjectRules: Boolean(state?.hasProjectRules),
    lastMatchedLanguages: Array.isArray(state?.lastMatchedLanguages)
      ? state.lastMatchedLanguages.slice(0, 10).map((s) => String(s))
      : [],
    autoPausedByCap: Boolean(state?.autoPausedByCap),
    autoConsecutiveCount: Number(state?.autoConsecutiveCount || 0),
    maxConsecutiveAuto: Number(state?.maxConsecutiveAuto || 3),
    summary: String(state?.summary || '').slice(0, 300),
    lastError: String(state?.lastError || '').slice(0, 600),
    lastReviewedAt: state?.lastReviewedAt || null,
    lastDurationMs: typeof state?.lastDurationMs === 'number' ? state.lastDurationMs : null,
    lastTtftMs: typeof state?.lastTtftMs === 'number' ? state.lastTtftMs : null,
    lastOutputTokens: Number(state?.lastOutputTokens || 0),
    lastTokPerSec: typeof state?.lastTokPerSec === 'number' ? state.lastTokPerSec : null,
    diffFilesCount: Number(state?.diffFilesCount || 0),
    diffBytes: Number(state?.diffBytes || 0),
    diffTruncated: Boolean(state?.diffTruncated),
    supersededCount: Number(state?.supersededCount || 0),
    reviewCount: Number(state?.reviewCount || 0),
    currentTool: String(state?.currentTool || '').slice(0, 120),
    liveSteps,
    resolvedSinceLastReview: resolved,
    findings: compactFindings,
  };

  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > PANEL_PAYLOAD_SOFT_CAP) {
    payload.findings = payload.findings.slice(0, 12).map((f) => ({
      ...f,
      detail: f.detail.slice(0, 240),
      fix: f.fix.slice(0, 160),
      hunk: f.hunk.slice(0, 400),
    }));
  }
  return payload;
}

export const LIVE_REVIEWER_PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 10px;
    font-family: var(--pc-font, system-ui, sans-serif);
    color: var(--pc-fg);
    background: var(--pc-bg);
    font-size: 12.5px;
    line-height: 1.45;
  }
  .stack { display: flex; flex-direction: column; gap: 10px; }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .btn-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  button.btn {
    border: 1px solid var(--pc-border);
    background: var(--pc-surface);
    color: var(--pc-fg);
    border-radius: 6px;
    padding: 4px 9px;
    font-size: 12px;
    cursor: pointer;
  }
  button.btn:hover:not(:disabled) { border-color: var(--pc-accent); }
  button.btn.primary {
    border-color: var(--pc-accent);
    color: var(--pc-accent);
    font-weight: 600;
  }
  button.btn.danger {
    border-color: var(--pc-bad);
    color: var(--pc-bad);
  }
  button.btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .scope-bar { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
  .scope-tab {
    border: 1px solid var(--pc-border);
    background: var(--pc-surface);
    color: var(--pc-muted);
    border-radius: 999px;
    padding: 2px 9px;
    font-size: 11px;
    cursor: pointer;
  }
  .scope-tab.active {
    border-color: var(--pc-accent);
    color: var(--pc-accent);
    font-weight: 600;
  }
  .box {
    border: 1px solid var(--pc-border);
    background: var(--pc-surface);
    border-radius: 8px;
    padding: 8px 10px;
  }
  .banner {
    border: 1px solid var(--pc-warn);
    background: color-mix(in oklab, var(--pc-warn) 10%, var(--pc-surface));
    border-radius: 8px;
    padding: 7px 9px;
    font-size: 12px;
  }
  .banner.err {
    border-color: var(--pc-bad);
    background: color-mix(in oklab, var(--pc-bad) 10%, var(--pc-surface));
    color: var(--pc-bad);
  }
  .meta { color: var(--pc-muted); font-size: 11.5px; }
  .mono { font-family: var(--pc-mono, ui-monospace, monospace); font-size: 11.5px; word-break: break-all; }
  .kv {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 3px 10px;
    font-size: 11.5px;
  }
  .kv-k { color: var(--pc-muted); }
  .group { display: flex; flex-direction: column; gap: 6px; }
  .group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding-bottom: 2px;
    border-bottom: 1px solid var(--pc-border);
  }
  .sev-critical { color: var(--pc-bad); }
  .sev-warning { color: var(--pc-warn); }
  .sev-suggestion { color: var(--pc-accent); }
  .finding {
    border: 1px solid var(--pc-border);
    border-left-width: 3px;
    background: var(--pc-surface);
    border-radius: 8px;
    padding: 8px 9px;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .finding.critical { border-left-color: var(--pc-bad); }
  .finding.warning { border-left-color: var(--pc-warn); }
  .finding.suggestion { border-left-color: var(--pc-accent); }
  .finding-title { font-weight: 600; font-size: 12.5px; cursor: pointer; }
  .finding-title:hover { color: var(--pc-accent); }
  .finding-loc { font-family: var(--pc-mono, ui-monospace, monospace); font-size: 11px; color: var(--pc-muted); }
  .finding-detail { white-space: pre-wrap; word-break: break-word; }
  .finding-fix {
    border-top: 1px dashed var(--pc-border);
    padding-top: 4px;
    color: var(--pc-muted);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .pill {
    display: inline-block;
    border: 1px solid var(--pc-border);
    border-radius: 999px;
    padding: 1px 7px;
    font-size: 10.5px;
    color: var(--pc-muted);
  }
  .pill.sent { border-color: var(--pc-good); color: var(--pc-good); }
  .pill.new { border-color: var(--pc-accent); color: var(--pc-accent); }
  .pill.open { border-color: var(--pc-warn); color: var(--pc-warn); }
  .steps {
    border: 1px solid var(--pc-border);
    background: var(--pc-bg);
    border-radius: 6px;
    padding: 5px 7px;
    max-height: 110px;
    overflow: auto;
    font-family: var(--pc-mono, ui-monospace, monospace);
    font-size: 11px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin-top: 6px;
  }
  .step-line { display: flex; justify-content: space-between; gap: 8px; }
  .step-ok { color: var(--pc-good); }
  .step-fail { color: var(--pc-bad); }
  .step-work { color: var(--pc-accent); }
  .hunk-box {
    border: 1px solid var(--pc-border);
    background: var(--pc-bg);
    border-radius: 6px;
    padding: 5px 0;
    overflow: auto;
    max-height: 220px;
    font-family: var(--pc-mono, ui-monospace, monospace);
    font-size: 11px;
    line-height: 1.38;
  }
  .hl { padding: 0 8px; white-space: pre; }
  .hl.add { color: var(--pc-good); background: color-mix(in oklab, var(--pc-good) 9%, transparent); }
  .hl.del { color: var(--pc-bad); background: color-mix(in oklab, var(--pc-bad) 9%, transparent); }
  .hl.hdr { color: var(--pc-accent); }
  details { border: 1px solid var(--pc-border); border-radius: 8px; padding: 6px 9px; background: var(--pc-surface); }
  summary { cursor: pointer; font-size: 11.5px; color: var(--pc-good); font-weight: 600; user-select: none; }
</style>
</head>
<body>
  <div id="root" class="stack"></div>
  <script>
    const root = document.getElementById('root');
    let currentData = null;
    let selectedItemId = typeof pichamber.item === 'string' ? pichamber.item : null;

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    function runCmd(cmd, args) {
      pichamber.run(cmd, args).catch(() => {});
    }

    function openDetail(itemId) {
      selectedItemId = itemId || null;
      if (typeof pichamber.open === 'function') {
        try {
          pichamber.open('live-reviewer', itemId || undefined);
        } catch {}
      }
      render(currentData);
    }

    function formatMetrics(data) {
      const parts = [];
      if (typeof data.lastDurationMs === 'number' && data.lastDurationMs > 0) {
        parts.push((data.lastDurationMs / 1000).toFixed(2) + 's');
      }
      if (typeof data.lastTtftMs === 'number') parts.push('TTFT ' + data.lastTtftMs + 'ms');
      if (data.lastOutputTokens > 0) parts.push(data.lastOutputTokens + ' tok');
      if (typeof data.lastTokPerSec === 'number') parts.push(data.lastTokPerSec + ' t/s');
      if (data.diffFilesCount > 0) {
        parts.push(data.diffFilesCount + ' file' + (data.diffFilesCount === 1 ? '' : 's') + ' (' + Math.max(1, Math.round(data.diffBytes / 1024)) + ' KB' + (data.diffTruncated ? ' cap' : '') + ')');
      }
      if (data.supersededCount > 0) parts.push(data.supersededCount + ' superseded');
      return parts.join(' · ');
    }

    function renderHunk(hunkText) {
      const wrap = el('div', 'hunk-box');
      for (const line of String(hunkText || '').split(/\\r?\\n/)) {
        let cls = 'hl';
        if (line.startsWith('@@')) cls = 'hl hdr';
        else if (line.startsWith('+')) cls = 'hl add';
        else if (line.startsWith('-')) cls = 'hl del';
        wrap.append(el('div', cls, line || ' '));
      }
      return wrap;
    }

    function renderDetail(data, finding) {
      const nav = el('div', 'toolbar');
      const backBtn = el('button', 'btn', '← All findings');
      backBtn.onclick = () => openDetail(null);
      const pills = el('div', 'btn-row');
      pills.append(el('span', 'pill ' + (finding.delta === 'persisting' ? 'open' : 'new'), finding.delta === 'persisting' ? 'Still open' : 'New'));
      if (finding.sent) {
        pills.append(el('span', 'pill sent', finding.autoSent ? 'Auto-sent' : 'Sent'));
      }
      nav.append(backBtn, pills);
      root.append(nav);

      const card = el('div', 'finding ' + finding.severity);
      card.append(el('div', 'meta sev-' + finding.severity, String(finding.severity || 'suggestion').toUpperCase()));
      card.append(el('div', 'finding-title', finding.title));
      if (finding.file) {
        card.append(el('div', 'finding-loc', finding.file + (finding.line ? ':' + finding.line : '')));
      }
      if (finding.detail) {
        card.append(el('div', 'finding-detail', finding.detail));
      }
      if (finding.fix) {
        card.append(el('div', 'finding-fix', 'Suggested fix: ' + finding.fix));
      }
      if (finding.hunk) {
        card.append(el('div', 'meta', 'Reviewed diff hunk'));
        card.append(renderHunk(finding.hunk));
      }

      const acts = el('div', 'btn-row');
      const sendBtn = el('button', 'btn primary', finding.sent ? 'Send again' : 'Send to coder');
      sendBtn.onclick = () => runCmd('live-review-send', finding.id);
      const draftBtn = el('button', 'btn', 'Draft in composer');
      draftBtn.onclick = () => runCmd('live-review-draft', finding.id);
      const promoBtn = el('button', 'btn', 'Promote to rule');
      promoBtn.onclick = () => runCmd('live-review-promote', finding.id);
      const supBtn = el('button', 'btn', 'Suppress in repo rules');
      supBtn.onclick = () => runCmd('live-review-suppress', finding.id);
      const disBtn = el('button', 'btn danger', 'Dismiss');
      disBtn.onclick = () => {
        runCmd('live-review-dismiss', finding.id);
        openDetail(null);
      };
      acts.append(sendBtn, draftBtn, promoBtn, supBtn, disBtn);
      card.append(acts);
      root.append(card);
    }

    function render(data) {
      currentData = data;
      root.replaceChildren();
      if (!data) return;

      const activeFindings = (data.findings || []).filter((f) => !f.dismissed);

      // Focused detail view when an item is opened from chat card or list row.
      if (selectedItemId) {
        const match = activeFindings.find((f) => f.id === selectedItemId)
          || (data.findings || []).find((f) => f.id === selectedItemId);
        if (match) {
          renderDetail(data, match);
          return;
        }
        selectedItemId = null;
      }

      const criticals = activeFindings.filter((f) => f.severity === 'critical');
      const warnings = activeFindings.filter((f) => f.severity === 'warning');
      const suggestions = activeFindings.filter((f) => f.severity === 'suggestion');

      // Toolbar
      const bar = el('div', 'toolbar');
      const left = el('div', 'btn-row');
      const status = document.createElement('pc-status');
      const stState = data.status === 'reviewing'
        ? 'working'
        : (data.status === 'error'
          ? 'failed'
          : (!data.enabled ? 'stopped' : (criticals.length > 0 ? 'failed' : 'done')));
      status.setAttribute('state', stState);
      left.append(status);
      left.append(el('span', 'meta', data.enabled ? 'Active' : 'Paused'));

      const right = el('div', 'btn-row');
      const toggleBtn = el('button', 'btn' + (data.enabled ? '' : ' primary'), data.enabled ? 'Pause' : 'Enable');
      toggleBtn.onclick = () => runCmd('live-review-toggle');
      const cfgBtn = el('button', 'btn', 'Configure');
      cfgBtn.onclick = () => runCmd('live-review-config');
      const rulesBtn = el('button', 'btn', 'Rules');
      rulesBtn.onclick = () => runCmd('live-review-rules');
      const nowBtn = el('button', 'btn', 'Review now');
      nowBtn.disabled = !data.reviewerModel;
      nowBtn.onclick = () => runCmd('live-review-now');
      const branchBtn = el('button', 'btn', 'Pre-PR branch');
      branchBtn.disabled = !data.reviewerModel;
      branchBtn.onclick = () => runCmd('live-review-branch');
      right.append(toggleBtn, nowBtn, branchBtn, rulesBtn, cfgBtn);
      if (data.status === 'reviewing') {
        const cancelBtn = el('button', 'btn danger', 'Cancel');
        cancelBtn.onclick = () => runCmd('live-review-cancel');
        right.append(cancelBtn);
      }
      bar.append(left, right);
      root.append(bar);

      // Scope switcher bar
      const scopeBar = el('div', 'scope-bar');
      scopeBar.append(el('span', 'meta', 'Scope:'));
      const scopes = [
        { id: 'working', label: 'Working tree' },
        { id: 'staged', label: 'Staged' },
        { id: 'branch', label: data.lastBaseRef ? ('Branch vs ' + data.lastBaseRef) : 'Branch vs base' },
      ];
      for (const sc of scopes) {
        const btn = el('button', 'scope-tab' + ((data.scope || 'working') === sc.id ? ' active' : ''), sc.label);
        btn.onclick = () => runCmd('live-review-scope', sc.id);
        scopeBar.append(btn);
      }
      root.append(scopeBar);

      // Config summary card
      const cfgBox = el('div', 'box');
      const kv = el('div', 'kv');
      const thinkingLabel = data.thinkingLevel && data.thinkingLevel !== 'default' ? (' · thinking:' + data.thinkingLevel) : '';
      const rows = [
        ['Reviewer', (data.reviewerModel || '(not configured — click Configure)') + thinkingLabel],
        ['Trigger', data.triggerMode === 'edit_debounced' ? ('Debounced edit/write (' + data.debounceSec + 's)') : 'Turn end (default)'],
        ['Mode', (data.toolMode === 'read_only_tools' ? 'Read-only tools' : 'Diff only (no tools)') + ' · ' + (data.autoSend === 'critical_and_warning' ? 'Auto-send Crit+Warn ON' : (data.autoSend === 'critical_only' ? 'Auto-send Critical ON' : 'Human-in-the-loop'))],
        ...(data.rulesSummary
          ? [['Rules', data.rulesSummary + (data.hasProjectRules ? ' + .pi/live-reviewer-rules.md' : '') + (data.lastMatchedLanguages && data.lastMatchedLanguages.length > 0 ? (' (last: ' + data.lastMatchedLanguages.join(', ') + ')') : '')]]
          : []),
      ];
      for (const [k, v] of rows) {
        kv.append(el('div', 'kv-k', k), el('div', 'mono', v));
      }
      cfgBox.append(kv);
      const metricLine = formatMetrics(data);
      if (metricLine) {
        const m = el('div', 'meta', metricLine);
        m.style.marginTop = '5px';
        cfgBox.append(m);
      }
      root.append(cfgBox);

      // Warnings / errors
      if (data.sameProviderWarning) {
        root.append(el('div', 'banner', 'Reviewer uses the same provider as the active model. Consider selecting a model on a separate GPU/provider to avoid contention.'));
      }
      if (data.autoPausedByCap) {
        root.append(el('div', 'banner', 'Auto-send paused after ' + data.maxConsecutiveAuto + ' consecutive steers (loop guard). Send manually below or submit a new user message to reset.'));
      }
      if (data.lastError) {
        root.append(el('div', 'banner err', 'Last review error: ' + data.lastError));
      }

      // Live working indicator + read_only_tools telemetry
      if (data.status === 'reviewing') {
        const workBox = el('div', 'box');
        const working = document.createElement('pc-working');
        working.setAttribute('label', data.currentTool
          ? ('Inspecting: ' + data.currentTool)
          : ('Reviewing latest diff on ' + (data.reviewerModel || 'reviewer') + '…'));
        workBox.append(working);
        if (Array.isArray(data.liveSteps) && data.liveSteps.length > 0) {
          const stepBox = el('div', 'steps');
          for (const s of data.liveSteps) {
            const row = el('div', 'step-line');
            const mark = s.state === 'done' ? '✓ ' : (s.state === 'failed' ? '✗ ' : '⋯ ');
            const cls = s.state === 'done' ? 'step-ok' : (s.state === 'failed' ? 'step-fail' : 'step-work');
            row.append(
              el('span', cls, mark + s.text),
              el('span', 'meta', typeof s.durationMs === 'number' ? (s.durationMs + 'ms') : ''),
            );
            stepBox.append(row);
          }
          workBox.append(stepBox);
        }
        root.append(workBox);
      }

      // Summary + bulk actions
      if (data.summary) {
        const sumBox = el('div', 'box');
        sumBox.append(el('div', '', data.summary));
        if (criticals.length > 0 || activeFindings.length > 0) {
          const bulk = el('div', 'btn-row');
          bulk.style.marginTop = '6px';
          if (criticals.length > 0) {
            const sendCrit = el('button', 'btn danger', 'Send all Critical (' + criticals.length + ')');
            sendCrit.onclick = () => runCmd('live-review-send', 'all-critical');
            bulk.append(sendCrit);
          }
          if (activeFindings.length > 0) {
            const dismissAll = el('button', 'btn', 'Dismiss all');
            dismissAll.onclick = () => runCmd('live-review-dismiss', 'all');
            bulk.append(dismissAll);
          }
          sumBox.append(bulk);
        }
        root.append(sumBox);
      }

      // Resolved since last review collapsible note
      if (Array.isArray(data.resolvedSinceLastReview) && data.resolvedSinceLastReview.length > 0) {
        const det = document.createElement('details');
        det.append(el('summary', '', 'Resolved since last review (' + data.resolvedSinceLastReview.length + ' ✓)'));
        const list = el('div', 'stack');
        list.style.marginTop = '6px';
        for (const r of data.resolvedSinceLastReview) {
          const loc = r.file ? (r.file + (r.line ? ':' + r.line : '') + ' — ') : '';
          list.append(el('div', 'meta', '✓ [' + String(r.severity || '').toUpperCase() + '] ' + loc + r.title));
        }
        det.append(list);
        root.append(det);
      }

      // Grouped findings
      const groups = [
        { key: 'critical', label: 'Critical', items: criticals },
        { key: 'warning', label: 'Warning', items: warnings },
        { key: 'suggestion', label: 'Suggestion', items: suggestions },
      ];

      let renderedAny = false;
      for (const g of groups) {
        if (g.items.length === 0) continue;
        renderedAny = true;
        const wrap = el('div', 'group');
        const head = el('div', 'group-head sev-' + g.key);
        head.append(el('span', '', g.label), el('span', '', String(g.items.length)));
        wrap.append(head);

        for (const f of g.items) {
          const card = el('div', 'finding ' + g.key);
          const top = el('div', 'toolbar');
          const titleEl = el('div', 'finding-title', f.title);
          titleEl.onclick = () => openDetail(f.id);
          const badges = el('div', 'btn-row');
          if (data.reviewCount > 1) {
            badges.append(el('span', 'pill ' + (f.delta === 'persisting' ? 'open' : 'new'), f.delta === 'persisting' ? 'Still open' : 'New'));
          }
          if (f.sent) {
            badges.append(el('span', 'pill sent', f.autoSent ? 'Auto-sent' : 'Sent'));
          }
          top.append(titleEl, badges);
          card.append(top);
          if (f.file) {
            card.append(el('div', 'finding-loc', f.file + (f.line ? ':' + f.line : '')));
          }
          if (f.detail) {
            card.append(el('div', 'finding-detail', f.detail));
          }
          if (f.fix) {
            card.append(el('div', 'finding-fix', 'Fix: ' + f.fix));
          }
          const acts = el('div', 'btn-row');
          const sendBtn = el('button', 'btn primary', f.sent ? 'Send again' : 'Send to coder');
          sendBtn.onclick = () => runCmd('live-review-send', f.id);
          const draftBtn = el('button', 'btn', 'Draft');
          draftBtn.onclick = () => runCmd('live-review-draft', f.id);
          const detailBtn = el('button', 'btn', 'Diff & details');
          detailBtn.onclick = () => openDetail(f.id);
          const disBtn = el('button', 'btn', 'Dismiss');
          disBtn.onclick = () => runCmd('live-review-dismiss', f.id);
          acts.append(sendBtn, draftBtn, detailBtn, disBtn);
          card.append(acts);
          wrap.append(card);
        }
        root.append(wrap);
      }

      if (!renderedAny && data.status !== 'reviewing') {
        const empty = el('div', 'meta', data.reviewCount > 0
          ? 'No active findings for the latest reviewed diff.'
          : (data.enabled
            ? 'Waiting for file edits or click Review now to inspect current changes.'
            : 'Live Reviewer is paused for this session. Use the Live Review menu in the composer or run /live-review to enable or configure a second-GPU reviewer model.'));
        root.append(empty);
      }
    }

    pichamber.onData(render);
    if (typeof pichamber.onItem === 'function') {
      pichamber.onItem((itemId) => {
        selectedItemId = itemId || null;
        render(currentData);
      });
    }
  </script>
</body>
</html>`;
