/**
 * Self-contained HTML page rendered inside PiChamber's sandboxed rail panel
 * (`id: 'live-reviewer'`). Zero network calls, zero third-party CDNs, uses
 * PiChamber CSS variables and `<pc-working>` / `<pc-status>` custom elements.
 */

export const PANEL_PAYLOAD_SOFT_CAP = 120 * 1024;

/**
 * Bound panel data so HTML + JSON always stay comfortably below PiChamber's
 * 256 KB panel limit.
 */
export function compactPanelData(state) {
  const findings = Array.isArray(state?.findings) ? state.findings : [];
  const compactFindings = findings.slice(0, 24).map((f) => ({
    id: String(f.id || ''),
    severity: String(f.severity || 'suggestion'),
    file: String(f.file || '').slice(0, 160),
    line: typeof f.line === 'number' ? f.line : null,
    title: String(f.title || '').slice(0, 140),
    detail: String(f.detail || '').slice(0, 600),
    fix: String(f.fix || '').slice(0, 350),
    sent: Boolean(f.sent),
    autoSent: Boolean(f.autoSent),
    dismissed: Boolean(f.dismissed),
  }));

  const payload = {
    enabled: Boolean(state?.enabled),
    defaultEnabled: state?.defaultEnabled !== false,
    status: String(state?.status || 'idle'),
    reviewerModel: String(state?.reviewerModel || ''),
    activeModel: String(state?.activeModel || ''),
    sameProviderWarning: Boolean(state?.sameProviderWarning),
    triggerMode: String(state?.triggerMode || 'turn_end'),
    debounceSec: Number(state?.debounceSec || 6),
    toolMode: String(state?.toolMode || 'diff_only'),
    autoSend: String(state?.autoSend || 'critical_only'),
    rulesSummary: String(state?.rulesSummary || ''),
    hasProjectRules: Boolean(state?.hasProjectRules),
    lastMatchedLanguages: Array.isArray(state?.lastMatchedLanguages)
      ? state.lastMatchedLanguages.slice(0, 8).map((s) => String(s))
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
    findings: compactFindings,
  };

  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > PANEL_PAYLOAD_SOFT_CAP) {
    payload.findings = payload.findings.slice(0, 12).map((f) => ({
      ...f,
      detail: f.detail.slice(0, 240),
      fix: f.fix.slice(0, 160),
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
  .finding-title { font-weight: 600; font-size: 12.5px; }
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
</style>
</head>
<body>
  <div id="root" class="stack"></div>
  <script>
    const root = document.getElementById('root');

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    function runCmd(cmd, args) {
      pichamber.run(cmd, args).catch(() => {});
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

    function render(data) {
      root.replaceChildren();
      if (!data) return;

      const activeFindings = (data.findings || []).filter((f) => !f.dismissed);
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
      right.append(toggleBtn, nowBtn, rulesBtn, cfgBtn);
      if (data.status === 'reviewing') {
        const cancelBtn = el('button', 'btn danger', 'Cancel');
        cancelBtn.onclick = () => runCmd('live-review-cancel');
        right.append(cancelBtn);
      }
      bar.append(left, right);
      root.append(bar);

      // Config summary card
      const cfgBox = el('div', 'box');
      const kv = el('div', 'kv');
      const rows = [
        ['Reviewer', data.reviewerModel || '(not configured — click Configure)'],
        ['Trigger', data.triggerMode === 'edit_debounced' ? ('Debounced edit/write (' + data.debounceSec + 's)') : 'Turn end (default)'],
        ['Mode', (data.toolMode === 'read_only_tools' ? 'Read-only tools' : 'Diff only (no tools)') + ' · ' + (data.autoSend === 'critical_only' ? 'Auto-send Critical ON' : 'Human-in-the-loop')],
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
        root.append(el('div', 'banner', 'Auto-send Critical paused after ' + data.maxConsecutiveAuto + ' consecutive steers (loop guard). Send manually below or submit a new user message to reset.'));
      }
      if (data.lastError) {
        root.append(el('div', 'banner err', 'Last review error: ' + data.lastError));
      }

      // Live working indicator
      if (data.status === 'reviewing') {
        const workBox = el('div', 'box');
        const working = document.createElement('pc-working');
        working.setAttribute('label', 'Reviewing latest diff on ' + (data.reviewerModel || 'reviewer') + '…');
        workBox.append(working);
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
          top.append(el('div', 'finding-title', f.title));
          if (f.sent) {
            top.append(el('span', 'pill sent', f.autoSent ? 'Auto-sent' : 'Sent'));
          }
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
          const disBtn = el('button', 'btn', 'Dismiss');
          disBtn.onclick = () => runCmd('live-review-dismiss', f.id);
          acts.append(sendBtn, disBtn);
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
  </script>
</body>
</html>`;
